// @vitest-environment jsdom
// O Dashboard separa o que já aconteceu do que está previsto; aqui, o que chega à tela (os cálculos
// estão em utils/realized.test.ts e hooks/useFinancialStats.test.ts).
import { afterEach, describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { DashboardPage } from './DashboardPage';
import { computeFinancialStats } from '../hooks/useFinancialStats';
import type { BudgetProgress } from '../utils/budget';
import { setValuesHidden } from '../utils/privacy';
import type { Account, Salary, Transaction } from '../types';

const TODAY = '2026-12-24';
const accounts: Account[] = [
  { id: 'chk', name: 'Conta', bank: 'Banco', type: 'checking', balance: 1000, color: '#fff' },
  { id: 'card', name: 'Cartão', bank: 'Banco', type: 'credit', balance: 0, closingDay: 28, dueDay: 5, color: '#fff' },
];
let n = 0;
const tx = (date: string, amount: number, category: string, accountId = 'chk'): Transaction =>
  ({ id: `t${n++}`, name: category, category, date, amount, accountId, paymentType: accountId === 'card' ? 'credit' : 'debit' });
const november = [tx('2026-11-01', 5000, 'Salário'), tx('2026-11-10', -400, 'Supermercado', 'card'), tx('2026-11-26', -999, 'Viagens')];
const december = [tx('2026-12-05', 5000, 'Salário'), tx('2026-12-06', -1000, 'Aluguel'), tx('2026-12-10', -250, 'Supermercado', 'card')];
const salary: Salary = { amount: 5000, secondAmount: 5000, frequency: 'monthly', payDay: 15, extras: [] };

/** "R$ 1.234,56" sai com espaço que não quebra; os testes comparam com espaço comum. */
const text = (el: HTMLElement) => (el.textContent ?? '').replace(/\u00a0/g, ' ');
const region = (name: RegExp) => screen.getByRole('region', { name });

function renderPage(month = '2026-12', transactions = [...november, ...december], overBudget: BudgetProgress[] = []) {
  const onNavigate = vi.fn();
  const onFilterTransactions = vi.fn();
  render(<DashboardPage accounts={accounts} dashboardAccountId={null} onChangeDashboardAccount={vi.fn()}
    stats={computeFinancialStats(transactions, accounts, [], null, [], [], month, TODAY)}
    overBudget={overBudget} budgetProgress={[]} month={month} months={['2027-01', '2026-12', '2026-11']} onChangeMonth={vi.fn()}
    usedCurrencies={[]} rates={null} ratesFailed={false} conversionIssue={false} missingCurrencies={[]}
    hasInvestments={false} investmentHoldings={{ total: 0 } as never} isEmpty={false} hasAccounts
    chartPeriod="daily" onChangeChartPeriod={vi.fn()} projection={[]} onNavigate={onNavigate}
    onFilterTransactions={onFilterTransactions} onShowImport={vi.fn()} salary={salary} onSaveSalary={vi.fn()} />);
  return { onNavigate, onFilterTransactions };
}

afterEach(() => { setValuesHidden(false); vi.useRealTimers(); });

describe('DashboardPage — realizado e previsto', () => {
  it('mostra o que entrou, saiu e sobrou, contra os mesmos dias do mês anterior', () => {
    renderPage();
    const realized = region(/O que já aconteceu em dezembro, até o dia 24/);
    expect(text(realized)).toContain('Comparado com 1 a 24 de novembro');
    expect(text(within(realized).getByRole('button', { name: /Entrou/ }))).toContain('R$ 5.000,00Igual ao período comparado');
    // 1.250 contra 400: a viagem do dia 26/11 fica fora da comparação.
    expect(text(within(realized).getByRole('button', { name: /Saiu/ }))).toContain('R$ 1.250,00R$ 850,00 a mais (+213%)');
    expect(text(realized)).toContain('SobrouR$ 3.750,00R$ 850,00 pior (−18%)');
  });

  it('o previsto é outro painel: o salário recebido não é somado ao informado, e a fatura diz de que dias é', () => {
    renderPage();
    const plan = text(region(/Previsto para dezembro/));
    expect(plan).toContain('Entradas previstas R$ 5.000,00 − compromissos R$ 400,00');
    expect(plan).toContain('Livre depois dos compromissosR$ 4.600,00');
    expect(plan).toContain('Do salário, R$ 5.000,00 já caiu na conta');
    expect(plan).toContain('Fatura: compras de 29/10 a 28/11.');
  });

  it('num mês que ainda não começou, só há previsão', () => {
    renderPage('2027-01');
    expect(screen.queryByText(/aconteceu em/)).not.toBeInTheDocument();
    expect(screen.queryByText('Para onde foi o dinheiro')).not.toBeInTheDocument();
    expect(region(/Previsto para janeiro/)).toBeInTheDocument();
  });

  it('o aviso de orçamento estourado diz de que mês é, mesmo com outro mês na tela', () => {
    vi.useFakeTimers({ now: new Date(`${TODAY}T12:00:00`) });
    renderPage('2027-01', undefined, [{ category: 'Supermercado' } as BudgetProgress]);
    expect(screen.getByRole('button', { name: '1 orçamento estourado em dezembro: Supermercado' })).toBeInTheDocument();
  });

  it('sem histórico que cubra o mês anterior, avisa em vez de comparar', () => {
    renderPage('2026-12', [tx('2026-11-20', -50, 'Lazer'), ...december]);
    const realized = text(region(/O que já aconteceu/));
    expect(realized).toContain('Sem comparação: os lançamentos de novembro só começam no dia 20/11');
    expect(realized).not.toMatch(/a mais|a menos|melhor|pior/);
  });

  it('gastando mais do que entrou, diz que faltou', () => {
    renderPage('2026-12', [tx('2026-12-02', -300, 'Lazer')]);
    expect(text(region(/O que já aconteceu/))).toContain('FaltouR$ 300,00');
  });

  it('as categorias pequenas se somam numa linha, e o total continua sendo o de tudo; a lista abre inteira', () => {
    renderPage('2026-12', Array.from({ length: 9 }, (_, i) => tx('2026-12-02', -(100 - i), `Categoria ${i}`)));
    const panel = region(/Para onde foi o dinheiro/);
    expect(text(panel)).toContain('SaiuR$ 864,00');
    expect(within(panel).getByRole('button', { name: 'Outras 3 categorias' })).toBeInTheDocument();
    expect(within(panel).queryByRole('button', { name: 'Categoria 8' })).not.toBeInTheDocument();
    fireEvent.click(within(panel).getByRole('button', { name: 'Ver todas as 9 categorias' }));
    expect(within(panel).getByRole('button', { name: 'Categoria 8' })).toBeInTheDocument();
  });

  it('esconder valores esconde todos, inclusive o texto do topo', () => {
    setValuesHidden(true);
    renderPage();
    expect(text(document.body)).not.toMatch(/R\$ -?\d/);
  });

  it('Entrou e Saiu abrem as transações já filtradas', () => {
    const { onNavigate, onFilterTransactions } = renderPage();
    fireEvent.click(screen.getByRole('button', { name: /^Saiu/ }));
    expect(onFilterTransactions).toHaveBeenCalledWith('expense');
    expect(onNavigate).toHaveBeenCalledWith('transactions');
  });
});
