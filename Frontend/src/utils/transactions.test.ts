// FIN-093 — filtro mensal e totais da aba Transações.
import { describe, it, expect } from 'vitest';
import {
  ALL_MONTHS, availableMonths, filterByKind, filterByMonthAndSearch, summarizeTransactions, countBy, filterByCategoryAndType,
} from './transactions';
import type { Transaction } from '../types';
import { EXPENSE_CATEGORIES } from './categories';

function tx(overrides: Partial<Transaction>): Transaction {
  return { id: Math.random().toString(), name: 'Tx', category: 'Outros', date: '2026-09-01', amount: 0, ...overrides };
}
const NO_FUTURE = { count: 0, amount: 0 };
const isCard = (t: Transaction) => t.paymentType === 'credit';
const refund = (amount: number) => tx({ amount, paymentType: 'credit' });

describe('availableMonths', () => {
  it('lista os meses presentes do mais recente para o mais antigo, sem repetir', () => {
    const meses = availableMonths([
      tx({ date: '2026-07-15' }), tx({ date: '2026-09-02' }),
      tx({ date: '2026-07-28' }), tx({ date: '2026-08-01' }),
    ]);
    expect(meses).toEqual(['2026-09', '2026-08', '2026-07']);
  });

  it('ordena corretamente na virada de ano', () => {
    const meses = availableMonths([
      tx({ date: '2026-02-10' }), tx({ date: '2025-12-31' }), tx({ date: '2026-01-05' }),
    ]);
    expect(meses).toEqual(['2026-02', '2026-01', '2025-12']);
  });

  it('inclui o mês corrente mesmo sem nenhuma transação nele', () => {
    expect(availableMonths([tx({ date: '2026-07-15' })], '2026-09')).toEqual(['2026-09', '2026-07']);
  });

  it('não duplica o mês corrente quando ele já tem transações', () => {
    expect(availableMonths([tx({ date: '2026-09-15' })], '2026-09')).toEqual(['2026-09']);
  });

  it('devolve só o mês corrente quando não há transações', () => {
    expect(availableMonths([], '2026-09')).toEqual(['2026-09']);
  });
});

describe('filterByMonthAndSearch', () => {
  const dados = [
    tx({ date: '2026-09-05', name: 'Salário', category: 'Receita', amount: 5000 }),
    tx({ date: '2026-09-10', name: 'Mercado', category: 'Alimentação', amount: -300 }),
    tx({ date: '2026-10-01', name: 'Mercado', category: 'Alimentação', amount: -150 }),
  ];

  it('restringe ao mês de referência', () => {
    expect(filterByMonthAndSearch(dados, '2026-09', '')).toHaveLength(2);
  });

  it('devolve todos os meses com o valor sentinela', () => {
    expect(filterByMonthAndSearch(dados, ALL_MONTHS, '')).toHaveLength(3);
  });

  it('combina mês e busca — a busca sozinha traria as duas do "Mercado"', () => {
    const r = filterByMonthAndSearch(dados, '2026-09', 'mercado');
    expect(r).toHaveLength(1);
    expect(r[0].date).toBe('2026-09-10');
  });

  it('busca também na categoria, sem diferenciar maiúsculas', () => {
    expect(filterByMonthAndSearch(dados, ALL_MONTHS, 'ALIMENT')).toHaveLength(2);
  });

  it('ignora espaços em volta da busca', () => {
    expect(filterByMonthAndSearch(dados, ALL_MONTHS, '  salário  ')).toHaveLength(1);
  });

  it('não recorta o mês seguinte por prefixo parecido', () => {
    // '2026-1' não pode capturar '2026-10'; o filtro compara o mês inteiro.
    expect(filterByMonthAndSearch(dados, '2026-10', '')).toHaveLength(1);
  });
});

describe('filterByKind', () => {
  const dados = [
    tx({ amount: 5000 }), tx({ amount: -300 }), tx({ amount: 0 }),
  ];

  it('isola receitas', () => {
    expect(filterByKind(dados, 'income').map(t => t.amount)).toEqual([5000]);
  });

  it('isola despesas', () => {
    expect(filterByKind(dados, 'expense').map(t => t.amount)).toEqual([-300]);
  });

  it('devolve tudo em "all", inclusive o valor zero', () => {
    expect(filterByKind(dados, 'all')).toHaveLength(3);
  });

  it('o estorno no cartão fica junto das despesas, que ele diminui', () => {
    expect(filterByKind([...dados, refund(80)], 'income', isCard).map(t => t.amount)).toEqual([5000]);
    expect(filterByKind([...dados, refund(80)], 'expense', isCard).map(t => t.amount)).toEqual([-300, 80]);
  });
});

describe('summarizeTransactions', () => {
  it('soma receitas, despesas e saldo do recorte', () => {
    const r = summarizeTransactions([
      tx({ amount: 5000 }), tx({ amount: 1200 }), tx({ amount: -300 }), tx({ amount: -700 }),
    ]);
    expect(r).toEqual({ income: 6200, expense: 1000, balance: 5200, count: 4, future: NO_FUTURE });
  });

  it('reporta a despesa em módulo, não negativa', () => {
    expect(summarizeTransactions([tx({ amount: -450.75 })]).expense).toBe(450.75);
  });

  it('devolve saldo negativo quando as despesas superam as receitas', () => {
    expect(summarizeTransactions([tx({ amount: 100 }), tx({ amount: -400 })]).balance).toBe(-300);
  });

  it('conta a transação de valor zero sem somá-la a nenhum dos lados', () => {
    expect(summarizeTransactions([tx({ amount: 0 })])).toEqual({ income: 0, expense: 0, balance: 0, count: 1, future: NO_FUTURE });
  });

  it('devolve zeros para um recorte vazio', () => {
    expect(summarizeTransactions([])).toEqual({ income: 0, expense: 0, balance: 0, count: 0, future: NO_FUTURE });
  });

  it('o estorno no cartão diminui a despesa, em vez de virar receita', () => {
    expect(summarizeTransactions([tx({ amount: 5000 }), tx({ amount: -300, paymentType: 'credit' }), refund(80)], isCard))
      .toMatchObject({ income: 5000, expense: 220, balance: 4780 });
  });

  it('o que tem data futura fica fora da soma, à parte', () => {
    const dados = [tx({ amount: -300, date: '2026-09-10' }), tx({ amount: -60, date: '2026-09-11' }), tx({ amount: -40, date: '2026-09-28' }), tx({ amount: -9, date: '2026-09-28', category: 'Pagamento de fatura' })];
    expect(summarizeTransactions(dados, isCard, '2026-09-10')).toEqual({ income: 0, expense: 300, balance: -300, count: 4, future: { count: 2, amount: -100 } });
  });
});

describe('transferências entre contas e pagamento de fatura (FIN-103)', () => {
  const dados = [
    tx({ amount: 5000, category: 'Receita' }), tx({ amount: -300, category: 'Alimentação' }),
    tx({ amount: -800, category: 'Pagamento de fatura' }), tx({ amount: 1200, category: 'Transfer - Internal' }),
  ];

  it('ficam fora dos totais, mas contam no recorte', () => {
    expect(summarizeTransactions(dados)).toEqual({ income: 5000, expense: 300, balance: 4700, count: 4, future: NO_FUTURE });
  });

  it('aparecem em "Todas", não em Receitas nem em Despesas', () => {
    expect(filterByKind(dados, 'income').map(t => t.amount)).toEqual([5000]);
    expect(filterByKind(dados, 'expense').map(t => t.amount)).toEqual([-300]);
    expect(filterByKind(dados, 'all')).toHaveLength(4);
  });

  it('ficam fora do seletor de categoria do orçamento', () => {
    expect(EXPENSE_CATEGORIES).toContain('Alimentação');
    expect(EXPENSE_CATEGORIES).not.toContain('Transferência entre contas');
    expect(EXPENSE_CATEGORIES).not.toContain('Pagamento de fatura');
  });
});

describe('filterByCategoryAndType / countBy', () => {
  const rows = [
    tx({ id: '1', category: 'Supermercado', paymentType: 'credit' }),
    tx({ id: '2', category: 'Supermercado', paymentType: undefined }),
    tx({ id: '3', category: 'Lazer', paymentType: 'pix' }),
  ];

  it('filtra por categoria, por forma de pagamento (sem forma = débito) e pelos dois', () => {
    expect(filterByCategoryAndType(rows, null, null)).toHaveLength(3);
    expect(filterByCategoryAndType(rows, 'Supermercado', null).map(t => t.id)).toEqual(['1', '2']);
    expect(filterByCategoryAndType(rows, null, 'debit').map(t => t.id)).toEqual(['2']);
    expect(filterByCategoryAndType(rows, 'Lazer', 'credit')).toEqual([]);
  });

  it('conta por valor, do mais frequente ao menos', () => {
    expect(countBy(rows, t => t.category)).toEqual([{ value: 'Supermercado', count: 2 }, { value: 'Lazer', count: 1 }]);
  });
});
