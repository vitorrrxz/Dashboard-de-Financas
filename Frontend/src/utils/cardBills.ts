// Faturas do cartão: em que mês vence cada lançamento, quanto é a fatura de cada mês e quanto falta
// pagar. Um lugar só, para o Dashboard, a projeção e o patrimônio líquido mostrarem o mesmo número.
// Valores em reais; aqui a cobrança é positiva e o estorno, negativo (o contrário da transação).
import type { Account, Transaction } from '../types';
import { billDueDate, billPeriod, closingDayFor, dateInMonth, daysBetween, nextDueOnOrAfter, shiftMonth } from './dates';
import { isOwnTransfer } from './categories';
import { groupInstallmentPurchases, installmentOf, nameStart, sameInstallmentAmount } from './installments';

/** Categorias do pagamento da fatura visto da conta corrente (parte de `OWN_TRANSFER_CATEGORIES`). */
const BILL_PAYMENT_CATEGORIES = ['Pagamento de fatura', 'Credit card payment'];

type Billable = Pick<Transaction, 'date' | 'billMonth'>;

export interface CardBill {
  /** Conta do cartão; '' para compra no crédito importada sem uma conta de cartão. */
  cardId: string;
  /** Mês em que a fatura vence (YYYY-MM). */
  month: string;
  /** Dia do vencimento; `undefined` se não está no cadastro do cartão. */
  dueDay?: number;
  /** Compras menos estornos. Nunca negativo: crédito a favor num cartão não paga a fatura de outro. */
  amount: number;
  items: { date: string; amount: number }[];
  /** Todos os lançamentos vieram com o mês da fatura informado pelo banco. */
  fromBank: boolean;
}

/** Uma fatura (ou o que falta dela) a pagar de hoje em diante. */
export interface UnpaidBill {
  cardId: string;
  /** Vencimento (YYYY-MM-DD); sem dia de vencimento no cadastro, o fim do mês. */
  date: string;
  amount: number;
  /** É a próxima fatura do cartão; as outras são compras e parcelas das seguintes. */
  next: boolean;
}

// Somar floats acumula ruído de ponto flutuante: arredonda ao centavo na saída (ver FIN-015).
const round = (value: number) => Math.round(value * 100) / 100;

export const cardsOf = (accounts: Account[]) => new Map(accounts.filter(a => a.type === 'credit').map(a => [a.id, a]));

/** Lançamento de cartão: está numa conta de cartão, ou foi importado como crédito sem ter uma. */
export function isCardTransaction(t: Pick<Transaction, 'accountId' | 'paymentType'>, cards: Map<string, Account>): boolean {
  return t.paymentType === 'credit' || t.paymentType === 'pix_credit' || (!!t.accountId && cards.has(t.accountId));
}

/** `isCardTransaction` já com os cartões destas contas. */
export function cardPredicate(accounts: Account[]): (t: Pick<Transaction, 'accountId' | 'paymentType'>) => boolean {
  const cards = cardsOf(accounts);
  return t => isCardTransaction(t, cards);
}

/**
 * Mês (YYYY-MM) em que vence a fatura de um lançamento: o que o banco informou; sem ele, o do ciclo do
 * cartão pela data da compra (sem dia de fechamento, estimado a partir do vencimento). Cartão sem nenhum
 * dos dois dias: o mês civil da compra.
 */
export function billMonthOf(item: Billable, card?: Pick<Account, 'dueDay' | 'closingDay'>): string {
  if (item.billMonth) return item.billMonth;
  const month = item.date.slice(0, 7);
  if (card?.dueDay) return billDueDate(item.date, card.dueDay, card.closingDay).slice(0, 7);
  if (card?.closingDay) return item.date <= dateInMonth(month, card.closingDay) ? month : shiftMonth(month, 1);
  return month;
}

/** Vencimento (YYYY-MM-DD) da fatura de um lançamento; sem o dia de vencimento no cadastro, vale o dia da compra. */
export const billDateOf = (item: Billable, card?: Pick<Account, 'dueDay' | 'closingDay'>) =>
  dateInMonth(billMonthOf(item, card), card?.dueDay || Number(item.date.slice(8, 10)));

/** Mês da próxima fatura a pagar. Sem dia de vencimento, o mês corrente. */
const nextBillMonth = (card: Account | undefined, today: string) =>
  (card?.dueDay ? nextDueOnOrAfter(today, card.dueDay) : today).slice(0, 7);

/**
 * As faturas de todos os cartões, por mês de vencimento. Toda cobrança conta, seja qual for a categoria:
 * a parcela de uma fatura parcelada, por exemplo, não é gasto novo, mas é cobrada. O pagamento da fatura
 * não entra. Inclui as parcelas futuras que o banco ainda não lançou, deduzidas das que vieram.
 */
export function cardBills(transactions: Transaction[], accounts: Account[], today: string): CardBill[] {
  const cards = cardsOf(accounts);
  const bills = new Map<string, CardBill>();
  const billOf = (cardId: string, month: string) => {
    const key = `${cardId}|${month}`;
    const bill = bills.get(key) ?? { cardId, month, dueDay: cards.get(cardId)?.dueDay || undefined, amount: 0, items: [], fromBank: true };
    bills.set(key, bill);
    return bill;
  };
  const add = (accountId: string | undefined, item: Billable, amount: number) => {
    const card = accountId ? cards.get(accountId) : undefined;
    const bill = billOf(card?.id ?? '', billMonthOf(item, card));
    bill.items.push({ date: item.date, amount });
    if (!item.billMonth) bill.fromBank = false;
  };

  for (const t of transactions) {
    if (isCardTransaction(t, cards) && (t.amount < 0 || !isOwnTransfer(t))) add(t.accountId, t, -t.amount);
  }
  // O banco pode já ter lançado a parcela futura sem dizer que é parcela: ela entrou acima, e a deduzida seria a mesma.
  const unnumbered = transactions.filter(t => t.amount < 0 && t.date > today && isCardTransaction(t, cards) && !installmentOf(t))
    .sort((a, b) => a.date.localeCompare(b.date));
  for (const purchase of groupInstallmentPurchases(transactions.filter(t => !isOwnTransfer(t)), today)) {
    for (const i of purchase.installments) {
      if (!i.estimated || i.date <= today) continue;
      const posted = unnumbered.findIndex(t => t.accountId === purchase.accountId && nameStart(t.name) === nameStart(purchase.name)
        && sameInstallmentAmount(t.amount, i.amount) && Math.abs(daysBetween(t.date, i.date)) <= 31);
      if (posted >= 0) unnumbered.splice(posted, 1);
      else add(purchase.accountId, i, i.amount);
    }
  }
  for (const bill of bills.values()) bill.amount = Math.max(0, round(bill.items.reduce((s, i) => s + i.amount, 0)));

  // A fatura pendente do cadastro é a que vence primeiro. O banco conhece compras que a sincronização pode
  // não ter importado, então vale o maior dos dois.
  for (const card of cards.values()) {
    if (!card.dueDay || !card.pendingBill) continue;
    const bill = billOf(card.id, nextBillMonth(card, today));
    bill.amount = Math.max(bill.amount, card.pendingBill);
  }
  return [...bills.values()].filter(b => b.amount > 0);
}

/**
 * O que falta pagar de cartão de hoje em diante. Fatura que já venceu conta como paga; a que fechou e
 * ainda não venceu é abatida dos pagamentos feitos depois do fechamento.
 */
export function unpaidCardBills(transactions: Transaction[], accounts: Account[], today: string): UnpaidBill[] {
  const cards = cardsOf(accounts);
  const unpaid = cardBills(transactions, accounts, today).flatMap(bill => {
    const card = cards.get(bill.cardId);
    const next = nextBillMonth(card, today);
    if (bill.month < next) return [];
    const isNext = bill.month === next;
    const closedOn = isNext && card?.dueDay ? billPeriod(bill.month, closingDayFor(card.dueDay, card.closingDay), card.dueDay).end : null;
    return [{ cardId: bill.cardId, date: dateInMonth(bill.month, bill.dueDay ?? 31), amount: bill.amount, next: isNext, closedOn }];
  });
  // Sem dia de vencimento não se sabe de que mês é a fatura pendente do cadastro: vale como a do mês corrente.
  for (const card of cards.values()) {
    if (card.dueDay || !card.pendingBill) continue;
    const bill = unpaid.find(b => b.cardId === card.id && b.next);
    if (bill) bill.amount = Math.max(bill.amount, card.pendingBill);
    else unpaid.push({ cardId: card.id, date: dateInMonth(today.slice(0, 7), 31), amount: card.pendingBill, next: true, closedOn: null });
  }

  // O pagamento não diz de qual cartão é: abate das faturas fechadas, da que vence primeiro em diante.
  const payments = transactions
    .filter(t => t.amount < 0 && t.date <= today && BILL_PAYMENT_CATEGORIES.includes(t.category) && !isCardTransaction(t, cards))
    .map(t => ({ date: t.date, left: -t.amount }));
  unpaid.sort((a, b) => a.date.localeCompare(b.date));
  for (const bill of unpaid) {
    for (const payment of payments) {
      if (!bill.closedOn || payment.date <= bill.closedOn) continue;
      const used = Math.min(payment.left, bill.amount);
      payment.left -= used;
      bill.amount -= used;
    }
  }
  return unpaid.map(({ cardId, date, amount, next }) => ({ cardId, date, amount: round(amount), next })).filter(b => b.amount > 0);
}
