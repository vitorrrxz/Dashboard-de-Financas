// FIN-093 — filtro por mês de referência e totais da aba Transações.
//
// A lógica vive aqui (e não dentro de `App.tsx`) pelo mesmo motivo de
// `useFinancialStats`: é regra de negócio pura, testável sem renderizar React.
// Todos os valores estão em REAIS — a conversão de centavos acontece na borda da API.

import type { Transaction } from '../types';
import { monthsDescending } from './dates';
import { todayISO } from './debts';
import { isOwnTransfer } from './categories';

/** Filtro de tipo aplicado pelos botões "Todas / Receitas / Despesas". */
export type TransactionKind = 'all' | 'income' | 'expense';

/** Valor sentinela do seletor de mês que desliga o recorte mensal. */
export const ALL_MONTHS = 'all';

export interface TransactionTotals {
  /** Soma do que entrou em conta, até hoje. */
  income: number;
  /** Soma do que saiu, até hoje, já sem os estornos do cartão. */
  expense: number;
  /** `income - expense` — o "valor total" do mês de referência. */
  balance: number;
  /** Quantidade de transações do recorte. */
  count: number;
  /** Lançamentos com data depois de hoje: aparecem na lista, mas ainda não aconteceram e ficam fora das somas. */
  future: { count: number; amount: number };
}

/** Diz se a transação é de cartão (ver `cardPredicate`): o estorno nele diminui a despesa, em vez de ser receita. */
type IsCard = (t: Transaction) => boolean;
const NO_CARDS: IsCard = () => false;

/**
 * Meses (`YYYY-MM`) que aparecem nas transações, do mais recente para o mais antigo.
 *
 * `alwaysInclude` garante que o mês corrente continue selecionável mesmo quando ainda não
 * há nenhum lançamento nele — sem isso, o seletor abriria num mês que não existe na lista
 * e o usuário não teria como voltar para ele.
 */
export function availableMonths(transactions: Transaction[], alwaysInclude?: string): string[] {
  return monthsDescending(transactions.map(t => t.date), alwaysInclude);
}

/**
 * Aplica o recorte de mês de referência e a busca textual — o conjunto sobre o qual os
 * totais são calculados. O filtro de tipo (receita/despesa) fica de fora de propósito:
 * o resumo precisa continuar mostrando os dois lados mesmo quando a lista isola um deles.
 */
export function filterByMonthAndSearch(
  transactions: Transaction[],
  month: string,
  search: string
): Transaction[] {
  const query = search.trim().toLowerCase();
  return transactions.filter(t => {
    if (month !== ALL_MONTHS && !t.date.startsWith(month)) return false;
    if (!query) return true;
    return t.name.toLowerCase().includes(query) || t.category.toLowerCase().includes(query);
  });
}

/** Aplica o filtro "Todas / Receitas / Despesas" a um conjunto já recortado por mês/busca. */
export function filterByKind(transactions: Transaction[], kind: TransactionKind, isCard = NO_CARDS): Transaction[] {
  if (kind === 'all') return transactions;
  // FIN-103: transferência entre contas próprias aparece só em "Todas".
  return transactions.filter(t => t.amount !== 0 && !isOwnTransfer(t) && (t.amount > 0 && !isCard(t)) === (kind === 'income'));
}

/**
 * Soma receitas, despesas e saldo de um conjunto de transações, com as regras do "entrou" e "saiu" do Dashboard
 * (`computeRealized`): só o que já aconteceu, e o estorno no cartão diminui a despesa.
 *
 * Transações de valor zero não entram em nenhum dos dois lados (não são entrada nem
 * saída), mas continuam contadas em `count` — que descreve o recorte, não o dinheiro. O mesmo
 * vale para transferência entre contas próprias e pagamento de fatura (FIN-103).
 */
export function summarizeTransactions(transactions: Transaction[], isCard = NO_CARDS, today = todayISO()): TransactionTotals {
  let income = 0;
  let expense = 0;
  const future = { count: 0, amount: 0 };
  for (const t of transactions) {
    if (isOwnTransfer(t)) continue;
    if (t.date > today) {
      future.count += 1;
      future.amount += t.amount;
    } else if (t.amount > 0 && !isCard(t)) income += t.amount;
    else expense -= t.amount;
  }
  return { income, expense, balance: income - expense, count: transactions.length, future };
}

/** Filtro por categoria e por forma de pagamento (`null` = todas). Sem forma de pagamento conta como débito, como na tabela. */
export function filterByCategoryAndType(
  transactions: Transaction[],
  category: string | null,
  paymentType: string | null
): Transaction[] {
  return transactions.filter(t =>
    (!category || t.category === category) && (!paymentType || (t.paymentType ?? 'debit') === paymentType)
  );
}

/** Quantas vezes cada valor aparece, do mais frequente ao menos (empate: ordem alfabética). */
export function countBy<T>(items: T[], key: (item: T) => string): { value: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(key(item), (counts.get(key(item)) ?? 0) + 1);
  return [...counts].map(([value, count]) => ({ value, count }))
    .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value, 'pt-BR'));
}
