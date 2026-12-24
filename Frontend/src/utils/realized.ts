// O realizado do mês: o que de fato entrou e saiu, pelas transações com data até hoje. Nada de previsto
// entra aqui (salário informado, fatura a vencer, parcelas e recorrências futuras) — isso é o planejado,
// em `useFinancialStats`. As duas contas nunca se somam. Valores em reais.
import type { Transaction } from '../types';
import { dateInMonth, daysInMonth, shiftMonth } from './dates';
import { parseInstallment } from './installments';

/** Saídas por forma de pagamento. Compra no cartão conta na data da compra, não na do pagamento da fatura. */
export interface SpendingByKind { pix: number; debit: number; pixCredit: number; credit: number; installment: number }

export interface CategoryAmount { name: string; amount: number }

export interface FlowPoint { name: string; income: number; expense: number }

/** O que entrou e saiu num intervalo de dias. */
export interface PeriodTotals {
  /** Entradas em conta. Estorno no cartão não é entrada: ele diminui as saídas. */
  income: number;
  /** Saídas da conta e compras no cartão, já descontados os estornos do cartão. */
  expense: number;
  /** `income − expense`. */
  balance: number;
}

export interface RealizedMonth extends PeriodTotals {
  /** Último dia contado: hoje no mês corrente, o fim do mês nos passados; `null` num mês que ainda não começou. */
  until: string | null;
  /** O mês é o corrente e ainda não acabou: a comparação usa só os mesmos dias do mês anterior. */
  partial: boolean;
  /** Se há lançamento no período. */
  hasData: boolean;
  incomeByCategory: CategoryAmount[];
  /** Todas as categorias com gasto, da maior para a menor. A soma é sempre `expense`; estorno sem compra no mês fica negativo. */
  expenseByCategory: CategoryAmount[];
  expenseByKind: SpendingByKind;
  /** Salário que já caiu na conta (categoria "Salário" ou "salário" no nome) — para não somar com o informado. */
  salaryReceived: number;
  /** Mesmo intervalo do mês anterior; `null` se não há histórico que o cubra. */
  previous: (PeriodTotals & { from: string; until: string; expenseByCategory: Record<string, number> }) | null;
  /** Data do 1º lançamento, quando ele cai no meio do mês anterior: comparar com um mês pela metade enganaria. */
  historyStartsAt: string | null;
  /** Entradas e saídas de cada dia do mês, com zero nos dias sem lançamento. */
  flowByDay: FlowPoint[];
  /** Entradas e saídas dos últimos 7 meses, até o escolhido. */
  flowByMonth: FlowPoint[];
}

/** Primeiro lançamento até este dia do mês: o histórico cobre o mês inteiro. */
const HISTORY_GRACE_DAYS = 5;
const FLOW_MONTHS = 7;

// Somar floats acumula ruído de ponto flutuante: arredonda ao centavo na saída (ver FIN-015).
const round = (value: number) => Math.round(value * 100) / 100 || 0;

/** "dez/26": curto, para os meses caberem lado a lado no eixo. Dia 15, para nenhum fuso cair no mês vizinho. */
const shortMonth = (month: string) =>
  `${new Date(`${month}-15`).toLocaleDateString('pt-BR', { month: 'short' }).replace('.', '')}/${month.slice(2, 4)}`;

/** A sincronização do banco categoriza como "Salário"; a importação de extrato, só como "Receita" — aí vale o nome. */
const isSalary = (t: Transaction) => t.category === 'Salário' || /\bsal[aá]rio/i.test(t.name);

/** O estorno de uma compra parcelada conta como parcelado, para descontar da linha certa; por isso não é `installmentOf`. */
function spendingKind(t: Transaction, card: boolean): keyof SpendingByKind {
  if (t.paymentType === 'pix_credit') return 'pixCredit';
  if (t.paymentType === 'pix_installment') return 'installment';
  if (card) return (t.totalInstallments ?? 0) > 1 || parseInstallment(t.name) ? 'installment' : 'credit';
  return t.paymentType === 'pix' ? 'pix' : 'debit';
}

/**
 * `transactions` já sem as transferências entre contas próprias e o pagamento de fatura, e já
 * filtradas pela conta escolhida. `isCard` diz se a transação é de cartão de crédito.
 */
export function computeRealized(
  transactions: Transaction[],
  isCard: (t: Transaction) => boolean,
  month: string,
  today: string,
): RealizedMonth {
  const past = transactions.filter(t => t.date <= today);
  const isIncome = (t: Transaction) => t.amount > 0 && !isCard(t);

  const totals = (txs: Transaction[]): PeriodTotals => {
    let income = 0;
    let expense = 0;
    for (const t of txs) {
      if (isIncome(t)) income += t.amount;
      else expense -= t.amount;
    }
    return { income: round(income), expense: round(expense), balance: round(income - expense) };
  };
  const byCategory = (txs: Transaction[], sign: 1 | -1): CategoryAmount[] => {
    const map = new Map<string, number>();
    for (const t of txs) map.set(t.category, (map.get(t.category) ?? 0) + sign * t.amount);
    return [...map].map(([name, amount]) => ({ name, amount: round(amount) }))
      .filter(c => c.amount !== 0)
      .sort((a, b) => b.amount - a.amount || a.name.localeCompare(b.name, 'pt-BR'));
  };

  const currentMonth = today.slice(0, 7);
  const lastDay = daysInMonth(Number(month.slice(0, 4)), Number(month.slice(5, 7)));
  const monthEnd = dateInMonth(month, lastDay);
  const until = month > currentMonth ? null : month === currentMonth ? today : monthEnd;
  const partial = month === currentMonth && today < monthEnd;

  const txs = past.filter(t => t.date.startsWith(month));
  const incomes = txs.filter(isIncome);
  const expenses = txs.filter(t => !isIncome(t));
  const expenseByKind: SpendingByKind = { pix: 0, debit: 0, pixCredit: 0, credit: 0, installment: 0 };
  for (const t of expenses) expenseByKind[spendingKind(t, isCard(t))] -= t.amount;
  for (const kind of Object.keys(expenseByKind) as (keyof SpendingByKind)[]) expenseByKind[kind] = round(expenseByKind[kind]);

  const firstDate = past.reduce<string | null>((min, t) => (min === null || t.date < min ? t.date : min), null);
  const previousMonth = shiftMonth(month, -1);
  const covered = until !== null && firstDate !== null && firstDate <= dateInMonth(previousMonth, HISTORY_GRACE_DAYS);
  let previous: RealizedMonth['previous'] = null;
  if (covered) {
    // Mês inteiro contra mês inteiro; mês em andamento contra os mesmos dias do anterior.
    const previousUntil = dateInMonth(previousMonth, partial ? Number(today.slice(8, 10)) : 31);
    const previousTxs = past.filter(t => t.date.startsWith(previousMonth) && t.date <= previousUntil);
    previous = {
      ...totals(previousTxs), from: dateInMonth(previousMonth, 1), until: previousUntil,
      expenseByCategory: Object.fromEntries(byCategory(previousTxs.filter(t => !isIncome(t)), -1).map(c => [c.name, c.amount])),
    };
  }

  const flow = (name: string, list: Transaction[]): FlowPoint => {
    const { income, expense } = totals(list);
    return { name, income, expense };
  };
  const groupBy = (list: Transaction[], length: number) => {
    const map = new Map<string, Transaction[]>();
    for (const t of list) map.set(t.date.slice(0, length), [...(map.get(t.date.slice(0, length)) ?? []), t]);
    return map;
  };
  const dayGroups = groupBy(txs, 10);
  const monthGroups = groupBy(past, 7);
  const months = Array.from({ length: FLOW_MONTHS }, (_, i) => shiftMonth(month, i - FLOW_MONTHS + 1))
    .filter(m => firstDate !== null && m >= firstDate.slice(0, 7) && m <= currentMonth);

  return {
    ...totals(txs), until, partial, hasData: txs.length > 0,
    incomeByCategory: byCategory(incomes, 1),
    expenseByCategory: byCategory(expenses, -1),
    expenseByKind,
    salaryReceived: round(incomes.filter(isSalary).reduce((s, t) => s + t.amount, 0)),
    previous,
    historyStartsAt: !covered && firstDate?.slice(0, 7) === previousMonth ? firstDate : null,
    flowByDay: Array.from({ length: lastDay }, (_, i) => {
      const iso = dateInMonth(month, i + 1);
      return flow(`${iso.slice(8, 10)}/${iso.slice(5, 7)}`, dayGroups.get(iso) ?? []);
    }),
    flowByMonth: months.map(m => flow(shortMonth(m), monthGroups.get(m) ?? [])),
  };
}

/** As `limit` maiores categorias e o resto somado numa linha só, para o total continuar sendo o de tudo. */
export function foldCategories(categories: CategoryAmount[], limit: number): { top: CategoryAmount[]; rest: { count: number; amount: number } | null } {
  // Uma linha "Demais" com uma categoria só não economiza nada.
  if (categories.length <= limit + 1 && categories.every(c => c.amount > 0)) return { top: categories, rest: null };
  const top = categories.filter(c => c.amount > 0).slice(0, limit);
  const others = categories.slice(top.length);
  if (others.length === 0) return { top, rest: null };
  return { top, rest: { count: others.length, amount: round(others.reduce((s, c) => s + c.amount, 0)) } };
}
