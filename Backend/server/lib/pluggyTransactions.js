// Transações da Pluggy → banco do app: que período ler, o que criar, o que corrigir no que já foi importado e o
// PIX no crédito, que chega em três lançamentos. Nada aqui apaga linha nem mexe em categoria escolhida pelo usuário.
import { prisma } from './prisma.js';
import { ruleCategory } from './categorization.js';
import { shiftMonthKey } from './dates.js';
import {
  getPluggyClient, isCreditCardBillPayment, OWN_TRANSFER_CATEGORIES, plainPluggyCategory, pluggyAmountToCents, pluggyBillMonthReader,
  pluggyTransactionCategory,
} from './pluggyHelpers.js';
import { classifyPluggyTransaction, isPixCreditFunding, mergePaymentType, pluggyLocalDate } from './pluggyClassify.js';
import {
  laterPixCreditInstallments, matchBillPayments, matchPixCredit, matchReplacedTransactions, refundedCategory,
} from './pluggyMatching.js';

const OWN_TRANSFER = 'Transferência entre contas';
const BILL_PAYMENT = 'Pagamento de fatura';
const ROW_FIELDS = {
  id: true, accountId: true, pluggyId: true, name: true, date: true, amount: true, category: true, paymentType: true,
  installmentNumber: true, totalInstallments: true, billMonth: true, createdAt: true,
};
const firstDay = month => `${month}-01`;
/** Categoria que não diz com o que foi o gasto. Inclui as transferências próprias. */
const isGeneric = category => category === 'Outros' || category.startsWith('Transferência') || OWN_TRANSFER_CATEGORIES.includes(category);

/**
 * Primeiro dia a ler: o início do mês anterior ao da última sincronização. Com a janela fixa de um mês, uma
 * pausa maior deixava um buraco — e o primeiro mês começava pela metade.
 */
export function syncWindowStart(lastSyncAt, now = new Date()) {
  const base = lastSyncAt && lastSyncAt < now ? lastSyncAt : now;
  return firstDay(shiftMonthKey(pluggyLocalDate(base).slice(0, 7), -1));
}

/** Só os campos de `fresh` que diferem dos gravados. */
const changedFields = (row, fresh) => Object.fromEntries(Object.entries(fresh).filter(([key, value]) => row[key] !== value));

/**
 * Lê as transações de uma conta na Pluggy e grava as novas e as mudanças. `backfill` relê desde a mais antiga
 * já importada; `bills` são as faturas do cartão. Devolve todas as lidas (`all`, para a fatura), as contagens e, por
 * id da Pluggy, a categoria que ela dá sozinha (`plainCategories`) ou a da regra do usuário que vale para o texto
 * (`ruleCategories`) — a transação gravada com outra foi categorizada à mão.
 */
export async function syncAccountTransactions({ userId, account, pluggyAccountId, accountType, currency, lastSyncAt, backfill, rules, bills = [] }) {
  const isCard = accountType === 'credit';
  const imported = await prisma.transaction.aggregate({
    where: { userId, accountId: account.id, pluggyId: { not: null } },
    _min: { date: true }, _max: { createdAt: true },
  });
  // Conexão refeita não tem hora de sincronização, mas a conta tem: a da última transação importada.
  const windowStart = syncWindowStart(lastSyncAt ?? imported._max.createdAt);
  const oldest = imported._min.date;
  const from = backfill && oldest && oldest < windowStart ? firstDay(oldest.slice(0, 7)) : windowStart;
  // No cartão, um mês a mais: a fatura aberta inclui compras de antes do fechamento (ver `pluggyPendingBillCents`).
  const fetchFrom = isCard ? firstDay(shiftMonthKey(from.slice(0, 7), -1)) : from;

  // GET /v2/transactions, com cursor: o SDK percorre todas as páginas. O endpoint paginado antigo
  // (`fetchTransactions`) sai do ar em 31/12/2026.
  const all = await getPluggyClient().fetchAllTransactions(pluggyAccountId, { dateFrom: fetchFrom });
  const today = pluggyLocalDate(new Date());
  const entries = all.map(tx => ({
    tx,
    pluggyId: tx.id,
    name: tx.description,
    date: pluggyLocalDate(tx.date),
    amount: pluggyAmountToCents(tx, accountType),
    // FIN-092: o pagamento da fatura visto do cartão não é importado — ele já saiu da conta.
    isPayment: isCard && isCreditCardBillPayment(tx, accountType),
  })).filter(entry => entry.date >= from);

  const returned = new Set(all.map(tx => tx.id));
  const stored = await prisma.transaction.findMany({ where: { userId, accountId: account.id, pluggyId: { not: null } }, select: ROW_FIELDS });
  // As que o usuário passou para outra conta. Em lotes de 500 ids, abaixo do limite de parâmetros do SQLite.
  const here = new Set(stored.map(row => row.pluggyId));
  const elsewhere = [...returned].filter(id => !here.has(id));
  for (let i = 0; i < elsewhere.length; i += 500) {
    stored.push(...await prisma.transaction.findMany({ where: { userId, pluggyId: { in: elsewhere.slice(i, i + 500) } }, select: ROW_FIELDS }));
  }
  const rowByPluggyId = new Map(stored.map(row => [row.pluggyId, row]));

  // PIX ou pagamento agendado para depois de hoje ainda pode ser cancelado: entra quando acontecer. No cartão,
  // lançamento futuro é parcela já contratada.
  const isScheduled = ({ tx, date }) => !isCard && tx.status === 'PENDING' && date > today;
  const missing = entries.filter(entry => !rowByPluggyId.has(entry.pluggyId) && !entry.isPayment && !isScheduled(entry));
  const gone = stored.filter(row => row.accountId === account.id && row.date > fetchFrom && !returned.has(row.pluggyId));
  // A parcela futura muda de data quando a fatura fecha; na conta, a folga é só a de um fim de semana.
  const replaced = matchReplacedTransactions(gone, missing, isCard ? 31 : 5);

  let updated = 0;
  const update = async (row, fresh) => {
    const data = changedFields(row, fresh);
    if (Object.keys(data).length === 0) return;
    await prisma.transaction.update({ where: { id: row.id }, data });
    updated++;
  };
  const billMonth = isCard ? pluggyBillMonthReader(all, bills) : () => null;
  const classification = (row, tx) => {
    const fresh = classifyPluggyTransaction(tx, accountType);
    return {
      paymentType: mergePaymentType(row.paymentType, fresh, accountType),
      installmentNumber: fresh.installmentNumber ?? row.installmentNumber,
      totalInstallments: fresh.totalInstallments ?? row.totalInstallments,
      billMonth: billMonth(tx) ?? row.billMonth,
    };
  };

  for (const { tx, pluggyId, name, date, amount, isPayment } of entries) {
    const row = rowByPluggyId.get(pluggyId) ?? replaced.get(pluggyId);
    if (!row) continue;
    const fresh = { pluggyId, ...classification(row, tx) };
    // A transação pendente assenta com valor, data ou descrição diferentes. Antes da janela normal ela já
    // assentou: ali só a classificação é relida, para não desfazer nome, valor ou data corrigidos à mão.
    if (date >= windowStart || replaced.has(pluggyId)) Object.assign(fresh, { name, date, amount });
    else if (row.date === new Date(tx.date).toISOString().slice(0, 10)) fresh.date = date; // gravada em UTC, antes de `pluggyLocalDate`
    // Importados antes de o app reconhecer estes dois: saem dos totais, se a categoria ainda é a da Pluggy.
    if (backfill && row.category === plainPluggyCategory(tx) && ruleCategory(rules, name) === null) {
      if (isPayment) fresh.category = BILL_PAYMENT;
      else if (!isCard && isPixCreditFunding(tx)) fresh.category = OWN_TRANSFER;
    }
    await update(row, fresh);
  }
  if (backfill) {
    // O que a Pluggy não devolve mais: dá para classificar pela descrição e pela categoria gravadas.
    const matchedRows = new Set([...replaced.values()].map(row => row.id));
    for (const row of gone.filter(row => !matchedRows.has(row.id))) {
      await update(row, classification(row, { description: row.name, amount: row.amount, category: row.category }));
    }
  }

  const data = missing.filter(entry => !replaced.has(entry.pluggyId)).map(({ tx, pluggyId, name, date, amount }) => {
    const { paymentType, installmentNumber, totalInstallments } = classifyPluggyTransaction(tx, accountType);
    return {
      userId, accountId: account.id, pluggyId, name, date, amount, currency, paymentType, installmentNumber, totalInstallments,
      billMonth: billMonth(tx), category: pluggyTransactionCategory(tx, rules, accountType),
    };
  });
  if (data.length > 0) {
    try {
      await prisma.transaction.createMany({ data });
    } catch (err) {
      // Corrida rara: outra sincronização inseriu a mesma transação entre o `findMany` acima e este `createMany`,
      // que falha inteiro ao violar a constraint (userId, pluggyId) — o SQLite não tem `skipDuplicates` no
      // Prisma. Só neste caso, upsert linha a linha (ver FIN-021).
      if (err.code !== 'P2002') throw err;
      for (const { category, ...t } of data) {
        await prisma.transaction.upsert({
          where: { userId_pluggyId: { userId, pluggyId: t.pluggyId } }, create: { ...t, category }, update: t,
        });
      }
    }
  }

  const ruled = entries.map(({ pluggyId, name }) => [pluggyId, ruleCategory(rules, name)]);
  return {
    all, created: data.length, updated,
    plainCategories: entries.filter((_, i) => ruled[i][1] === null).map(({ pluggyId, tx }) => [pluggyId, plainPluggyCategory(tx)]),
    ruleCategories: ruled.filter(([, category]) => category !== null),
  };
}

/**
 * O mesmo dinheiro visto duas vezes, depois de todas as contas da conexão sincronizadas:
 * - pagamento de fatura que aparece no cartão como entrada: não é receita nem estorno;
 * - PIX no crédito: o gasto fica só na cobrança do cartão, que é o que se paga. A entrada do limite e o PIX que sai da
 *   conta viram transferência entre contas próprias — antes, o PIX e a cobrança somavam o mesmo gasto duas vezes. A
 *   categoria não se perde: a cobrança herda a do PIX quando a dela não diz nada, ou quando a do PIX é de uma regra do
 *   usuário. Sem a cobrança no cartão, nada muda: tirar o PIX dos totais esconderia o gasto;
 * - estorno de compra: vai para a categoria da compra, de onde o valor é descontado.
 *
 * Só mexe em categoria que ainda é a da Pluggy (`plainCategories`), e só quando algum dos lançamentos chegou depois
 * de `since`: a escolha que o usuário fizer depois disso fica. Devolve quantas linhas mudou.
 */
export async function reconcileTransactions({ userId, accounts, since, plainCategories, ruleCategories }) {
  const isCard = new Map(accounts.map(account => [account.id, account.type === 'credit']));
  const rows = await prisma.transaction.findMany({
    where: { userId, accountId: { in: [...isCard.keys()] }, pluggyId: { not: null } }, select: ROW_FIELDS,
    orderBy: [{ date: 'asc' }, { pluggyId: 'asc' }], // o empate no casamento sai sempre igual
  });
  const cardRows = rows.filter(row => isCard.get(row.accountId));
  const isNew = row => !since || row.createdAt > since;
  const changes = new Map();
  const change = (row, fresh) => {
    Object.assign(row, fresh);
    changes.set(row.id, { ...changes.get(row.id), ...fresh });
  };
  const recategorize = (row, category) => {
    if (row.category !== category && row.category === plainCategories.get(row.pluggyId) && !OWN_TRANSFER_CATEGORIES.includes(row.category)) {
      change(row, { category });
    }
  };

  // A fatura pode ter sido paga de outro banco.
  const billPayments = await prisma.transaction.findMany({
    where: { userId, category: BILL_PAYMENT, amount: { lt: 0 }, account: { type: { not: 'credit' } } }, select: ROW_FIELDS,
  });
  for (const { payment, credit } of matchBillPayments(billPayments, cardRows)) {
    if ([payment, credit].some(isNew)) recategorize(credit, BILL_PAYMENT);
  }

  for (const { funding, payment, charge, following, reversals } of matchPixCredit(rows.filter(row => !isCard.get(row.accountId)), cardRows)) {
    if (![funding, payment, charge, ...reversals].some(isNew)) continue;
    const { category } = payment;
    const byRule = category === ruleCategories.get(payment.pluggyId);
    const installments = [charge, ...following];
    if (!isGeneric(category)) for (const row of installments) if (byRule || isGeneric(row.category)) recategorize(row, category);
    for (const row of [funding, payment, ...reversals]) recategorize(row, OWN_TRANSFER);
    if (byRule) change(payment, { category: OWN_TRANSFER });
    if (payment.paymentType === 'debit') change(payment, { paymentType: 'pix' });
    installments.forEach((row, i) => {
      if (row.paymentType === 'credit') change(row, { paymentType: 'pix_credit' });
      if (following.length) change(row, { installmentNumber: i + 1, totalInstallments: installments.length });
    });
  }
  for (const { known, row } of laterPixCreditInstallments(cardRows)) {
    if (!isNew(row) && !changes.has(known.id)) continue;
    change(row, { paymentType: 'pix_credit' });
    if (isGeneric(row.category) && !isGeneric(known.category)) recategorize(row, known.category);
  }

  for (const refund of cardRows.filter(row => row.amount > 0 && isNew(row))) {
    const category = refundedCategory(refund, cardRows);
    if (category) recategorize(refund, category);
  }

  for (const [id, data] of changes) await prisma.transaction.update({ where: { id }, data });
  return changes.size;
}
