import { describe, it, expect } from 'vitest';
import { computeRealized, foldCategories } from './realized';
import { isOwnTransfer } from './categories';
import { isInstallmentTransaction } from './installments';
import { computeMonthlyComparison } from './reports';
import { summarizeTransactions } from './transactions';
import type { Transaction } from '../types';

const tx = (date: string, amount: number, over: Partial<Transaction> & Record<string, unknown> = {}): Transaction =>
  ({ id: Math.random().toString(), name: 'Tx', category: 'Outros', date, amount, paymentType: 'debit', ...over }) as Transaction;
const isCard = (t: Transaction) => t.accountId === 'card';
const card = { accountId: 'card', paymentType: 'credit' as const };
const run = (txs: Transaction[], month = '2026-12', today = '2026-12-24') => computeRealized(txs, isCard, month, today);

describe('computeRealized — o que entrou e saiu', () => {
  it('soma até hoje; lançamento com data futura (parcela a vencer) fica de fora', () => {
    const r = run([tx('2026-12-05', 5000, { category: 'Salário' }), tx('2026-12-24', -200), tx('2026-12-28', -999, card), tx('2026-11-30', -70)]);
    expect(r).toMatchObject({ income: 5000, expense: 200, balance: 4800, until: '2026-12-24', partial: true, hasData: true, salaryReceived: 5000 });
  });

  it('reconhece o salário recebido pela categoria ou pelo nome', () => {
    const r = run([tx('2026-12-05', 3000, { category: 'Salário' }), tx('2026-12-20', 2000, { name: 'CREDITO SALARIO', category: 'Receita' }), tx('2026-12-21', 100, { name: 'PIX', category: 'Receita' })]);
    expect(r).toMatchObject({ income: 5100, salaryReceived: 5000 });
  });

  it('estorno no cartão diminui o gasto, na categoria dele, e não vira entrada', () => {
    const r = run([tx('2026-12-01', -300, { ...card, category: 'Compras' }), tx('2026-12-10', 100, { ...card, category: 'Compras' }), tx('2026-12-11', 50, { ...card, category: 'Lazer' })]);
    expect(r).toMatchObject({ income: 0, expense: 150, balance: -150 });
    expect(r.expenseByCategory).toEqual([{ name: 'Compras', amount: 200 }, { name: 'Lazer', amount: -50 }]);
    expect(r.expenseByKind.credit).toBe(150);
  });

  it('separa as formas de pagamento, com e sem os campos de parcela do banco', () => {
    const r = run([
      tx('2026-12-01', -1, { paymentType: 'pix' }), tx('2026-12-01', -2),
      tx('2026-12-01', -4, { ...card, paymentType: 'pix_credit' as never }), tx('2026-12-01', -8, card),
      tx('2026-12-01', -16, { ...card, name: 'Loja 2/3' }), tx('2026-12-01', -32, { ...card, installmentNumber: 1, totalInstallments: 5 }),
      tx('2026-12-01', -64, { ...card, installmentNumber: 1, totalInstallments: 1 }),
    ]);
    expect(r.expenseByKind).toEqual({ pix: 1, debit: 2, pixCredit: 4, credit: 72, installment: 48 });
    expect(Object.values(r.expenseByKind).reduce((s, v) => s + v, 0)).toBe(r.expense);
  });

  it('a soma de todas as categorias é o total que saiu, sem corte', () => {
    const r = run(Array.from({ length: 10 }, (_, i) => tx('2026-12-02', -10.1, { category: `C${i}` })));
    expect(r.expenseByCategory).toHaveLength(10);
    expect(r.expense).toBe(101);
  });
});

describe('computeRealized — comparação com o mês anterior', () => {
  const november = [tx('2026-11-01', 4000), tx('2026-11-20', -500), tx('2026-11-28', -900)];

  it('mês em andamento: só os mesmos dias do anterior', () => {
    const r = run([...november, tx('2026-12-02', -300)]);
    expect(r.previous).toMatchObject({ from: '2026-11-01', until: '2026-11-24', income: 4000, expense: 500, balance: 3500 });
  });

  it('mês passado: mês inteiro contra mês inteiro, mesmo com tamanhos diferentes', () => {
    const r = run([tx('2026-10-01', -10), tx('2026-10-31', -90), tx('2026-11-30', -40)], '2026-11');
    expect(r).toMatchObject({ until: '2026-11-30', partial: false, expense: 40 });
    expect(r.previous).toMatchObject({ until: '2026-10-31', expense: 100 });
  });

  it('dia que não existe no mês anterior para no último dia dele; no último dia do mês, compara tudo', () => {
    const february = [tx('2026-02-01', -5), tx('2026-02-28', -5)];
    expect(run([...february, tx('2026-03-01', -1)], '2026-03', '2026-03-30').previous).toMatchObject({ until: '2026-02-28', expense: 10 });
    expect(run([tx('2026-01-01', -5), tx('2026-01-31', -5)], '2026-02', '2026-02-28').previous).toMatchObject({ until: '2026-01-31', expense: 10 });
  });

  it('vira o ano', () => {
    expect(run([tx('2025-12-03', -7)], '2026-01', '2026-01-10').previous).toMatchObject({ until: '2025-12-10', expense: 7 });
  });

  it('histórico que começa no meio do mês anterior não serve de comparação', () => {
    const r = run([tx('2026-11-20', -500), tx('2026-12-02', -300)]);
    expect(r.previous).toBeNull();
    expect(r.historyStartsAt).toBe('2026-11-20');
  });

  it('sem histórico anterior, não compara nem avisa', () => {
    expect(run([tx('2026-12-02', -300)])).toMatchObject({ previous: null, historyStartsAt: null });
  });
});

describe('computeRealized — séries do gráfico', () => {
  it('por dia traz todos os dias; por mês, do primeiro lançamento ao mês escolhido, com zero nos meses vazios', () => {
    const r = run([tx('2026-10-03', 100), tx('2026-12-24', -30), tx('2026-12-24', 80), tx('2026-12-25', -999)]);
    expect(r.flowByDay).toHaveLength(31);
    expect(r.flowByDay[23]).toEqual({ name: '24/12', income: 80, expense: 30 });
    expect(r.flowByDay[24]).toEqual({ name: '25/12', income: 0, expense: 0 });
    expect(r.flowByMonth).toEqual([
      { name: 'out/26', income: 100, expense: 0 }, { name: 'nov/26', income: 0, expense: 0 }, { name: 'dez/26', income: 80, expense: 30 },
    ]);
  });
});

describe('o mesmo mês em todas as telas', () => {
  const txs = [
    tx('2026-12-05', 5200, { category: 'Salário' }), tx('2026-12-06', -1450.55), tx('2026-12-10', -260.1, card), tx('2026-12-20', 80.4, card),
    tx('2026-12-11', -147.9, { ...card, installmentNumber: 5, totalInstallments: 10 }), tx('2026-12-12', -300, { ...card, paymentType: 'pix_credit' }),
    // Fatura parcelada: as compras dela já foram contadas, então a parcela não é gasto novo.
    tx('2026-12-13', -200, { ...card, category: 'Pagamento de fatura', installmentNumber: 1, totalInstallments: 2 }),
    tx('2026-12-20', -1000, { category: 'Pagamento de fatura' }), tx('2026-12-20', 1000, { ...card, category: 'Pagamento de fatura' }),
    tx('2026-12-28', -60, card), tx('2026-11-02', -10),
  ];
  const cents = (value: number) => Math.round(value * 100);
  const dashboard = run(txs.filter(t => !isOwnTransfer(t)));

  it('Relatórios repete o "entrou" e o "saiu" do Dashboard', () => {
    const december = computeMonthlyComparison(txs, 12, '2026-12-24', isCard).at(-1);
    expect(december).toMatchObject({ period: '2026-12', income: dashboard.income, expense: dashboard.expense, balance: dashboard.balance });
  });

  it('Transações também, somando as parcelas, que ficam na aba Dívidas', () => {
    const december = txs.filter(t => t.date.startsWith('2026-12'));
    const totals = summarizeTransactions(december.filter(t => !isInstallmentTransaction(t)), isCard, '2026-12-24');
    const installments = summarizeTransactions(december.filter(isInstallmentTransaction), isCard, '2026-12-24');
    expect(cents(totals.income)).toBe(cents(dashboard.income));
    expect(installments.expense).toBe(147.9);
    expect(cents(totals.expense) + 14790).toBe(cents(dashboard.expense));
    expect(totals.future).toEqual({ count: 1, amount: -60 });
  });
});

describe('foldCategories', () => {
  const list = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `C${i}`, amount: 100 - i }));
  it('soma o que passa do limite, sem perder valor', () => {
    const { top, rest } = foldCategories(list(9), 6);
    expect(top).toHaveLength(6);
    expect(rest).toEqual({ count: 3, amount: 94 + 93 + 92 });
  });
  it('não cria "Demais" para uma categoria só', () => {
    expect(foldCategories(list(7), 6)).toMatchObject({ rest: null, top: { length: 7 } });
  });
  it('categoria negativa (estorno) vai para o resto', () => {
    expect(foldCategories([{ name: 'A', amount: 10 }, { name: 'B', amount: -4 }], 6)).toEqual({ top: [{ name: 'A', amount: 10 }], rest: { count: 1, amount: -4 } });
  });
});
