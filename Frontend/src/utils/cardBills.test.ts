import { describe, it, expect } from 'vitest';
import { billDateOf, billMonthOf, cardBills, unpaidCardBills } from './cardBills';
import { computeFinancialStats } from '../hooks/useFinancialStats';
import { computeNetWorth } from './reports';
import type { Account, Transaction } from '../types';

const acc = (over: Partial<Account>): Account => ({ id: 'x', name: 'Conta', bank: 'Banco', type: 'checking', balance: 0, color: '#fff', ...over });
let n = 0;
const tx = (date: string, amount: number, over: Partial<Transaction> & Record<string, unknown> = {}): Transaction =>
  ({ id: `t${n++}`, name: 'Compra', category: 'Compras', date, amount, accountId: 'card', paymentType: 'credit', ...over }) as Transaction;
const payment = (date: string, amount: number) => tx(date, -amount, { accountId: 'chk', paymentType: 'debit', category: 'Pagamento de fatura' });

const chk = acc({ id: 'chk' });
/** Fecha dia 12 (estimado) e vence dia 19, como os cartões que a sincronização cria sem dia de fechamento. */
const card = acc({ id: 'card', type: 'credit', dueDay: 19 });
const TODAY = '2026-12-24';
const byMonth = (txs: Transaction[], accounts = [chk, card], today = TODAY) =>
  Object.fromEntries(cardBills(txs, accounts, today).map(b => [b.month, b.amount]));
const unpaid = (txs: Transaction[], accounts = [chk, card], today = TODAY) =>
  unpaidCardBills(txs, accounts, today).map(b => [b.date, b.amount, b.next]);

describe('billMonthOf — em que mês vence', () => {
  it('o mês informado pelo banco vale sobre a data da compra', () => {
    expect(billMonthOf({ date: '2026-12-01', billMonth: '2027-02' }, card)).toBe('2027-02');
    expect(billMonthOf({ date: '2026-12-01', billMonth: null }, card)).toBe('2026-12');
  });
  it('sem ele, o ciclo do cartão; sem fechamento, estimado 7 dias antes do vencimento', () => {
    expect(['2026-12-12', '2026-12-13'].map(date => billMonthOf({ date }, card))).toEqual(['2026-12', '2027-01']);
    expect(['2026-11-28', '2026-11-29'].map(date => billMonthOf({ date }, { closingDay: 28, dueDay: 5 }))).toEqual(['2026-12', '2027-01']);
  });
  it('só com o fechamento, vence no mês em que fecha; sem dia nenhum, no mês da compra', () => {
    expect(['2026-12-10', '2026-12-11'].map(date => billMonthOf({ date }, { closingDay: 10 }))).toEqual(['2026-12', '2027-01']);
    expect(billMonthOf({ date: '2026-12-31' }, {})).toBe('2026-12');
  });
});

describe('billDateOf — em que dia vence', () => {
  it('o dia de vencimento do cartão, no mês da fatura; sem ele, o dia da compra', () => {
    expect(['2026-12-12', '2026-12-13'].map(date => billDateOf({ date }, card))).toEqual(['2026-12-19', '2027-01-19']);
    expect(billDateOf({ date: '2027-01-10', billMonth: '2027-02' }, { dueDay: 31 })).toBe('2027-02-28');
    expect(billDateOf({ date: '2026-12-13' })).toBe('2026-12-13');
  });
});

describe('cardBills — quanto é cada fatura', () => {
  it('compras menos estornos; o pagamento da fatura, dos dois lados, não entra', () => {
    expect(byMonth([
      tx('2026-12-01', -300), tx('2026-12-02', 100), tx('2026-12-10', 200, { category: 'Pagamento de fatura' }), payment('2026-12-10', 200),
    ])).toEqual({ '2026-12': 200 });
  });
  it('a parcela de uma fatura parcelada é cobrada, mesmo não sendo gasto novo', () => {
    const txs = [tx('2026-12-01', -250.4, { name: 'Parcelamento de Fatura', category: 'Pagamento de fatura' })];
    expect(byMonth(txs)).toEqual({ '2026-12': 250.4 });
    const s = computeFinancialStats(txs, [chk, card], [], null, [], [], '2026-12', TODAY);
    expect([s.monthCardExpense, s.realized.expense]).toEqual([250.4, 0]);
  });
  it('crédito a favor num cartão não paga a fatura de outro', () => {
    const other = acc({ id: 'other', type: 'credit', dueDay: 19 });
    const bills = cardBills([tx('2026-12-01', 500), tx('2026-12-01', -80, { accountId: 'other' })], [card, other], TODAY);
    expect(bills.map(b => [b.cardId, b.amount])).toEqual([['other', 80]]);
  });
  it('parcela futura entra na fatura dela: a que veio do banco, com ou sem "n/N", e a deduzida', () => {
    expect(byMonth([tx('2026-12-13', -50, { name: 'Loja 1/3' }), tx('2027-01-13', -50, { name: 'Loja 2/3' }), tx('2027-02-13', -20, { name: 'Outra' })]))
      .toEqual({ '2027-01': 50, '2027-02': 50, '2027-03': 70 });
  });
  it('a parcela deduzida segue o mês informado pelo banco, e não a data', () => {
    expect(byMonth([tx('2026-12-10', -50, { name: 'Loja 1/3', billMonth: '2027-01' })])).toEqual({ '2027-01': 50, '2027-02': 50, '2027-03': 50 });
  });
  it('parcela futura que o banco lançou sem dizer que é parcela, e com o nome cortado, não soma com a deduzida', () => {
    const cut = { name: 'MERCADOLIVRE*MERC' };
    expect(byMonth([tx('2026-12-13', -50.02, { name: 'MERCADOLIVRE*MERCADOLIVRE 1/3' }), tx('2027-01-13', -50, cut), tx('2027-02-13', -50, cut)]))
      .toEqual({ '2027-01': 50.02, '2027-02': 50, '2027-03': 50 });
  });
  it('a fatura informada pelo banco completa a próxima quando faltam lançamentos, sem mexer nas outras', () => {
    const synced = { ...card, pendingBill: 400 };
    expect(byMonth([tx('2026-12-01', -90), tx('2026-12-15', -150)], [synced])).toEqual({ '2026-12': 90, '2027-01': 400 });
    expect(byMonth([tx('2026-12-15', -650)], [synced])).toEqual({ '2027-01': 650 });
  });
  it('compra no crédito importada sem conta de cartão conta no mês dela', () => {
    expect(byMonth([tx('2026-12-20', -30, { accountId: undefined })], [chk])).toEqual({ '2026-12': 30 });
  });
});

describe('unpaidCardBills — o que falta pagar', () => {
  it('a que venceu conta como paga; a aberta e as seguintes, inteiras', () => {
    expect(unpaid([tx('2026-12-01', -900), payment('2026-12-15', 900), tx('2026-12-20', -120), tx('2027-01-20', -40)]))
      .toEqual([['2027-01-19', 120, true], ['2027-02-19', 40, false]]);
  });
  it('entre o fechamento e o vencimento, abate o que já foi pago; o pagamento de antes do fechamento é da fatura anterior', () => {
    const open = [tx('2026-12-01', -900)];
    const at = (...payments: Transaction[]) => unpaid([...open, ...payments], [chk, card], '2026-12-16');
    expect(at()).toEqual([['2026-12-19', 900, true]]);
    expect(at(payment('2026-12-14', 300))).toEqual([['2026-12-19', 600, true]]);
    expect(at(payment('2026-12-14', 900))).toEqual([]);
    expect(at(payment('2026-12-05', 900))).toEqual([['2026-12-19', 900, true]]);
  });
  it('um pagamento só não abate duas faturas', () => {
    const other = acc({ id: 'other', type: 'credit', dueDay: 21 });
    const txs = [tx('2026-12-01', -500), tx('2026-12-01', -500, { accountId: 'other' }), payment('2026-12-15', 700)];
    expect(unpaid(txs, [chk, card, other], '2026-12-16')).toEqual([['2026-12-21', 300, true]]);
  });
  it('cartão sem dia de vencimento: a fatura pendente do cadastro é a do mês corrente', () => {
    expect(unpaid([tx('2026-12-02', -50)], [acc({ id: 'card', type: 'credit', pendingBill: 500 })])).toEqual([['2026-12-31', 500, true]]);
  });
  it('é o mesmo número no total devido do Dashboard e no patrimônio líquido', () => {
    const txs = [tx('2026-12-20', -120, { name: 'Loja 1/3' }), tx('2026-12-21', -80)];
    const accounts = [{ ...chk, balance: 1000 }, card];
    const s = computeFinancialStats(txs, accounts, [], null, [], [], '2026-12', TODAY);
    const worth = computeNetWorth(accounts, [], [], txs, TODAY);
    expect(s.totalOwed).toBe(440);
    expect(worth).toMatchObject({ pendingBills: 200, cardInstallments: 240, liabilities: 440, total: 560 });
  });
});
