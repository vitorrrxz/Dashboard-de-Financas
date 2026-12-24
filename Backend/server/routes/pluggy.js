import express from 'express';
import { prisma } from '../lib/prisma.js';
import { requireAuth } from '../lib/auth.js';
import { sendInternalError } from '../lib/http.js';
import { toCents } from '../lib/money.js';
import {
  getPluggyClient, mapPluggyAccountType, pluggyReauthMessage, pluggyCurrency, pluggyBillDueDay, pluggyClosingDay, pluggyPendingBillCents,
  pluggyInstitutionName,
} from '../lib/pluggyHelpers.js';
import { SYNC_VERSION } from '../lib/pluggyClassify.js';
import { reconcileTransactions, syncAccountTransactions } from '../lib/pluggyTransactions.js';

export const router = express.Router();

const PLUGGY_ITEM_NOT_FOUND = 'Conexão bancária não encontrada.';
const PLUGGY_KEYS_REJECTED = 'A Pluggy recusou as chaves da API (expiradas ou revogadas). Gere chaves novas no painel da Pluggy e troque-as no .env.';

const PLUGGY_ITEM_GONE = 'A Pluggy não encontrou esta conexão com as chaves atuais do .env. Confira se elas são da mesma aplicação em que os bancos foram conectados.';

// Chaves revogadas ou expiradas: a Pluggy responde 401 a toda chamada, de toda conexão. O SDK rejeita
// com o HTTPError do `got` na autenticação e com o corpo da resposta (`{ code, ... }`) nas demais chamadas.
const isPluggyKeysError = error => error?.response?.statusCode === 401 || error?.code === 401;

// A falha que o usuário precisa ver, porque nenhuma nova tentativa resolve. Conexão inexistente: as
// conexões pertencem à aplicação da Pluggy, então chaves de outra aplicação não as enxergam.
function pluggyFailureMessage(error) {
  if (isPluggyKeysError(error)) return PLUGGY_KEYS_REJECTED;
  return error?.code === 404 ? PLUGGY_ITEM_GONE : null;
}


// FIN-107 — registra (ou atualiza) a conexão do usuário com um banco. `clientUserId` é o usuário do
// token com que a conexão foi feita (connect-token): a conexão de outro usuário não entra.
async function registerPluggyItem(userId, pluggyItem) {
  if (pluggyItem.clientUserId && pluggyItem.clientUserId !== userId) return false;
  const data = { providerName: pluggyItem.connector.name, status: pluggyItem.status };
  await prisma.pluggyItem.upsert({
    where: { userId_pluggyId: { userId, pluggyId: pluggyItem.id } },
    create: { userId, pluggyId: pluggyItem.id, ...data },
    update: data,
  });
  return true;
}

// FIN-107 — conexão feita antes de a tabela existir: acha o item pelas contas que ela já sincronizou.
// Só roda enquanto o usuário não tem nenhuma conexão registrada.
async function adoptLegacyPluggyItems(userId) {
  if (await prisma.pluggyItem.count({ where: { userId } })) return;
  const accounts = await prisma.account.findMany({ where: { userId, pluggyId: { not: null } }, select: { pluggyId: true } });
  const seen = new Set();
  for (const { pluggyId } of accounts) {
    try {
      const { itemId } = await getPluggyClient().fetchAccount(pluggyId);
      if (seen.has(itemId)) continue;
      seen.add(itemId);
      await registerPluggyItem(userId, await getPluggyClient().fetchItem(itemId));
    } catch (error) {
      console.error(`Conexão da conta não encontrada na Pluggy (accountId=${pluggyId}):`, error);
    }
  }
}

// FIN-107 — uma sincronização por vez por usuário: a de uma aba espera a da outra terminar.
// ponytail: fila em memória, vale para um processo só; com mais de uma instância da API, trocar por trava no banco.
const syncQueues = new Map();
function runExclusive(key, task) {
  const run = (syncQueues.get(key) ?? Promise.resolve()).then(task);
  const tail = run.catch(() => {});
  syncQueues.set(key, tail);
  tail.then(() => { if (syncQueues.get(key) === tail) syncQueues.delete(key); });
  return run;
}

// POST /api/pluggy/connect-token — Gera o token temporário para o widget
router.post('/connect-token', requireAuth, async (req, res) => {
  try {
    const response = await getPluggyClient().createConnectToken(undefined, {
      clientUserId: req.user.userId,
    });
    res.json({ accessToken: response.accessToken });
  } catch (error) {
    if (isPluggyKeysError(error)) return res.status(502).json({ error: PLUGGY_KEYS_REJECTED });
    sendInternalError(res, error, 'Erro ao conectar à API da Pluggy.');
  }
});

// POST /api/pluggy/connect-item — Recebe itemId do widget e registra no banco
router.post('/connect-item', requireAuth, async (req, res) => {
  const { itemId } = req.body;
  if (!itemId) return res.status(400).json({ error: 'itemId é obrigatório.' });

  try {
    const pluggyItem = await getPluggyClient().fetchItem(itemId);
    const userId = req.user.userId;

    // FIN-107: registra a conexão, com o estado do login. Antes, uma conta de saldo zero com o id do
    // item marcava a conexão — nunca atualizada pela sincronização, que grava as contas reais.
    if (!(await registerPluggyItem(userId, pluggyItem))) {
      return res.status(404).json({ error: PLUGGY_ITEM_NOT_FOUND });
    }

    // Reporta o status do item já na conexão inicial (ver FIN-041) — um item pode nascer
    // em LOGIN_ERROR (ex. credenciais rejeitadas pelo banco na primeira tentativa).
    res.json({
      success: true,
      providerName: pluggyItem.connector.name,
      pluggyStatus: pluggyItem.status,
      statusMessage: pluggyReauthMessage(pluggyItem.status),
    });
  } catch (error) {
    sendInternalError(res, error, 'Erro ao registrar conexão bancária.');
  }
});

// Reconectar um banco cria outro item na Pluggy, com as mesmas contas — e o banco aparecia duas vezes
// na barra lateral, as duas sincronizando a mesma coisa. Das conexões do mesmo banco que compartilham
// conta, fica só a mais nova. Só remove o registro local: o item na Pluggy não é apagado, porque as
// contas dele são as mesmas da conexão nova. Duas contas do mesmo banco sem conta em comum ficam as duas.
async function dropReplacedItems(userId, itemId, institutionName, accounts) {
  const sameBank = await prisma.pluggyItem.findMany({
    where: { userId, providerName: institutionName },
    orderBy: { createdAt: 'desc' },
  });
  if (sameBank.length < 2) return;
  const accountIds = new Set(accounts.map(a => a.id));
  const twins = [];
  for (const item of sameBank) {
    if (item.pluggyId === itemId) { twins.push(item); continue; }
    try {
      const { results } = await getPluggyClient().fetchAccounts(item.pluggyId);
      if (results?.some(a => accountIds.has(a.id))) twins.push(item);
    } catch (error) {
      console.error(`Contas da conexão não encontradas na Pluggy (itemId=${item.pluggyId}):`, error);
    }
  }
  const [kept, ...older] = twins; // `sameBank` vem da mais nova para a mais antiga
  if (!older.length) return;
  // As contas são as mesmas: a nova continua de onde a antiga parou, sem buraco no período nem nova correção.
  if (!kept.lastSyncAt) {
    const { lastSyncAt, syncVersion } = older[0];
    await prisma.pluggyItem.update({ where: { id: kept.id }, data: { lastSyncAt, syncVersion } });
  }
  await prisma.pluggyItem.deleteMany({ where: { userId, id: { in: older.map(i => i.id) } } });
}

// Sincroniza contas e transações de uma conexão (item) da Pluggy e devolve o status HTTP e o corpo da
// resposta — a rota do botão e a sincronização automática (FIN-107) passam por aqui.
async function syncPluggyItem(userId, itemId) {
  // Verifica o status do item antes de tentar sincronizar (ver FIN-041 em
  // docs/BACKLOG_DETAIL.md) — sem isso, uma conexão que exige reautenticação
  // (LOGIN_ERROR/OUTDATED) falhava na sincronização com um erro genérico, sem indicar
  // ao usuário que a ação necessária é reconectar o banco.
  const pluggyItem = await getPluggyClient().fetchItem(itemId);
  // FIN-107: guarda o estado do login — a conexão expirada fica fora da sincronização automática.
  await prisma.pluggyItem.updateMany({ where: { userId, pluggyId: itemId }, data: { status: pluggyItem.status } });
  const reauthMessage = pluggyReauthMessage(pluggyItem.status);
  if (reauthMessage) {
    return { status: 409, body: { error: reauthMessage, pluggyStatus: pluggyItem.status } };
  }

  const accountsRes = await getPluggyClient().fetchAccounts(itemId);
  if (!accountsRes.results || accountsRes.results.length === 0) {
    return { status: 404, body: { error: 'Nenhuma conta encontrada para este item.' } };
  }

  // Nome do banco, e não "MeuPluggy": só dá para saber com as contas em mãos.
  const institutionName = pluggyInstitutionName(pluggyItem, accountsRes.results);
  await prisma.pluggyItem.updateMany({ where: { userId, pluggyId: itemId }, data: { providerName: institutionName } });
  await dropReplacedItems(userId, itemId, institutionName, accountsRes.results);

  const { lastSyncAt = null, syncVersion = 0 } = await prisma.pluggyItem.findUnique({ where: { userId_pluggyId: { userId, pluggyId: itemId } } }) ?? {};
  // Primeira sincronização com esta versão da classificação: relê e corrige o que já foi importado.
  const backfill = syncVersion < SYNC_VERSION;
  let created = 0;
  let updated = 0;
  const syncedAccounts = [];
  const plainCategories = new Map();
  const ruleCategories = new Map();
  // FIN-105: regras de categoria do usuário, lidas uma vez para a sincronização inteira.
  const categoryRules = await prisma.categoryRule.findMany({ where: { userId } });

  for (const pluggyAcc of accountsRes.results) {
    const accountType = mapPluggyAccountType(pluggyAcc);
    const accountCurrency = pluggyCurrency(pluggyAcc.currencyCode); // FIN-074
    // Upsert atômico via constraint (userId, pluggyId) — ver FIN-021.
    const localAccount = await prisma.account.upsert({
      where: { userId_pluggyId: { userId, pluggyId: pluggyAcc.id } },
      create: {
        userId,
        pluggyId: pluggyAcc.id,
        name: pluggyAcc.name,
        // O banco, e não `marketingName` (nome do produto: "Nu Pagamentos S.A. ... (Conta Pré-paga)"):
        // conta e cartão da mesma instituição precisam do mesmo nome para o app juntá-los.
        bank: institutionName,
        type: accountType,
        balance: toCents(pluggyAcc.balance),
        currency: accountCurrency,
        color: '#6366f1',
      },
      update: { balance: toCents(pluggyAcc.balance), name: pluggyAcc.name, currency: accountCurrency },
    });
    // Contas criadas antes: troca só o nome automático antigo — o que o usuário digitou fica.
    await prisma.account.updateMany({
      where: { id: localAccount.id, bank: { in: ['Banco Conectado', pluggyAcc.marketingName || 'Banco Conectado'] } },
      data: { bank: institutionName },
    });
    // FIN-074: as transações da conta ficam na moeda dela. Só grava se alguma estiver em
    // outra moeda — na prática, nunca depois da primeira sincronização.
    await prisma.transaction.updateMany({
      where: { userId, accountId: localAccount.id, currency: { not: accountCurrency } },
      data: { currency: accountCurrency },
    });

    // Faturas do cartão, pelo endpoint dedicado da Pluggy — não é possível inferir a fatura a partir de `balance`
    // para contas do tipo CREDIT (ver FIN-001 em docs/BACKLOG_DETAIL.md). Antes das transações: é delas que sai o
    // mês de vencimento da fatura de cada lançamento.
    let bills = [];
    if (pluggyAcc.type === 'CREDIT') {
      try {
        bills = (await getPluggyClient().fetchCreditCardBills(pluggyAcc.id))?.results ?? [];
      } catch (billError) {
        console.error(`Erro ao buscar fatura do cartão (accountId=${pluggyAcc.id}):`, billError);
      }
    }

    const synced = await syncAccountTransactions({
      userId, account: localAccount, pluggyAccountId: pluggyAcc.id, accountType, currency: accountCurrency,
      lastSyncAt, backfill, rules: categoryRules, bills,
    });
    created += synced.created;
    updated += synced.updated;
    syncedAccounts.push({ id: localAccount.id, type: accountType });
    for (const [pluggyId, category] of synced.plainCategories) plainCategories.set(pluggyId, category);
    for (const [pluggyId, category] of synced.ruleCategories) ruleCategories.set(pluggyId, category);

    if (pluggyAcc.type === 'CREDIT') {
      try {
        // A última fatura fechada (maior billClosingDate/dueDate) — não a de menor data, que
        // representaria uma fatura antiga já superada.
        const [currentBill] = [...bills].sort((a, b) => {
          const dateA = new Date(a.billClosingDate ?? a.dueDate).getTime();
          const dateB = new Date(b.billClosingDate ?? b.dueDate).getTime();
          return dateB - dateA;
        });
        if (currentBill) {
          // FIN-067: o dia de vencimento vem da própria fatura. Sem ele, o aviso de fatura a
          // vencer nunca dispararia para um cartão conectado via Pluggy — o cadastro manual de
          // `dueDay` era o único caminho, e a sincronização não o preenchia.
          const dueDay = pluggyBillDueDay(currentBill);
          await prisma.account.updateMany({
            where: { id: localAccount.id, userId },
            data: { pendingBill: pluggyPendingBillCents(currentBill, synced.all), ...(dueDay ? { dueDay } : {}) },
          });
        }
        // O dia de fechamento só é preenchido quando falta: o que o usuário digitou fica.
        const closingDay = pluggyClosingDay(currentBill, pluggyAcc.creditData);
        if (closingDay) await prisma.account.updateMany({ where: { id: localAccount.id, userId, closingDay: null }, data: { closingDay } });
      } catch (billError) {
        console.error(`Erro ao gravar a fatura do cartão (accountId=${pluggyAcc.id}):`, billError);
      }
    }
  }

  updated += await reconcileTransactions({ userId, accounts: syncedAccounts, since: backfill ? null : lastSyncAt, plainCategories, ruleCategories });

  // FIN-107: a hora da última sincronização, mostrada na tela e usada pela automática e pela janela da próxima.
  // Só aqui, no fim: se algo falhar antes, a próxima ainda trata como novas as transações desta.
  await prisma.pluggyItem.updateMany({ where: { userId, pluggyId: itemId }, data: { lastSyncAt: new Date(), syncVersion: SYNC_VERSION } });
  const corrected = updated ? ` ${updated} atualizadas.` : '';
  return { status: 200, body: { success: true, message: `Sincronizacao concluida! ${created} novas transacoes importadas.${corrected}` } };
}

// POST /api/pluggy/sync/:itemId — Sincroniza contas e transações do banco conectado
router.post('/sync/:itemId', requireAuth, async (req, res) => {
  const userId = req.user.userId;
  try {
    // FIN-107: só a conexão registrada para o próprio usuário, e uma sincronização por vez.
    const item = await prisma.pluggyItem.findUnique({ where: { userId_pluggyId: { userId, pluggyId: req.params.itemId } } });
    if (!item) return res.status(404).json({ error: PLUGGY_ITEM_NOT_FOUND });
    const { status, body } = await runExclusive(userId, () => syncPluggyItem(userId, item.pluggyId));
    res.status(status).json(body);
  } catch (error) {
    const failure = pluggyFailureMessage(error);
    if (failure) {
      console.error(failure, error);
      return res.status(502).json({ error: failure });
    }
    sendInternalError(res, error, 'Erro na sincronização de dados.');
  }
});

// POST /api/pluggy/auto-sync — FIN-107: chamada ao abrir o app. Sincroniza as conexões paradas há mais
// de 6 h, menos a de login expirado (FIN-041), e devolve a lista para a tela mostrar a hora da última
// sincronização. A falha de uma conexão fica no log e não impede as outras nem a resposta; a que só o
// usuário resolve (`pluggyFailureMessage`) também vai na resposta (`error`), para a tela avisar.
const AUTO_SYNC_AFTER_MS = 6 * 60 * 60 * 1000;
router.post('/auto-sync', requireAuth, async (req, res) => {
  const userId = req.user.userId;
  try {
    const { synced, failure } = await runExclusive(userId, async () => {
      await adoptLegacyPluggyItems(userId);
      // Lido já dentro da fila: a aba que esperou a outra terminar vê a conexão recém-sincronizada.
      const stale = (await prisma.pluggyItem.findMany({ where: { userId } })).filter(item => item.status !== 'LOGIN_ERROR'
        && (!item.lastSyncAt || item.syncVersion < SYNC_VERSION || Date.now() - item.lastSyncAt.getTime() >= AUTO_SYNC_AFTER_MS));
      let count = 0;
      let firstFailure = null;
      for (const item of stale) {
        try {
          if ((await syncPluggyItem(userId, item.pluggyId)).status === 200) count++;
        } catch (error) {
          firstFailure ||= pluggyFailureMessage(error);
          console.error(`Falha na sincronização automática (itemId=${item.pluggyId}):`, error);
        }
      }
      return { synced: count, failure: firstFailure };
    });
    const items = await prisma.pluggyItem.findMany({
      where: { userId },
      orderBy: { createdAt: 'asc' },
      select: { pluggyId: true, providerName: true, status: true, lastSyncAt: true },
    });
    res.json({ synced, items, ...(failure ? { error: failure } : {}) });
  } catch (error) {
    sendInternalError(res, error, 'Erro na sincronização automática.');
  }
});
