// @vitest-environment node
// Assistente — as contas. A segunda metade compara cada uma com a versão da tela, sobre os mesmos dados
// fictícios: o assistente e o app não podem dizer totais diferentes.
import { describe, it, expect, vi } from 'vitest';
import {
  budgetsOverview, buildSnapshot, categoryMerchants, categorySpending, compareMonths, debtSchedule, loadSnapshot,
  monthlyHistory, realizedMonth, recurringCharges, referenceIncome, searchTransactions, simulateSavings, spendingBaseline,
  upcomingBills,
} from './server/lib/assistantData.js';
import { maskDescription } from './server/lib/assistantPrivacy.js';
import { cardPurchases, openPurchases, unpaidCardBills } from './server/lib/cardBills.js';
import { OWN_TRANSFER_CATEGORIES } from './server/lib/pluggyHelpers.js';
import { computeBudgetProgress } from '../Frontend/src/utils/budget.ts';
import { unpaidCardBills as unpaidBillsOnScreen } from '../Frontend/src/utils/cardBills.ts';
import { remainingDebtSchedule } from '../Frontend/src/utils/debts.ts';
import { groupInstallmentPurchases } from '../Frontend/src/utils/installments.ts';
import { computeRealized } from '../Frontend/src/utils/realized.ts';
import { detectSubscriptions, monthlySubscriptionCost } from '../Frontend/src/utils/subscriptions.ts';

const TODAY = '2026-12-24';

/** Um lançamento já no formato interno; valor em centavos. */
const row = (date, cents, over = {}) => ({
  date, cents, name: 'Loja', category: 'Outros', paymentType: 'debit', accountId: 'conta', card: false, foreign: null,
  installmentNumber: null, totalInstallments: null, billMonth: null, recordedOn: null, ...over, ownTransfer: OWN_TRANSFER_CATEGORIES.includes(over.category),
});
const onCard = { accountId: 'cartao', paymentType: 'credit', card: true };
const snap = (rows, over = {}) => buildSnapshot({ today: TODAY, rows, ...over });

describe('entrou e saiu', () => {
  it('conta só até hoje: lançamento futuro é compromisso, não gasto', () => {
    const s = snap([row('2026-12-05', 500000), row('2026-12-24', -20000), row('2026-12-28', -99900, onCard), row('2027-01-02', -100)]);
    expect(realizedMonth(s, '2026-12')).toMatchObject({ income: 500000, expense: 20000, balance: 480000, until: TODAY, partial: true, count: 2 });
    expect(realizedMonth(s, '2027-01')).toMatchObject({ income: 0, expense: 0, until: null });
  });

  it('estorno no cartão diminui o que saiu, na categoria dele, e nunca é entrada', () => {
    const s = snap([
      row('2026-12-01', -30000, { ...onCard, category: 'Compras' }), row('2026-12-10', 10000, { ...onCard, category: 'Compras' }),
      row('2026-12-11', 5000, { ...onCard, category: 'Lazer' }),
    ]);
    const december = realizedMonth(s, '2026-12');
    expect(december).toMatchObject({ income: 0, expense: 15000, balance: -15000 });
    expect(december.expenseByCategory).toEqual([{ name: 'Compras', cents: 20000, count: 2 }, { name: 'Lazer', cents: -5000, count: 1 }]);
    expect(december.expenseByKind.credit).toBe(15000);
  });

  it.each(OWN_TRANSFER_CATEGORIES)('"%s" fica fora do que entrou e do que saiu', category => {
    const s = snap([row('2026-12-02', -1000), row('2026-12-03', -80000, { category }), row('2026-12-03', 80000, { category })]);
    expect(realizedMonth(s, '2026-12')).toMatchObject({ income: 0, expense: 1000, count: 1 });
    // Nem serve de início do histórico.
    expect(snap([row('2026-10-01', -5, { category }), row('2026-12-02', -1000)]).firstDate).toBe('2026-12-02');
  });

  it('separa as formas de pagamento, com e sem os campos de parcela da sincronização', () => {
    const s = snap([
      row('2026-12-01', -1, { paymentType: 'pix' }), row('2026-12-01', -2), row('2026-12-01', -4, { ...onCard, paymentType: 'pix_credit' }),
      row('2026-12-01', -8, onCard), row('2026-12-01', -16, { ...onCard, name: 'Loja 2/3' }),
      row('2026-12-01', -32, { ...onCard, installmentNumber: 1, totalInstallments: 5 }),
      row('2026-12-01', -64, { ...onCard, installmentNumber: 1, totalInstallments: 1 }),
    ]);
    expect(realizedMonth(s, '2026-12').expenseByKind).toEqual({ pix: 1, debit: 2, pixCredit: 4, credit: 72, installment: 48 });
  });
});

describe('comparação entre meses', () => {
  const november = [row('2026-11-01', 400000), row('2026-11-20', -50000, { category: 'Lazer' }), row('2026-11-28', -90000, { category: 'Lazer' })];

  it('mês em andamento: só os mesmos dias do anterior, com o total dele inteiro à parte', () => {
    const c = compareMonths(snap([...november, row('2026-12-02', -80000, { category: 'Lazer' }), row('2026-12-30', -1, onCard)]), '2026-12');
    expect(c).toMatchObject({
      baseMonth: '2026-11', baseUntil: '2026-11-24', partial: true, current: { expense: 80000 }, base: { income: 400000, expense: 50000 }, fullBase: { expense: 140000 },
    });
    expect(c.categories).toEqual([{ name: 'Lazer', current: 80000, base: 50000, change: 30000 }]);
  });

  it('mês fechado: inteiro contra inteiro', () => {
    const c = compareMonths(snap([row('2026-10-01', -1000), row('2026-10-31', -9000), row('2026-11-30', -4000)]), '2026-11');
    expect(c).toMatchObject({ partial: false, until: '2026-11-30', baseUntil: '2026-10-31', current: { expense: 4000 }, base: { expense: 10000 }, fullBase: null });
  });

  it('sem histórico completo do mês anterior, não compara: diz desde quando há dados', () => {
    const late = snap([row('2026-11-06', -50000), row('2026-12-02', -30000)]);
    expect(compareMonths(late, '2026-12')).toEqual({ unavailable: 'history', firstDate: '2026-11-06' });
    // Até o dia 5, o mês conta como inteiro.
    expect(compareMonths(snap([row('2026-11-05', -50000), row('2026-12-02', -30000)]), '2026-12').base.expense).toBe(50000);
  });

  it('dia que não existe no mês anterior vira o último dia dele; e vira o ano', () => {
    const march = buildSnapshot({ today: '2026-03-30', rows: [row('2026-02-01', -5), row('2026-02-28', -5), row('2026-03-01', -1)] });
    expect(compareMonths(march, '2026-03')).toMatchObject({ baseUntil: '2026-02-28', base: { expense: 10 } });
    const january = buildSnapshot({ today: '2026-01-10', rows: [row('2025-12-03', -7), row('2025-12-11', -7)] });
    expect(compareMonths(january, '2026-01')).toMatchObject({ baseMonth: '2025-12', base: { expense: 7 } });
  });

  it('aceita outro mês de base e recusa mês futuro ou base depois do mês', () => {
    const s = snap([row('2025-12-01', -100), row('2026-12-01', -300)]);
    expect(compareMonths(s, '2026-12', '2025-12')).toMatchObject({ base: { expense: 100 }, current: { expense: 300 } });
    expect(compareMonths(s, '2027-01')).toEqual({ unavailable: 'future' });
    expect(compareMonths(s, '2026-11', '2026-12')).toEqual({ unavailable: 'order' });
  });
});

describe('histórico, categorias e média', () => {
  const rows = [
    row('2026-09-10', -99999), // setembro começa no dia 10: incompleto
    row('2026-10-02', -30000, { category: 'Mercado' }), row('2026-10-03', 100000), row('2026-11-02', -10000, { category: 'Mercado' }),
    row('2026-11-05', -20000, { category: 'Lazer' }), row('2026-12-02', -70000, { category: 'Mercado' }),
  ];

  it('a média usa só os meses inteiros', () => {
    const { months, average } = monthlyHistory(snap(rows), 6);
    expect(months.map(m => [m.month, m.covered, m.partial])).toEqual([
      ['2026-09', false, false], ['2026-10', true, false], ['2026-11', true, false], ['2026-12', true, true],
    ]);
    expect(average).toEqual({ months: 2, income: 50000, expense: 30000, balance: 20000 });
    expect(monthlyHistory(snap([]), 6)).toEqual({ months: [], average: null });
  });

  it('soma as categorias do intervalo', () => {
    const spending = categorySpending(snap(rows), '2026-10', '2026-12');
    expect(spending).toMatchObject({ expense: 130000, completeMonths: 2 });
    expect(spending.categories).toEqual([
      { name: 'Mercado', cents: 110000, count: 3, average: 20000 }, { name: 'Lazer', cents: 20000, count: 1, average: 10000 },
    ]);
  });

  it('junta a mesma loja, mesmo com códigos diferentes ou parcelas no nome', () => {
    const s = snap([
      row('2026-12-01', -1000, { name: 'UBER *TRIP 8005928996', category: 'Transporte' }), row('2026-12-02', -2000, { name: 'Uber *Trip 8005928997', category: 'Transporte' }),
      row('2026-12-03', -500, { ...onCard, name: 'Loja 1/3', category: 'Transporte' }), row('2026-12-04', -500, { ...onCard, name: 'Loja 2/5', category: 'Transporte' }),
    ]);
    expect(categoryMerchants(s, 'Transporte', '2026-12', '2026-12', maskDescription)).toEqual([
      { name: 'UBER *TRIP [número]', cents: 3000, count: 2 }, { name: 'Loja', cents: 1000, count: 2 },
    ]);
  });

  it('sem mês inteiro, a base são os últimos 30 dias; com menos que isso, nenhuma', () => {
    expect(spendingBaseline(snap(rows))).toMatchObject({ months: 2, expense: 30000 });
    const recent = spendingBaseline(snap([row('2026-11-20', -70000), row('2026-11-25', -10000), row('2026-12-20', -5000)]));
    expect(recent).toMatchObject({ months: 0, expense: 15000 });
    expect(spendingBaseline(snap([row('2026-12-01', -10000)]))).toBeNull();
    expect(spendingBaseline(snap([]))).toBeNull();
  });
});

describe('assinaturas e recorrências', () => {
  const monthly = (name, cents, dates, over = {}) => dates.map(date => row(date, -cents, { name, category: 'Lazer', ...over }));
  const DATES = ['2026-10-10', '2026-11-10', '2026-12-10'];

  it('soma as cadastradas e as detectadas, sem repetir', () => {
    const s = snap([...monthly('Streaming', 3990, DATES), ...monthly('Academia', 12000, DATES)], {
      recurring: [
        { name: 'ACADEMIA', category: 'Saúde', cents: -12000, frequency: 'monthly', active: true },
        { name: 'Domínio', category: 'Outros', cents: -6000, frequency: 'yearly', active: true },
        { name: 'Pausada', category: 'Outros', cents: -9900, frequency: 'monthly', active: false },
        { name: 'Devedor', category: 'Receita', cents: 50000, frequency: 'monthly', active: true },
      ],
    });
    const { items, monthly: perMonth, yearly } = recurringCharges(s);
    expect(items.map(i => [i.name, i.registered, i.monthly, i.yearly])).toEqual([
      ['ACADEMIA', true, 12000, 144000], ['Streaming', false, 3990, 47880], ['Domínio', true, 500, 6000],
    ]);
    expect([perMonth, yearly]).toEqual([16490, 197880]);
  });

  it('ignora a que parou, a cobrança futura e a compra parcelada', () => {
    const s = snap([
      ...monthly('Cancelada', 2000, ['2026-07-10', '2026-08-10', '2026-09-10']),
      ...monthly('Nova', 2000, ['2026-11-30', '2026-12-20', '2027-01-20']),
      ...monthly('Loja', 5000, DATES, { ...onCard, installmentNumber: 1, totalInstallments: 10 }),
      ...monthly('Sem número', 5000, [...DATES, '2027-01-10'], onCard),
      ...monthly('Sem número, a última já caiu', 5000, DATES, { ...onCard, recordedOn: '2026-10-08' }),
      ...monthly('PIX parcelado', 5000, DATES, { paymentType: 'pix_installment' }),
    ]);
    expect(recurringCharges(s).items).toEqual([]);
  });

  it('guarda o último valor cobrado, para o reajuste aparecer', () => {
    const s = snap([row('2026-10-10', -4000, { name: 'App' }), row('2026-11-10', -4000, { name: 'App' }), row('2026-12-10', -4400, { name: 'App' })]);
    expect(recurringCharges(s).items[0]).toMatchObject({ cents: 4000, lastCents: 4400, lastDate: '2026-12-10' });
  });
});

describe('faturas e dívidas a vencer', () => {
  const card = (over = {}) => ({ id: 'cartao', dueDay: 19, closingDay: null, pendingBill: null, ...over });
  const debt = (over = {}) => ({ name: 'Empréstimo', totalAmount: 100000, paidAmount: 70000, monthlyPayment: 10000, totalInstallments: 10, paidInstallments: 7, nextDueDate: '2026-12-28', ...over });

  it('soma cada fatura no mês em que vence e diz quanto dela é parcela, sem contar como gasto', () => {
    // A 2ª parcela é da fatura que venceu dia 19; a compra do dia 20, da de janeiro.
    const s = snap([row('2026-12-10', -5000, { ...onCard, name: 'Geladeira 2/5' }), row('2026-12-20', -7300, onCard)], { debts: [debt()], cards: [card()] });
    const u = upcomingBills(s, 3);
    expect(u.months).toEqual([
      { month: '2026-12', card: 0, installments: 0, debt: 10000, total: 10000 },
      { month: '2027-01', card: 12300, installments: 5000, debt: 10000, total: 22300 },
      { month: '2027-02', card: 5000, installments: 5000, debt: 10000, total: 15000 },
    ]);
    expect(u).toMatchObject({ after: 5000, total: 52300, overdueDebts: 0 });
    expect(u.items[1]).toEqual({ kind: 'card', name: 'Geladeira', total: 5, next: 3, cents: 5000, left: 3, remaining: 15000, endMonth: '2027-03' });
    expect(realizedMonth(s, '2026-12').expense).toBe(12300);
  });

  it('usa o mês da fatura (billMonth) quando o banco informa, inclusive nas parcelas deduzidas', () => {
    const purchase = { ...onCard, name: 'Geladeira', installmentNumber: 2, totalInstallments: 4 };
    const months = over => upcomingBills(snap([row('2026-12-10', -5000, { ...purchase, ...over })], { cards: [card()] }), 4).months.map(m => m.card);
    expect(months({})).toEqual([0, 5000, 5000, 0]);
    expect(months({ billMonth: '2027-01' })).toEqual([0, 5000, 5000, 5000]);
  });

  it('cobrança futura sem "n de N" é parcela; a mesma, já lançada, não soma com a deduzida', () => {
    const s = snap([
      row('2027-01-05', -3000, { ...onCard, name: 'Livraria Um' }), row('2027-02-05', -3000, { ...onCard, name: 'LIVRARIA' }),
      row('2026-12-05', -5002, { ...onCard, name: 'Mercado Longo 1/3' }), row('2027-01-05', -5000, { ...onCard, name: 'MERCADO LON' }),
    ], { cards: [card()] });
    const u = upcomingBills(s, 3);
    expect(u.months.map(m => [m.card, m.installments])).toEqual([[0, 0], [8000, 8000], [8002, 8002]]);
    expect(u.items).toEqual([
      { kind: 'card', name: 'Mercado Longo', total: 3, next: 2, cents: 5002, left: 2, remaining: 10004, endMonth: '2027-02' },
      { kind: 'card', name: 'Livraria Um', total: null, next: null, cents: 3000, left: 2, remaining: 6000, endMonth: '2027-02' },
    ]);
  });

  it('a fatura pendente do cadastro completa a próxima, e o que já foi pago depois do fechamento sai dela', () => {
    const cardOf = (over, rows = []) => upcomingBills(snap(rows, { cards: [card(over)] }), 2).months.map(m => m.card);
    expect(cardOf({ pendingBill: 9900 }, [row('2026-12-20', -7300, onCard)])).toEqual([0, 9900]);
    const paid = row('2026-12-22', -4000, { category: 'Pagamento de fatura' });
    expect(cardOf({ dueDay: 28 }, [row('2026-12-15', -7300, onCard), paid])).toEqual([3300, 0]);
    // Sem dia de vencimento, a pendente é a do mês corrente.
    expect(cardOf({ dueDay: null, pendingBill: 9900 })).toEqual([9900, 0]);
  });

  it('lê a parcela dos campos do banco ou do nome, também no PIX no crédito', () => {
    const list = [
      row('2026-12-10', -100, { ...onCard, name: 'A 1/2' }), row('2026-12-10', -100, { ...onCard, name: 'B', installmentNumber: 1, totalInstallments: 2 }),
      row('2026-12-10', -100, { name: 'C', paymentType: 'pix_credit', installmentNumber: 1, totalInstallments: 2 }),
      row('2026-12-10', -100, { ...onCard, name: 'D 24/12' }), row('2026-12-10', -100, { name: 'E 1/2' }), row('2026-12-10', 100, { ...onCard, name: 'F 1/2' }),
      row('2026-12-10', -100, { ...onCard, name: 'G', installmentNumber: 1, totalInstallments: 1e9 }),
    ];
    expect(upcomingBills(snap(list), 2).items.map(i => i.name)).toEqual(['A', 'B', 'C']);
  });

  it('separa a parcela vencida de dívida; quitada não aparece', () => {
    const u = upcomingBills(snap([], { debts: [debt({ nextDueDate: '2026-11-28' }), debt({ name: 'Quitada', paidAmount: 100000 })] }), 2);
    expect(u).toMatchObject({ overdueDebts: 10000, total: 30000, months: [{ debt: 10000 }, { debt: 10000 }] });
    expect(u.items).toHaveLength(1);
  });

  it('a renda de referência é a do perfil ou, sem ela, a média do que entrou', () => {
    const rows = [row('2026-11-01', 300000), row('2026-12-01', -1)];
    expect(referenceIncome(snap(rows, { salary: { monthly: 500000, extras: [] } }))).toEqual({ cents: 500000, source: 'profile' });
    expect(referenceIncome(snap(rows))).toEqual({ cents: 300000, source: 'average' });
    expect(referenceIncome(snap([row('2026-11-01', -1)]))).toBeNull();
  });
});

describe('orçamentos, busca e simulação', () => {
  it('orçamento: usa o gasto da tela, separa o que tem data futura e diz quanto sobra por dia', () => {
    const s = snap([
      row('2026-11-01', -5000, { category: 'Moradia' }), row('2026-12-30', -20000, { ...onCard, category: 'Lazer' }), row('2026-12-10', 900000, { category: 'Lazer' }),
      row('2026-12-01', -70000, { ...onCard, category: 'Lazer' }), row('2026-12-05', 10000, { ...onCard, category: 'Lazer' }), // estorno de parte da compra
    ], { budgets: [{ category: 'Lazer', monthlyLimit: 100000 }, { category: 'Compras', monthlyLimit: 1000 }] });
    const o = budgetsOverview(s);
    expect(o.daysLeft).toBe(8);
    expect(o.budgets[0]).toEqual({ category: 'Lazer', limit: 100000, spent: 80000, left: 20000, scheduled: 20000, perDay: 2500 });
    expect(o.withoutBudget).toEqual([{ name: 'Moradia', cents: 5000 }]);
  });

  it('busca: o total é de tudo o que foi achado, e as linhas são limitadas', () => {
    const s = snap([
      ...Array.from({ length: 30 }, (_, i) => row(`2026-12-${String((i % 24) + 1).padStart(2, '0')}`, -(100 + i), { name: `iFood ${i}` })),
      row('2026-12-30', -999999, { name: 'iFood futuro' }), row('2026-12-01', -7777, { name: 'Guardar', category: 'Transferência entre contas' }),
    ]);
    const found = searchTransactions(s, { text: 'IFOOD', limit: 5, sort: 'largest' }, maskDescription);
    expect(found).toMatchObject({ count: 30, expense: 3435 });
    expect(found.rows.map(r => r.cents)).toEqual([-129, -128, -127, -126, -125]);
    expect(searchTransactions(s, { kind: 'own_transfer', limit: 5 }, maskDescription)).toMatchObject({ count: 1, moved: 7777 });
  });

  it('busca: não encontra pelo que foi mascarado', () => {
    const s = snap([row('2026-12-01', -100, { name: 'PIX 123.456.789-09' })]);
    expect(searchTransactions(s, { text: '456.789', limit: 5 }, maskDescription).count).toBe(0);
  });

  it('economia: a cobrança cancelada sai da categoria antes do corte, sem contar duas vezes', () => {
    const s = snap([
      ...['2026-09-02', '2026-10-02', '2026-11-02'].flatMap(date => [row(date, -4000, { name: 'Streaming', category: 'Lazer' }), row(date, -16000, { name: 'Bar', category: 'Lazer' })]),
    ]);
    const cancel = [{ name: 'Streaming', category: 'Lazer', monthly: 4000, yearly: 48000 }];
    expect(simulateSavings(s, { cuts: [{ category: 'Lazer', percent: 50 }], cancel })).toEqual({
      baselineMonths: 3, averageExpense: 20000, cancelled: cancel,
      reduced: [{ category: 'Lazer', percent: 50, average: 20000, base: 16000, monthly: 8000, yearly: 96000 }],
      monthly: 12000, yearly: 144000, expenseAfter: 8000,
    });
    expect(simulateSavings(snap([row('2026-12-20', -1)]), { cuts: [{ category: 'Outros', percent: 10 }] })).toBeNull();
  });
});

describe('leitura do banco', () => {
  const list = value => ({ findMany: vi.fn(async () => value) });
  const fakePrisma = ({ transactions = [], accounts = [], recurring = [] }) => ({
    transaction: list(transactions), account: list(accounts), debt: list([]), budget: list([]), recurringTransaction: list(recurring),
    user: { findUnique: vi.fn(async () => ({ salaryCents: 300000, salarySecondCents: 100000, salaryFrequency: 'biweekly', extraIncomes: [{ name: 'PLR', amountCents: 5, month: '2026-12', yearly: false }] })) },
  });
  const tx = (over = {}) => ({ name: 'Loja', category: 'Outros', date: '2026-12-01', amount: -1000, currency: 'BRL', paymentType: 'debit', accountId: null, ...over });

  it('toda consulta filtra pelo usuário, e nome, e-mail e dados da conta nem são lidos', async () => {
    const prisma = fakePrisma({});
    await loadSnapshot({ prisma, userId: 'u1', today: TODAY, getRates: vi.fn() });
    for (const model of ['transaction', 'account', 'debt', 'budget', 'recurringTransaction']) {
      expect(prisma[model].findMany.mock.calls[0][0].where).toEqual({ userId: 'u1' });
    }
    expect(prisma.user.findUnique.mock.calls[0][0]).toEqual({ where: { id: 'u1' }, select: { salaryCents: true, salarySecondCents: true, salaryFrequency: true, extraIncomes: true } });
    expect(prisma.account.findMany.mock.calls[0][0].select).toEqual({ id: true, type: true, currency: true, pendingBill: true, dueDay: true, closingDay: true });
    expect(Object.keys(prisma.transaction.findMany.mock.calls[0][0].select).sort()).toEqual([
      'accountId', 'amount', 'billMonth', 'category', 'createdAt', 'currency', 'date', 'installmentNumber', 'name', 'paymentType', 'totalInstallments',
    ]);
  });

  it('converte outra moeda pela cotação do dia; sem cotação, deixa de fora e conta', async () => {
    const data = {
      transactions: [tx(), tx({ amount: -1000, currency: 'USD', accountId: 'us' }), tx({ amount: -1000, currency: 'JPY' })],
      accounts: [{ id: 'us', type: 'credit', currency: 'USD', pendingBill: 200, dueDay: 5, closingDay: null }],
      recurring: [{ name: 'App', category: 'Outros', amount: -300, frequency: 'monthly', active: true, accountId: 'us' }],
    };
    const s = await loadSnapshot({ prisma: fakePrisma(data), userId: 'u1', today: TODAY, getRates: async () => ({ rates: { USD: 5.5 } }) });
    expect(s.rows.map(r => [r.cents, r.card])).toEqual([[-1000, false], [-5500, true]]);
    expect(s).toMatchObject({ withoutRate: 1, cards: [{ id: 'us', dueDay: 5, closingDay: null, pendingBill: 1100 }], salary: { monthly: 400000 } });
    expect(s.recurring[0].cents).toBe(-1650);

    const offline = await loadSnapshot({ prisma: fakePrisma(data), userId: 'u1', today: TODAY, getRates: async () => { throw new Error('fora do ar'); } });
    expect(offline.rows).toHaveLength(1);
    expect(offline.withoutRate).toBe(4);
  });

  it('só consulta a cotação se houver outra moeda', async () => {
    const getRates = vi.fn();
    await loadSnapshot({ prisma: fakePrisma({ transactions: [tx()] }), userId: 'u1', today: TODAY, getRates });
    expect(getRates).not.toHaveBeenCalled();
  });

  it('traz a parcela e o mês da fatura, e reconhece o cartão pela conta ou pela forma de pagamento', async () => {
    const s = await loadSnapshot({
      prisma: fakePrisma({
        transactions: [
          tx({ paymentType: 'pix_credit', installmentNumber: 2, totalInstallments: 3, billMonth: '2027-01', createdAt: new Date('2026-12-02T03:00:00Z') }),
          tx({ accountId: 'cartao', billMonth: 'inválido' }), tx(),
        ],
        accounts: [{ id: 'cartao', type: 'credit', currency: 'BRL', pendingBill: null }],
      }),
      userId: 'u1', today: TODAY, getRates: vi.fn(),
    });
    expect(s.rows.map(r => [r.card, r.installmentNumber, r.totalInstallments, r.billMonth, r.recordedOn])).toEqual([
      [true, 2, 3, '2027-01', '2026-12-02'], [true, null, null, null, null], [false, null, null, null, null],
    ]);
  });
});

/* -------------------------------------------------------------------------- */
/*                        AS MESMAS CONTAS DA TELA                            */
/* -------------------------------------------------------------------------- */

/** Um ano e pouco de lançamentos fictícios, sempre os mesmos (gerador com semente). */
function sampleTransactions() {
  let seed = 7;
  const random = max => (seed = (seed * 48271) % 2147483647) % max;
  const categories = ['Alimentação', 'Lazer', 'Compras', 'Moradia', 'Transporte', 'Transferência entre contas', 'Pagamento de fatura', 'Receita'];
  return Array.from({ length: 600 }, (_, i) => {
    const card = random(2) === 0;
    const total = 2 + random(9);
    const number = 1 + random(total);
    const month = random(15);
    const date = `${month < 12 ? 2026 : 2027}-${String((month % 12) + 1).padStart(2, '0')}-${String(1 + random(28)).padStart(2, '0')}`;
    const cents = (random(6) === 0 ? 1 : -1) * (1 + random(50000));
    return {
      id: String(i), accountId: card ? `cartao${random(2)}` : 'conta', paymentType: card ? 'credit' : ['debit', 'pix', 'pix_installment'][random(3)],
      name: `Loja ${'ABCD'[random(4)]}${random(2) === 0 ? ` ${number}/${total}` : ''}`, category: categories[random(categories.length)], date, cents,
    };
  });
}

describe('mesmos números da tela', () => {
  const sample = sampleTransactions();
  const screen = sample.map(({ cents, ...t }) => ({ ...t, amount: cents / 100 }));
  const at = today => buildSnapshot({
    today, rows: sample.map(t => ({ ...row(t.date, t.cents), ...t, card: t.accountId !== 'conta', ownTransfer: OWN_TRANSFER_CATEGORIES.includes(t.category) })),
  });
  const cents = reais => Math.round(reais * 100);

  it('faturas a pagar e compras em aberto (utils/cardBills.ts e utils/installments.ts)', () => {
    const extra = (date, value, over) => ({ id: date + value, accountId: 'cartao0', paymentType: 'credit', name: 'Loja', category: 'Compras', date, cents: value, ...over });
    // O banco informa o mês da fatura só de parte dos lançamentos, e não diz que é parcela em parte das que lança para frente.
    const list = [
      ...sample.map((t, i) => (t.accountId === 'conta' || i % 3 ? t : { ...t, billMonth: `2026-${String(12 - (i % 2)).padStart(2, '0')}` })),
      extra('2026-12-13', -5002, { name: 'MERCADOLIVRE*MERCADOLIVRE 1/4' }), extra('2027-01-13', -5000, { name: 'MERCADOLIVRE*MERC' }), extra('2027-02-13', -5000, { name: 'MERCADOLIVRE*MERC' }),
      extra('2026-12-02', -9000, { name: 'Oficina', installmentNumber: 1, totalInstallments: 6, billMonth: '2027-01' }),
      extra('2026-12-15', -4000, { name: 'PIX no crédito', paymentType: 'pix_credit', installmentNumber: 1, totalInstallments: 2 }),
      extra('2026-12-14', -30000, { accountId: 'conta', paymentType: 'pix', category: 'Pagamento de fatura' }), extra('2026-12-14', 30000, { category: 'Pagamento de fatura' }),
    ];
    const rows = list.map(t => ({ ...row(t.date, t.cents), ...t, card: t.accountId !== 'conta', ownTransfer: OWN_TRANSFER_CATEGORIES.includes(t.category) }));
    const transactions = list.map(({ cents: value, ...t }) => ({ ...t, amount: value / 100 }));
    const none = { dueDay: null, closingDay: null, pendingBill: null };
    let compared = 0;
    for (const cards of [
      [{ id: 'cartao0', dueDay: 19, closingDay: 12, pendingBill: 12345678 }, { ...none, id: 'cartao1', dueDay: 5 }],
      [{ ...none, id: 'cartao0', closingDay: 28 }, { ...none, id: 'cartao1', pendingBill: 99900 }],
      [{ ...none, id: 'cartao0', dueDay: 31, closingDay: 24 }, { ...none, id: 'cartao1', dueDay: 8, pendingBill: 1 }],
      [{ ...none, id: 'cartao0', dueDay: 28 }],
      [],
    ]) {
      const accounts = [{ id: 'conta', type: 'checking' }, ...cards.map(c => ({ ...c, type: 'credit', pendingBill: c.pendingBill && c.pendingBill / 100 }))];
      for (const today of [TODAY, '2026-12-13', '2026-12-31', '2026-06-30', '2027-02-05']) {
        const s = buildSnapshot({ today, rows, cards });
        const ours = unpaidCardBills(s);
        expect(ours.map(b => [b.date, b.cents]).sort()).toEqual(unpaidBillsOnScreen(transactions, accounts, today).map(b => [b.date, cents(b.amount)]).sort());
        expect(ours.every(b => b.installments >= 0 && b.installments <= b.cents)).toBe(true);
        compared += ours.length;

        const open = groupInstallmentPurchases(transactions.filter(t => !OWN_TRANSFER_CATEGORIES.includes(t.category)), today).filter(p => p.nextDate)
          .map(p => [p.name, p.totalInstallments, p.chargedInstallments + 1, p.totalInstallments - p.chargedInstallments, cents(p.remainingAmount)]);
        expect(openPurchases(s).filter(p => p.total).map(p => [p.name, p.total, p.next, p.left, p.remaining]).sort()).toEqual(open.sort());
      }
    }
    expect(compared).toBeGreaterThan(100);
  });

  it('compras parceladas (utils/installments.ts)', () => {
    const summary = list => list.map(p => JSON.stringify(p)).sort();
    const ours = cardPurchases(at(TODAY).rows).map(p => ({ name: p.name, total: p.total, installments: p.installments.map(i => [i.number, i.date, i.cents]) }));
    const theirs = groupInstallmentPurchases(screen.filter(t => !OWN_TRANSFER_CATEGORIES.includes(t.category)), TODAY)
      .map(p => ({ name: p.name, total: p.totalInstallments, installments: p.installments.map(i => [i.number, i.date, cents(i.amount)]) }));
    expect(ours.length).toBeGreaterThan(50);
    expect(summary(ours)).toEqual(summary(theirs));
  });

  it('parcelas de dívida (utils/debts.ts)', () => {
    for (const [totalAmount, paidAmount, monthlyPayment, totalInstallments, paidInstallments, nextDueDate] of [
      [100000, 0, 33333, 3, 0, '2026-10-31'], [100000, 25000, 30000, 12, 1, '2026-12-05'], [100000, 100000, 1000, 10, 2, '2026-12-05'], [5000, 0, 0, 3, 0, '2026-12-05'],
    ]) {
      const debt = { totalAmount, paidAmount, monthlyPayment, totalInstallments, paidInstallments, nextDueDate };
      const inReais = { ...debt, totalAmount: totalAmount / 100, paidAmount: paidAmount / 100, monthlyPayment: monthlyPayment / 100 };
      expect(debtSchedule(debt).map(i => [i.number, i.date, i.cents])).toEqual(remainingDebtSchedule(inReais).map(i => [i.number, i.dueDate, cents(i.amount)]));
    }
  });

  it('orçamento (utils/budget.ts)', () => {
    const budgets = ['Alimentação', 'Lazer', 'Compras'].map(category => ({ id: category, category, monthlyLimit: 5000 }));
    const theirs = computeBudgetProgress(screen, budgets, '2026-12', t => t.paymentType === 'credit');
    const ours = budgetsOverview({ ...at(TODAY), budgets: budgets.map(b => ({ ...b, monthlyLimit: b.monthlyLimit * 100 })) }).budgets;
    for (const b of theirs) expect(ours.find(o => o.category === b.category).spent).toBe(cents(b.spent));
  });

  it('assinaturas (utils/subscriptions.ts)', () => {
    const series = (name, dates, amounts) => dates.map((date, i) => ({ id: name + date, name, category: 'Lazer', date, amount: -amounts[i % amounts.length] }));
    const charged = (list, over = {}) => list.map(t => ({ ...t, accountId: 'cartao', paymentType: 'credit', ...over }));
    const list = [
      ...charged(series('Loja quitada', ['2026-10-05', '2026-11-05', '2026-12-05'], [30]), { createdAt: '2026-10-04T12:00:00.000Z' }),
      ...charged(series('Loja sem número', ['2026-11-05', '2026-12-05', '2027-01-05'], [30])), ...series('Acabou', ['2026-08-10', '2026-09-10', '2026-10-10'], [20]),
      ...charged(series('Loja numerada', ['2026-10-05', '2026-11-05', '2026-12-05'], [30]), { installmentNumber: 2, totalInstallments: 9 }),
      ...series('Mensal', ['2026-09-30', '2026-10-31', '2026-11-30'], [39.9, 39.9, 44.9]), ...series('Semanal', ['2026-12-04', '2026-12-11', '2026-12-18'], [10]),
      ...series('Quinzenal', ['2026-11-20', '2026-12-05', '2026-12-20'], [25]),
      ...series('Anual', ['2023-12-20', '2024-12-20', '2025-12-20'], [120]), ...series('Instável', ['2026-10-01', '2026-11-01', '2026-12-01'], [10, 50]),
      ...series('Irregular', ['2026-10-01', '2026-10-20', '2026-12-01'], [10]), ...series('Só duas', ['2026-11-01', '2026-12-01'], [10]),
    ];
    const ours = recurringCharges(snap(list.map(({ amount, ...t }) => row(t.date, cents(amount), { ...t, card: t.paymentType === 'credit', recordedOn: t.createdAt?.slice(0, 10) })))).items;
    const theirs = detectSubscriptions(list, [], new Set(), TODAY);
    expect(theirs).toHaveLength(4);
    for (const sub of theirs) {
      expect(ours.find(o => o.name === sub.name)).toMatchObject({ cents: cents(-sub.amount), frequency: sub.frequency, monthly: cents(monthlySubscriptionCost(sub)) });
    }
    expect(ours).toHaveLength(4);
  });

  it('entrou, saiu e comparação (utils/realized.ts)', () => {
    const visible = screen.filter(t => !OWN_TRANSFER_CATEGORIES.includes(t.category));
    const toCents = list => Object.fromEntries(list.map(c => [c.name, cents(c.amount)]));
    let compared = 0;
    for (const today of [TODAY, '2026-12-31', '2026-01-03', '2027-03-30']) {
      const s = at(today);
      for (const month of ['2026-01', '2026-02', '2026-06', '2026-11', '2026-12', '2027-03']) {
        const theirs = computeRealized(visible, t => t.paymentType === 'credit', month, today);
        const ours = realizedMonth(s, month);
        expect(ours).toMatchObject({ until: theirs.until, partial: theirs.partial, income: cents(theirs.income), expense: cents(theirs.expense), balance: cents(theirs.balance) });
        expect(Object.fromEntries(ours.expenseByCategory.map(c => [c.name, c.cents]))).toEqual(toCents(theirs.expenseByCategory));
        expect(ours.expenseByKind).toEqual(Object.fromEntries(Object.entries(theirs.expenseByKind).map(([kind, amount]) => [kind, cents(amount)])));

        const comparison = compareMonths(s, month);
        if (theirs.previous === null) {
          expect(['history', 'future']).toContain(comparison.unavailable);
          continue;
        }
        compared += 1;
        expect(comparison.base).toMatchObject({ income: cents(theirs.previous.income), expense: cents(theirs.previous.expense) });
        expect(comparison.baseUntil).toBe(theirs.previous.until);
      }
    }
    expect(compared).toBeGreaterThan(5);
  });
});
