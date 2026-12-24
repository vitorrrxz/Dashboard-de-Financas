import type { Debt, RecurringTransaction, Salary } from '../types';
import { advanceMonth } from './dates';
import { remainingDebtSchedule, todayISO } from './debts';
import { upcomingRecurringInflows, upcomingRecurringOutflows } from './recurring';
import { extrasInMonth, salaryPerMonth, sumExtras } from './salary';

// FIN-058 — projeção de saldo futuro: saldo atual + salário − dívidas do mês, mês a mês. Função
// pura, calculada no frontend a partir dos dados já carregados e testável sem renderizar
// componentes. É a "sobra" do card de salário (salário − dívidas) acumulada mês a mês.
//
// Todos os valores estão em REAIS, como o resto da camada de UI — a conversão de centavos
// acontece na borda da API (ver `debtFromApi` em App.tsx).
export interface ProjectionPoint {
  /** Rótulo curto do mês para o eixo do gráfico (ex.: "out/26"). */
  name: string;
  /** Chave do mês em YYYY-MM — mesma convenção de `useFinancialStats.ts`. */
  month: string;
  /** Saldo projetado ao fim do mês (acumulado desde o saldo atual). */
  balance: number;
  /** Entradas do mês: salário, receitas extras (PLR, 13º...) e recorrências de receita (Devedores). */
  salaryDelta: number;
  /** Dívidas do mês: faturas do cartão, parcelas das dívidas e recorrências de despesa (positivo, é saída). */
  debtDelta: number;
}

export interface ProjectionOptions {
  /** Quantos meses projetar à frente, incluindo o mês corrente. Padrão: 6. */
  months?: number;
  /** Data-base da projeção (ISO YYYY-MM-DD). Padrão: hoje. Existe para os testes. */
  from?: string;
  /** Faturas do cartão a pagar (`unpaidBills` do Dashboard), cada uma no mês em que vence. */
  cardBills?: { date: string; amount: number }[];
  /** Recorrências do mês corrente ainda não lançadas (`monthRecurringAhead` do Dashboard), que saem no primeiro mês. */
  currentRecurring?: number;
  /** Recorrências de receita do mês corrente que ainda não caíram (`monthRecurringIncomeAhead` do Dashboard): entram no primeiro mês. */
  currentRecurringIncome?: number;
  /** Salário do mês corrente que já caiu na conta: já está no saldo atual, então não entra de novo no primeiro mês. */
  receivedSalary?: number;
  /** Recorrências: dos meses seguintes saem (despesa) ou entram (receita) as ocorrências ainda não lançadas, cada uma no mês da sua data. */
  recurring?: RecurringTransaction[];
}

/** Chave YYYY-MM de uma data ISO. */
function monthKey(dateISO: string): string {
  return dateISO.slice(0, 7);
}

/** Rótulo "out/26" a partir da chave YYYY-MM — mesmo formato do gráfico por mês do Dashboard. */
function monthLabel(month: string): string {
  // Dia 15 de propósito: `new Date('YYYY-MM-DD')` é interpretado como UTC, e o meio do mês
  // garante que nenhum fuso horário empurre o rótulo para o mês vizinho.
  return new Date(month + '-15').toLocaleDateString('pt-BR', { month: 'short', year: '2-digit' });
}

/**
 * Projeta o saldo dos próximos meses: a cada mês entra o salário (e as receitas extras, no mês delas) e saem
 * as dívidas — as faturas do cartão e as parcelas ainda não pagas das dívidas cadastradas, no mês em que
 * vencem, e as recorrências de despesa.
 *
 * Parcelas com data já vencida caem no primeiro mês: o dinheiro ainda não saiu da conta. A última
 * parcela de uma dívida é limitada ao saldo devedor (`remainingDebtSchedule`, em `debts.ts`).
 *
 * O saldo inicial é o de hoje, então do mês corrente entra e sai só o que ainda falta acontecer.
 * ponytail: gastos futuros fora de parcelas, dívidas e recorrências (compras novas no cartão, contas do
 * dia a dia) não entram.
 */
export function computeBalanceProjection(
  currentBalance: number,
  salary: Salary,
  debts: Debt[],
  options: ProjectionOptions = {}
): ProjectionPoint[] {
  const months = Math.max(1, options.months ?? 6);
  const from = options.from ?? todayISO();

  // Meses do horizonte, em ordem, começando pelo mês da data-base.
  const monthKeys: string[] = [];
  let cursor = from;
  for (let i = 0; i < months; i++) {
    monthKeys.push(monthKey(cursor));
    cursor = advanceMonth(cursor);
  }
  const firstMonth = monthKeys[0];
  const lastMonth = monthKeys[monthKeys.length - 1];

  const debtByMonth: Record<string, number> = { [firstMonth]: options.currentRecurring ?? 0 };
  const addDebt = (dateISO: string, amount: number) => {
    const key = monthKey(dateISO);
    if (key > lastMonth) return;
    const bucket = key < firstMonth ? firstMonth : key;
    debtByMonth[bucket] = (debtByMonth[bucket] ?? 0) + amount;
  };
  for (const bill of options.cardBills ?? []) addDebt(bill.date, bill.amount);
  for (const debt of debts) {
    for (const installment of remainingDebtSchedule(debt)) addDebt(installment.dueDate, installment.amount);
  }
  // O mês corrente já veio em `currentRecurring`; daqui só os meses seguintes.
  for (const occurrence of upcomingRecurringOutflows(options.recurring ?? [], lastMonth)) {
    if (monthKey(occurrence.date) > firstMonth) addDebt(occurrence.date, occurrence.amount);
  }
  const incomeByMonth: Record<string, number> = { [firstMonth]: options.currentRecurringIncome ?? 0 };
  for (const occurrence of upcomingRecurringInflows(options.recurring ?? [], lastMonth, debts)) {
    const key = monthKey(occurrence.date);
    if (key > firstMonth) incomeByMonth[key] = (incomeByMonth[key] ?? 0) + occurrence.amount;
  }

  let running = currentBalance;
  return monthKeys.map(month => {
    const planned = salaryPerMonth(salary) + sumExtras(extrasInMonth(salary, month));
    const received = month === firstMonth ? options.receivedSalary ?? 0 : 0;
    const salaryDelta = Math.max(0, planned - received) + (incomeByMonth[month] ?? 0);
    const debtDelta = debtByMonth[month] ?? 0;
    running = running + salaryDelta - debtDelta;
    return {
      month,
      name: monthLabel(month),
      // Arredonda para centavos: somar/subtrair floats repetidamente acumula ruído de
      // ponto flutuante (a mesma razão de o banco guardar centavos — ver FIN-015).
      balance: Math.round(running * 100) / 100,
      salaryDelta,
      debtDelta: Math.round(debtDelta * 100) / 100,
    };
  });
}
