import { useMemo } from 'react';
import { isDebtOverdue, remainingDebtSchedule, todayISO } from '../utils/debts';
import { computeInvestmentHoldings } from '../utils/investments';
import { isOwnTransfer } from '../utils/categories';
import { billMonthOf, cardBills, cardsOf, isCardTransaction, unpaidCardBills, type UnpaidBill } from '../utils/cardBills';
import { billPeriod, closingDayFor, dateInMonth } from '../utils/dates';

export { billPeriod };
import { computeRealized, type RealizedMonth } from '../utils/realized';
import { accountIdsOf, inAccounts } from '../utils/accountGroups';
import { recurringExpenses, recurringIncomes, upcomingRecurringInflows, upcomingRecurringOutflows } from '../utils/recurring';
import type { Outflow } from '../utils/salary';
import type { Account, Debt, Investment, RecurringTransaction, Transaction } from '../types';

// FIN-086 — lógica de cálculo financeiro extraída de dentro de `App.tsx` (onde vivia como
// um `useMemo` inline de ~70 linhas) para este módulo dedicado. Objetivo duplo: (1)
// separar regra de negócio da camada de UI; (2) tornar a lógica testável sem precisar
// renderizar componentes React — ver `computeFinancialStats` abaixo, usado diretamente
// pelos testes de FIN-034 (`useFinancialStats.test.ts`).
//
// Todos os valores de entrada/saída estão em REAIS (não centavos) — a conversão para/de
// centavos acontece só na borda com a API (ver `accountFromApi`/`txFromApi` em App.tsx).

/**
 * `bank`: o banco informou a fatura de cada lançamento. Senão, os dias de compra que ela cobre: pelo
 * fechamento cadastrado, por um fechamento estimado a partir do vencimento ou, sem os dois dias, o mês civil.
 */
export type CardPeriod = { basis: 'bank' } | { basis: 'closing' | 'estimated' | 'calendar'; start: string; end: string };

export interface FinancialStats {
  income: number;
  expense: number;
  importedBalance: number;
  /** O que já entrou e saiu no mês escolhido, até hoje — separado do planejado, que são os campos `month*` abaixo. */
  realized: RealizedMonth;
  /** Faturas do cartão que vencem neste mês (ver `cardBills`). Contam como dívida. */
  monthCardExpense: number;
  /** De onde saem essas faturas; `null` se não há nenhuma ou se cada cartão é de um jeito. */
  cardPeriod: CardPeriod | null;
  realBalance: number;
  investmentBalance: number;
  activeDebts: number;
  /** Faturas a pagar de hoje em diante, com as compras e parcelas das seguintes — para o total devido e a projeção. */
  unpaidBills: UnpaidBill[];
  /** Soma das parcelas mensais das dívidas ainda não quitadas — o que sai do salário todo mês. */
  monthDebtPayments: number;
  /**
   * Recorrências de despesa do mês fora da fatura acima: as já lançadas e as que ainda vão cair (no
   * cartão, só as que vão cair nesta fatura — as lançadas já estão em `monthCardExpense`).
   */
  monthRecurring: number;
  /** Recorrências de despesa do mês ainda não lançadas — o que ainda vai sair delas até o fim do mês. */
  monthRecurringAhead: number;
  /** Recorrências de receita (Devedores) do mês: as já lançadas e as que ainda vão cair. */
  monthRecurringIncome: number;
  /** Dessas receitas, só as que ainda vão cair: na projeção, a que já caiu está no saldo de hoje. */
  monthRecurringIncomeAhead: number;
  /** As mesmas receitas de `monthRecurringIncome`, com o dia de cada uma — para a régua quinzenal. */
  monthInflows: Outflow[];
  /** Tudo o que se deve: dívidas cadastradas + `unpaidBills` + `monthRecurringAhead`. */
  totalOwed: number;
  /** Dívidas do mês com o dia em que vencem: cartão pelo vencimento da fatura, parcela e recorrência pela data. */
  monthOutflows: Outflow[];
  overdueDebts: Debt[];
  filteredTxsCount: number;
}


// Padrão estável para `investments` ausente: um `[]` literal no parâmetro seria um array novo
// a cada render e invalidaria o `useMemo` do hook toda vez.
const NO_INVESTMENTS: Investment[] = [];
const NO_RECURRING: RecurringTransaction[] = [];

/** De onde sai a fatura de um cartão num mês (ver `CardPeriod`). */
function cardPeriodOf(month: string, fromBank: boolean, card: Account | undefined): CardPeriod {
  if (fromBank) return { basis: 'bank' };
  if (!card?.dueDay && !card?.closingDay) return { basis: 'calendar', start: dateInMonth(month, 1), end: dateInMonth(month, 31) };
  const closing = card.dueDay ? closingDayFor(card.dueDay, card.closingDay) : card.closingDay!;
  return { basis: card.closingDay ? 'closing' : 'estimated', ...billPeriod(month, closing, card.dueDay) };
}

export function computeFinancialStats(
  transactions: Transaction[],
  accounts: Account[],
  debts: Debt[],
  dashboardAccountId: string | null,
  investments: Pick<Investment, 'accountId' | 'currentValue'>[] = NO_INVESTMENTS,
  recurring: RecurringTransaction[] = NO_RECURRING,
  /** Mês (YYYY-MM) do Dashboard: os números "do mês" são deste mês. Saldos e totais são sempre os de hoje. */
  month = todayISO().slice(0, 7),
  /** Hoje (YYYY-MM-DD). Existe para os testes. */
  today = todayISO()
): FinancialStats {
  // FIN-103: transferência entre contas próprias e pagamento de fatura não são receita nem despesa.
  // Seleção do filtro: uma conta ou um banco inteiro (conta corrente + cartão) — ver accountGroups.
  const ids = accountIdsOf(dashboardAccountId, accounts);
  const activeTxs = transactions.filter(t => inAccounts(ids, t.accountId)).filter(t => !isOwnTransfer(t));

  const activeAccs = accounts.filter(a => inAccounts(ids, a.id));

  const activeDebts = debts.filter(d => inAccounts(ids, d.accountId));

  // FIN-073: com uma conta selecionada, só as posições da carteira vinculadas a ela.
  const activeInvestments = investments.filter(i => inAccounts(ids, i.accountId));

  const income = activeTxs.filter(t => t.amount > 0).reduce((s, t) => s + t.amount, 0);
  const expense = activeTxs.filter(t => t.amount < 0).reduce((s, t) => s + Math.abs(t.amount), 0);
  const importedBalance = income - expense;

  const mPrefix = month;
  // Compra no cartão é dívida, e conta no mês em que vence a fatura em que ela cai (ver `cardBills`).
  const cards = cardsOf(accounts);
  const isCard = (t: Transaction) => isCardTransaction(t, cards);
  const expenses = activeTxs.filter(t => t.amount < 0);
  // Com as transferências: a parcela de uma fatura parcelada e o pagamento da fatura têm essas categorias.
  const accountTxs = transactions.filter(t => inAccounts(ids, t.accountId));
  const monthBills = cardBills(accountTxs, activeAccs, today).filter(b => b.month === mPrefix);
  const monthCardExpense = monthBills.reduce((s, b) => s + b.amount, 0);
  const unpaidBills = unpaidCardBills(accountTxs, activeAccs, today);
  const cardPeriods = monthBills.map(b => cardPeriodOf(mPrefix, b.fromBank && b.items.length > 0, cards.get(b.cardId)));
  const cardPeriod = cardPeriods.length > 0 && cardPeriods.every(p => JSON.stringify(p) === JSON.stringify(cardPeriods[0]))
    ? cardPeriods[0] : null;

  // "Saldo Real" reflete apenas dinheiro líquido disponível (corrente/poupança/dinheiro).
  // Investimentos são somados separadamente — misturá-los ao saldo líquido pode enganar
  // o usuário sobre quanto ele realmente tem disponível para gastar (ver FIN-018).
  const realBalance = activeAccs.filter(a => a.type !== 'credit' && a.type !== 'investment').reduce((s, a) => s + a.balance, 0);
  // FIN-073: posições da carteira + contas de investimento sem posições. A conta com posições
  // é representada por elas, sem contar em dobro — mesma regra do patrimônio líquido.
  const investmentBalance = computeInvestmentHoldings(activeAccs, activeInvestments).total;
  const totalActiveDebts = activeDebts.reduce((s, d) => s + (d.totalAmount - d.paidAmount), 0);
  // Parcelas das dívidas no mês. No mês corrente, toda dívida em aberto paga a parcela dele (a vencida
  // também); nos outros, as parcelas do cronograma que vencem no mês — o que já foi pago não aparece.
  const openDebts = activeDebts.filter(d => d.paidInstallments < d.totalInstallments);
  const monthDebtInstallments = mPrefix === today.slice(0, 7)
    ? openDebts.map(debt => ({ debt, amount: debt.monthlyPayment, dueDate: debt.nextDueDate }))
    : openDebts.flatMap(debt => remainingDebtSchedule(debt).filter(i => i.dueDate.startsWith(mPrefix))
      .map(i => ({ debt, amount: i.amount, dueDate: i.dueDate })));
  const monthDebtPayments = monthDebtInstallments.reduce((s, i) => s + i.amount, 0);
  // Recorrências de despesa do mês. A lançada é a transação igual (nome, valor, conta) de antes do
  // ponteiro `nextOccurrence`; no cartão ela já está na fatura, então só conta a que ainda vai cair.
  const isCardAccount = (accountId?: string) => !!accountId && cards.has(accountId);
  const activeRecurring = recurringExpenses(recurring).filter(r => inAccounts(ids, r.accountId));
  const launchedRecurring = new Set(activeRecurring.filter(r => !isCardAccount(r.accountId)).flatMap(r =>
    expenses.filter(t => t.date.startsWith(mPrefix) && t.date < r.nextOccurrence && t.name === r.name
      && t.amount === r.amount && (t.accountId ?? null) === (r.accountId ?? null))));
  const upcomingRecurring = upcomingRecurringOutflows(activeRecurring, mPrefix);
  const recurringOutflows = [
    ...[...launchedRecurring].map(t => ({ date: t.date, amount: Math.abs(t.amount), accountId: t.accountId })),
    // Na conta, as do mês; no cartão, as que caem na fatura do mês.
    ...upcomingRecurring.filter(o => (isCardAccount(o.accountId) ? billMonthOf(o, cards.get(o.accountId!)) : o.date.slice(0, 7)) === mPrefix),
  ];
  const monthRecurring = recurringOutflows.reduce((s, o) => s + o.amount, 0);
  // Receitas recorrentes (Devedores) do mês, com a mesma regra de "lançada" das despesas acima — ou o PIX
  // que pagou o devedor (`recurringId`, a baixa automática do servidor).
  const activeIncomes = recurringIncomes(recurring).filter(r => inAccounts(ids, r.accountId));
  const launchedIncomes = new Set(activeIncomes.flatMap(r =>
    activeTxs.filter(t => t.amount > 0 && t.date.startsWith(mPrefix) && (t.recurringId === r.id || (t.date < r.nextOccurrence
      && t.name === r.name && t.amount === r.amount && (t.accountId ?? null) === (r.accountId ?? null))))));
  const incomesAhead = upcomingRecurringInflows(activeIncomes, mPrefix, debts).filter(o => o.date.startsWith(mPrefix));
  const recurringInflows = [
    ...[...launchedIncomes].map(t => ({ date: t.date, amount: t.amount })),
    ...incomesAhead,
  ];
  const monthRecurringIncome = recurringInflows.reduce((s, o) => s + o.amount, 0);
  // No total do que se deve entram só as recorrências do mês que ainda não viraram transação: a lançada
  // já saiu da conta, ou já está na fatura (cartão).
  const monthRecurringAhead = upcomingRecurring.filter(o => o.date.startsWith(mPrefix)).reduce((s, o) => s + o.amount, 0);
  const totalOwed = totalActiveDebts + unpaidBills.reduce((s, b) => s + b.amount, 0) + monthRecurringAhead;

  // As mesmas dívidas de monthCardExpense + monthDebtPayments + monthRecurring, com o dia de cada uma — para dividir a
  // sobra (salário − dívidas) entre os pagamentos do salário quinzenal.
  const dayOf = (iso: string) => Number(iso.slice(8, 10));
  const monthOutflows: Outflow[] = [
    // Sem dia de vencimento no cadastro, cada compra conta no próprio dia.
    ...monthBills.flatMap(b => (b.dueDay ? [{ day: b.dueDay, amount: b.amount }] : b.items.map(i => ({ day: dayOf(i.date), amount: i.amount })))),
    // Pagamento dividido: cada parte no seu dia, para cair na quinzena certa.
    ...monthDebtInstallments.flatMap(({ debt: d, amount, dueDate }) => d.splits?.length
      ? d.splits.map(part => ({ day: part.day, amount: part.amount }))
      : [{ day: dayOf(dueDate), amount }]),
    ...recurringOutflows.map(o => ({
      day: (isCardAccount(o.accountId) && cards.get(o.accountId!)?.dueDay) || dayOf(o.date), amount: o.amount,
    })),
  ];

  const monthInflows: Outflow[] = recurringInflows.map(o => ({ day: dayOf(o.date), amount: o.amount }));

  const overdueDebts = activeDebts.filter(isDebtOverdue);
  const realized = computeRealized(activeTxs, isCard, month, today);

  return {
    income, expense, importedBalance, realized,
    monthCardExpense, cardPeriod, unpaidBills, realBalance, investmentBalance,
    activeDebts: totalActiveDebts, monthDebtPayments, monthRecurring, monthRecurringAhead, monthRecurringIncome,
    monthRecurringIncomeAhead: incomesAhead.reduce((s, o) => s + o.amount, 0), monthInflows, totalOwed, monthOutflows, overdueDebts,
    filteredTxsCount: activeTxs.length,
  };
}

export function useFinancialStats(
  transactions: Transaction[],
  accounts: Account[],
  debts: Debt[],
  dashboardAccountId: string | null,
  investments: Investment[] = NO_INVESTMENTS,
  recurring: RecurringTransaction[] = NO_RECURRING,
  month?: string
): FinancialStats {
  return useMemo(
    () => computeFinancialStats(transactions, accounts, debts, dashboardAccountId, investments, recurring, month),
    [transactions, accounts, debts, dashboardAccountId, investments, recurring, month]
  );
}
