// Compras parceladas e faturas do cartão, para o assistente. Espelha `utils/installments.ts` e `utils/cardBills.ts` do
// frontend, em centavos: o que ele diz que falta pagar tem de ser o que a tela mostra. Backend e frontend não
// compartilham módulos, então server.assistant-data.test.js confere as duas versões com os mesmos dados.
//
// As linhas são as de `loadSnapshot`: `cents` negativo é saída, `card` diz se é de cartão e `ownTransfer`, se a
// categoria é de transferência entre contas próprias ou de pagamento de fatura.
import { billDueDate, billPeriod, closingDayFor, dateInMonth, daysBetween, shiftMonthKey } from './dates.js';
import { nextBillDueDate } from './notificationsCore.js';

/** Categorias do pagamento da fatura visto da conta corrente. */
const BILL_PAYMENT_CATEGORIES = ['Pagamento de fatura', 'Credit card payment'];
const INSTALLMENT_SUFFIX = /^(.*?)(?:\s+|[\s\-–]*parc(?:ela)?\.?\s*)(\d{1,2})\s*\/\s*(\d{1,2})\s*$/i;
const MAX_INSTALLMENTS = 600;

const sum = values => values.reduce((total, value) => total + value, 0);
const monthOf = date => date.slice(0, 7);
const byDate = (a, b) => a.date.localeCompare(b.date);
/** Lista de `key` num Map de listas, criada na primeira vez. */
const listOf = (map, key) => map.get(key) ?? map.set(key, []).get(key);

/** Lançamento de cartão: está numa conta de cartão (`cardIds`), ou foi importado como crédito sem ter uma. */
export const isCardTransaction = (t, cardIds) => ['credit', 'pix_credit'].includes(t.paymentType) || cardIds.has(t.accountId);

/* -------------------------------------------------------------------------- */
/*                              COMPRAS PARCELADAS                            */
/* -------------------------------------------------------------------------- */

/** Sufixo de parcela no fim do nome ("Loja 3/10"), ou `null` ("12/05", "1/1" e "0/3" não são parcela). */
export function parseInstallment(name) {
  const match = INSTALLMENT_SUFFIX.exec(name);
  if (!match) return null;
  const number = Number(match[2]);
  const total = Number(match[3]);
  if (total < 2 || number < 1 || number > total) return null;
  return { baseName: match[1].replace(/[\s\-–]+$/, '').trim(), number, total };
}

/** Parcela de compra no cartão ou de PIX no crédito: pelos campos do banco, quando vieram, ou pelo sufixo do nome. */
export function installmentOf(row) {
  if (row.cents >= 0 || (row.paymentType !== 'credit' && row.paymentType !== 'pix_credit')) return null;
  const named = parseInstallment(row.name);
  const { installmentNumber: number, totalInstallments: total } = row;
  if (number >= 1 && total >= 2 && total <= MAX_INSTALLMENTS && number <= total) return { baseName: named?.baseName ?? row.name.trim(), number, total };
  return named;
}

/** Começo do nome, só letras e números: o banco às vezes corta o nome da compra nas parcelas seguintes. */
const nameStart = name => name.normalize('NFD').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 6);
/** O mesmo valor de parcela, com 2% de folga: a 1ª costuma carregar o arredondamento da divisão. */
const sameAmount = (a, b) => Math.abs(Math.abs(a) - Math.abs(b)) <= Math.abs(b) * 0.02;
const startMonth = ({ row, info }) => shiftMonthKey(monthOf(row.date), 1 - info.number);

/** Compras iguais na mesma chave (mesma loja, parcelas e mês): o número repetido as separa, ordenadas por valor. */
function splitIdenticalPurchases(entries) {
  const byNumber = new Map();
  for (const entry of entries) listOf(byNumber, entry.info.number).push(entry);
  const copies = Math.max(...[...byNumber.values()].map(list => list.length));
  const purchases = Array.from({ length: copies }, () => []);
  for (const list of byNumber.values()) {
    list.sort((a, b) => a.row.cents - b.row.cents).forEach((entry, i) => purchases[i].push(entry));
  }
  return purchases;
}

/** Se dois grupos são partes da mesma compra, separadas por um nome cortado ou pela fatura já fechada na 1ª parcela. */
function isSamePurchase(a, b) {
  const [x, y] = [a[0], b[0]];
  return (x.row.accountId ?? '') === (y.row.accountId ?? '') && x.info.total === y.info.total
    && nameStart(x.info.baseName) === nameStart(y.info.baseName) && sameAmount(x.row.cents, y.row.cents)
    && [-1, 0, 1].some(months => shiftMonthKey(startMonth(x), months) === startMonth(y))
    && a.every(p => b.every(q => p.info.number !== q.info.number && (p.info.number < q.info.number) === (p.row.date < q.row.date)));
}

/** Monta a compra; a parcela que não veio nos dados (`estimated`) é deduzida da mais recente. */
function buildPurchase(entries) {
  const known = new Map(entries.map(entry => [entry.info.number, entry.row]));
  const latest = entries.reduce((a, b) => (b.info.number > a.info.number ? b : a));
  const { total, number: latestNumber } = latest.info;
  const cents = Math.abs(latest.row.cents);
  const day = Number(latest.row.date.slice(8, 10));
  return {
    name: latest.info.baseName || 'Compra parcelada',
    accountId: latest.row.accountId,
    total,
    cents,
    installments: Array.from({ length: total }, (_, i) => {
      const number = i + 1;
      const row = known.get(number);
      if (row) return { number, date: row.date, cents: Math.abs(row.cents), billMonth: row.billMonth, estimated: false };
      return {
        number, cents, estimated: true,
        date: dateInMonth(shiftMonthKey(startMonth(latest), i), day),
        billMonth: latest.row.billMonth && shiftMonthKey(latest.row.billMonth, number - latestNumber),
      };
    }),
  };
}

/** Compras parceladas no cartão, reagrupadas a partir das parcelas. */
export function cardPurchases(rows) {
  const groups = new Map();
  for (const row of rows) {
    const info = row.ownTransfer ? null : installmentOf(row);
    if (!info) continue;
    listOf(groups, [row.accountId ?? '', info.baseName.toLowerCase().replace(/\s+/g, ' '), info.total, startMonth({ row, info })].join('|')).push({ row, info });
  }
  const parts = [];
  for (const [, entries] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    for (const part of splitIdenticalPurchases(entries)) {
      const same = parts.find(other => isSamePurchase(other, part));
      if (same) same.push(...part); else parts.push(part);
    }
  }
  return parts.map(buildPurchase);
}

/**
 * Parcelas que ainda vão cair. `deduced`: as que o banco não lançou, tiradas das que vieram. `unnumbered`: as que ele
 * lançou sem dizer que são parcelas — cobrança com data futura no cartão só pode ser uma.
 */
export function scheduledInstallments({ rows, today }) {
  const unnumbered = rows.filter(row => row.card && row.cents < 0 && row.date > today && !installmentOf(row)).sort(byDate);
  // Pela próxima parcela, como na tela: duas compras parecidas podem disputar a mesma cobrança sem número.
  const nextDate = purchase => purchase.installments.find(i => i.date > today)?.date ?? '';
  const purchases = cardPurchases(rows).sort((a, b) => nextDate(a).localeCompare(nextDate(b)) || a.name.localeCompare(b.name));
  const deduced = [];
  for (const purchase of purchases) {
    for (const i of purchase.installments) {
      if (!i.estimated || i.date <= today) continue;
      // A parcela já lançada sem número é esta mesma: conta uma vez só.
      const posted = unnumbered.findIndex(row => row.accountId === purchase.accountId && nameStart(row.name) === nameStart(purchase.name)
        && sameAmount(row.cents, i.cents) && Math.abs(daysBetween(row.date, i.date)) <= 31);
      if (posted >= 0) unnumbered.splice(posted, 1);
      else deduced.push({ accountId: purchase.accountId, ...i });
    }
  }
  return { purchases, deduced, unnumbered };
}

/* -------------------------------------------------------------------------- */
/*                                   FATURAS                                  */
/* -------------------------------------------------------------------------- */

/** Mês em que vence a fatura de um lançamento: o que o banco informou; sem ele, o do ciclo do cartão ou o da data. */
export function billMonthOf({ date, billMonth }, card) {
  if (billMonth) return billMonth;
  if (card?.dueDay) return monthOf(billDueDate(date, card.dueDay, card.closingDay));
  if (card?.closingDay) return date <= dateInMonth(monthOf(date), card.closingDay) ? monthOf(date) : shiftMonthKey(monthOf(date), 1);
  return monthOf(date);
}

const nextBillMonth = (card, today) => monthOf(card?.dueDay ? nextBillDueDate(card.dueDay, today) : today);

/** As faturas de todos os cartões, por mês de vencimento. `installments` é a parte delas que vem de parcelas. */
function cardBills({ rows, cards, today }) {
  const cardById = new Map(cards.map(card => [card.id, card]));
  const bills = new Map();
  const billOf = (cardId, month) => {
    const key = `${cardId}|${month}`;
    if (!bills.has(key)) bills.set(key, { cardId, month, cents: 0, installments: 0 });
    return bills.get(key);
  };
  const add = (accountId, item, cents, isInstallment) => {
    const card = cardById.get(accountId);
    const bill = billOf(card?.id ?? '', billMonthOf(item, card));
    bill.cents += cents;
    if (isInstallment) bill.installments += cents;
  };
  // Toda cobrança conta, seja qual for a categoria; o pagamento da fatura não entra.
  for (const row of rows) {
    if (row.card && (row.cents < 0 || !row.ownTransfer)) add(row.accountId, row, -row.cents, installmentOf(row) !== null || (row.cents < 0 && row.date > today));
  }
  for (const i of scheduledInstallments({ rows, today }).deduced) add(i.accountId, i, i.cents, true);
  for (const bill of bills.values()) bill.cents = Math.max(0, bill.cents);

  // A fatura pendente do cadastro é a que vence primeiro. O banco conhece compras que a sincronização pode não ter
  // importado, então vale o maior dos dois.
  for (const card of cards) {
    if (!card.dueDay || !card.pendingBill) continue;
    const bill = billOf(card.id, nextBillMonth(card, today));
    bill.cents = Math.max(bill.cents, card.pendingBill);
  }
  return [...bills.values()].filter(bill => bill.cents > 0);
}

/**
 * O que falta pagar de cartão de hoje em diante: [{ date, cents, installments }], uma linha por fatura, com a data do
 * vencimento. A que já venceu conta como paga; a que fechou e ainda não venceu é abatida dos pagamentos feitos depois
 * do fechamento. `rows`, `cards` e `today` são os do retrato de `loadSnapshot`.
 */
export function unpaidCardBills({ rows, cards, today }) {
  const cardById = new Map(cards.map(card => [card.id, card]));
  const unpaid = cardBills({ rows, cards, today }).flatMap(({ cardId, month, cents, installments }) => {
    const card = cardById.get(cardId);
    const next = nextBillMonth(card, today);
    if (month < next) return [];
    const closedOn = month === next && card?.dueDay ? billPeriod(month, closingDayFor(card.dueDay, card.closingDay), card.dueDay).end : null;
    return [{ cardId, date: dateInMonth(month, card?.dueDay ?? 31), cents, installments, next: month === next, closedOn }];
  });
  // Sem dia de vencimento não se sabe de que mês é a fatura pendente do cadastro: vale como a do mês corrente.
  for (const card of cards) {
    if (card.dueDay || !card.pendingBill) continue;
    const bill = unpaid.find(b => b.cardId === card.id && b.next);
    if (bill) bill.cents = Math.max(bill.cents, card.pendingBill);
    else unpaid.push({ cardId: card.id, date: dateInMonth(monthOf(today), 31), cents: card.pendingBill, installments: 0, next: true, closedOn: null });
  }

  // O pagamento não diz de qual cartão é: abate das faturas fechadas, da que vence primeiro em diante.
  const payments = rows.filter(row => !row.card && row.cents < 0 && row.date <= today && BILL_PAYMENT_CATEGORIES.includes(row.category))
    .map(row => ({ date: row.date, left: -row.cents }));
  for (const bill of unpaid.sort(byDate)) {
    for (const payment of payments) {
      if (!bill.closedOn || payment.date <= bill.closedOn) continue;
      const used = Math.min(payment.left, bill.cents);
      payment.left -= used;
      bill.cents -= used;
    }
  }
  return unpaid.filter(bill => bill.cents > 0)
    .map(({ date, cents, installments }) => ({ date, cents, installments: Math.min(cents, Math.max(0, installments)) }));
}

/**
 * Compras com parcela a vencer: [{ name, total, next, cents, left, remaining, endMonth }]. Nas que o banco lança sem
 * "n de N", `total` e `next` são `null`: só se sabe quantas faltam.
 */
export function openPurchases({ rows, cards, today }) {
  const cardById = new Map(cards.map(card => [card.id, card]));
  const { purchases, unnumbered } = scheduledInstallments({ rows, today });
  const summary = (accountId, ahead) => ({
    cents: ahead[0].cents,
    left: ahead.length,
    remaining: sum(ahead.map(i => i.cents)),
    endMonth: billMonthOf(ahead[ahead.length - 1], cardById.get(accountId)),
  });

  const numbered = purchases.map(p => ({ ...p, ahead: p.installments.filter(i => i.date > today) })).filter(p => p.ahead.length > 0)
    .map(p => ({ name: p.name, total: p.total, next: p.ahead[0].number, ...summary(p.accountId, p.ahead) }));
  const series = new Map();
  for (const row of unnumbered) listOf(series, [row.accountId ?? '', nameStart(row.name), row.cents].join('|')).push(row);
  return [
    ...numbered,
    ...[...series.values()].map(list => ({
      name: list[0].name, total: null, next: null, ...summary(list[0].accountId, list.map(row => ({ ...row, cents: -row.cents }))),
    })),
  ];
}
