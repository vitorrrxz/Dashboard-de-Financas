// @vitest-environment jsdom
// Avisos da aba Transações: o que o mês tem e as somas não contam.
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { TransactionsPage } from './TransactionsPage';

function renderPage(hidden: { count: number; amount: number }, future: { count: number; amount: number }) {
  const fn = vi.fn();
  render(<TransactionsPage filtered={[]} txMonth="2026-12" onChangeTxMonth={fn} txMonths={['2026-12']}
    monthTotals={{ income: 0, expense: 0, balance: 0, count: 0, future }} hiddenInstallments={hidden} onGoToDebts={fn}
    txFilter="all" onChangeTxFilter={fn} categoryCounts={[]} txCategory={null} onChangeTxCategory={fn}
    paymentTypeCounts={[]} txPaymentType={null} onChangeTxPaymentType={fn} categories={[]} accounts={[]} recurring={[]}
    accountId={null} onChangeAccount={fn} onUpdateTransaction={fn} onDeleteTransaction={fn} onCreateRule={fn}
    txHasMore={false} txLoadingMore={false} onLoadMore={fn} onExportCSV={fn} onExportPDF={fn} exportingPDF={false} onShowImport={fn}/>);
  return document.body.textContent?.replace(/\s+/g, ' ');
}

describe('TransactionsPage — o que fica fora das somas', () => {
  it('diz quantos parcelados estão em Dívidas e quantos ainda têm data futura, com os valores', () => {
    const text = renderPage({ count: 2, amount: 295.8 }, { count: 1, amount: -60 });
    expect(text).toContain('2 lançamentos parcelados deste mês (R$ 295,80) estão em Dívidas e parcelamentos.');
    expect(text).toContain('1 lançamento com data futura aparece na lista, mas não entra na soma (R$ 60,00).');
  });

  it('sem nada de fora, não avisa', () => {
    renderPage({ count: 0, amount: 0 }, { count: 0, amount: 0 });
    expect(screen.queryByText(/parcelado|data futura/)).not.toBeInTheDocument();
  });
});
