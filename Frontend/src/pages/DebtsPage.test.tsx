// @vitest-environment jsdom
// Filtro por conta da aba Dívidas (compartilhado com Transações, ver AccountFilter).
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { DebtsPage } from './DebtsPage';
import type { Account, Debt, Transaction } from '../types';

const account = (id: string, name: string): Account =>
  ({ id, name, bank: name, type: 'credit', balance: 0, color: '#fff' });

const debt = (id: string, name: string, accountId?: string): Debt => ({
  id, name, accountId, category: 'Cartão de Crédito', totalAmount: 100, paidAmount: 0, monthlyPayment: 100,
  totalInstallments: 1, paidInstallments: 0, nextDueDate: '2099-01-10', createdAt: '2026-01-01',
});

const accounts = [account('a', 'Nubank'), account('b', 'Inter')];
const debts = [debt('d1', 'Fatura Nubank', 'a'), debt('d2', 'Fatura Inter', 'b'), debt('d3', 'Empréstimo avulso')];

function renderPage(accountId: string | null, pageAccounts = accounts) {
  const onChangeAccount = vi.fn();
  render(<DebtsPage transactionsBase={[]} debts={debts} accounts={pageAccounts} accountId={accountId}
    onChangeAccount={onChangeAccount} onAdd={vi.fn()} onUpdate={vi.fn()} onDelete={vi.fn()} onPaySplit={vi.fn()}/>);
  return onChangeAccount;
}

const shown = (name: string) => screen.queryAllByText(name).length > 0;

describe('DebtsPage — filtro por conta', () => {
  it('sem filtro, mostra as dívidas de todas as contas e as sem conta', () => {
    renderPage(null);
    expect(shown('Fatura Nubank')).toBe(true);
    expect(shown('Fatura Inter')).toBe(true);
    expect(shown('Empréstimo avulso')).toBe(true);
  });

  it('com uma conta escolhida, esconde as de outra conta e as sem conta', () => {
    renderPage('a');
    expect(shown('Fatura Nubank')).toBe(true);
    expect(shown('Fatura Inter')).toBe(false);
    expect(shown('Empréstimo avulso')).toBe(false);
  });

  it('as opções são só os bancos, e "Todos os bancos" volta o filtro para null', () => {
    const onChangeAccount = renderPage('a');
    expect(within(screen.getByLabelText('Conta')).getAllByRole('option').map(o => o.textContent)).toEqual(['Todos os bancos', 'Nubank', 'Inter']);
    fireEvent.change(screen.getByLabelText('Conta'), { target: { value: '' } });
    expect(onChangeAccount).toHaveBeenCalledWith(null);
  });

  it('com uma conta só, o filtro não aparece', () => {
    renderPage(null, [accounts[0]]);
    expect(screen.queryByLabelText('Conta')).not.toBeInTheDocument();
  });
});

describe('DebtsPage — vencimentos do mês', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-24T12:00:00') }); });
  afterEach(() => { vi.useRealTimers(); });

  // Vence dia 19 e fecha dia 12: a compra do dia 10 é da fatura de dezembro; a do dia 20, da de janeiro.
  const cards: Account[] = [{ ...account('a', 'Nubank'), dueDay: 19, pendingBill: 90 }, { ...account('b', 'Inter'), dueDay: 19 }];
  const charge = (date: string, amount: number, over: Partial<Transaction> = {}): Transaction =>
    ({ id: date + amount, name: 'Loja', category: 'Compras', date, amount, accountId: 'a', paymentType: 'credit', ...over });
  const transactions = [
    charge('2026-12-10', -50, { installmentNumber: 1, totalInstallments: 3 }), charge('2026-12-10', -200), charge('2026-12-20', -30), charge('2026-12-10', -7, { accountId: 'b' }),
  ];
  const page = (accountId: string | null) => {
    render(<DebtsPage transactionsBase={transactions} debts={[]} accounts={cards} accountId={accountId}
      onChangeAccount={vi.fn()} onAdd={vi.fn()} onUpdate={vi.fn()} onDelete={vi.fn()} onPaySplit={vi.fn()}/>);
    return screen.getByRole('tabpanel', { name: 'Vencimentos' });
  };
  const bill = (panel: HTMLElement) => within(panel).getByText('Fatura do cartão').parentElement?.textContent?.replace(/\s/g, ' ');

  it('a fatura é a que vence no mês, à vista e parcelado juntos, e não a pendente do cadastro', () => {
    const panel = page(null);
    expect(bill(panel)).toContain('R$ 257,00');
    expect(within(panel).getByText('19/12')).toBeInTheDocument();
    expect(within(panel).getByText('Lançada na fatura')).toBeInTheDocument();
    expect(within(panel).getByText(/Só as parcelas/)).toBeInTheDocument();
  });

  it('no mês seguinte, a compra feita depois do fechamento e a parcela que ainda vai cair', () => {
    const panel = page('a');
    fireEvent.change(within(panel).getByLabelText('Mês de referência'), { target: { value: '2027-01' } });
    // 30 + 50 = 80, mas o banco informou 90: ele conhece compras que a sincronização pode não ter trazido.
    expect(bill(panel)).toContain('R$ 90,00');
    expect(within(panel).getByText('19/01')).toBeInTheDocument();
    expect(within(panel).getByText('A lançar')).toBeInTheDocument();
  });

  it('com uma conta escolhida, só a fatura dela', () => {
    expect(bill(page('b'))).toContain('R$ 7,00');
  });
});
