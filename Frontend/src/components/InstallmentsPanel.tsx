import { useMemo, useState } from 'react';
import { CreditCard, Landmark } from 'lucide-react';
import type { Account, Debt, Transaction } from '../types';
import { todayISO } from '../utils/debts';
import { formatDateBR, formatMonthLabel } from '../utils/dates';
import { formatBRL } from '../utils/money';
import { billDateOf, cardBills, cardsOf } from '../utils/cardBills';
import {
  dueItemsInMonth, dueMonths, groupInstallmentPurchases, summarizeDueItems,
  type CardInstallment, type DueItem, type InstallmentPurchase,
} from '../utils/installments';
import { MonthNavigator, MonthTotal } from './MonthNavigator';
import { ColumnFilter } from './ColumnFilter';
import { countBy } from '../utils/transactions';

interface InstallmentsPanelProps {
  transactions: Transaction[];
  debts: Debt[];
  /** Só as contas do filtro: a fatura pendente de cada cartão daqui entra na do mês. */
  accounts: Account[];
  /** Qual aba da página está aberta: vencimentos do mês ou compras parceladas no cartão. */
  view: 'due' | 'purchases';
}



/**
 * Parte superior da aba Dívidas (FIN-094): mês de referência com o valor total a pagar no
 * mês, a lista de vencimentos desse mês e as compras parceladas no cartão, reagrupadas a
 * partir das parcelas que chegam como transações (ver `utils/installments.ts`).
 *
 * A fatura é a mesma do Dashboard (ver `cardBills`), e cada parcela aparece no mês em que ela vence.
 *
 * As compras parceladas são somente leitura: a fonte da verdade é o extrato do cartão, e
 * editá-las aqui divergiria do que a próxima sincronização traria.
 */
export function InstallmentsPanel({ transactions, debts, accounts, view }: InstallmentsPanelProps) {
  const today = todayISO();
  const currentMonth = today.slice(0, 7);
  const [month, setMonthState] = useState(currentMonth);
  // Filtros da lista de vencimentos (null = todas). Trocar de mês recomeça sem filtro.
  const [stage, setStage] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const setMonth = (next: string) => { setMonthState(next); setStage(null); setStatus(null); };

  const purchases = useMemo(() => groupInstallmentPurchases(transactions, today), [transactions, today]);
  const bills = useMemo(() => cardBills(transactions, accounts, today), [transactions, accounts, today]);
  const dueDateOf = useMemo(() => {
    const cards = cardsOf(accounts);
    return (purchase: InstallmentPurchase, installment: CardInstallment) => billDateOf(installment, cards.get(purchase.accountId ?? ''));
  }, [accounts]);
  const months = useMemo(
    () => [...new Set([...dueMonths(purchases, debts, currentMonth, dueDateOf), ...bills.map(b => b.month)])].sort().reverse(),
    [purchases, debts, currentMonth, dueDateOf, bills]
  );
  const items = useMemo(() => dueItemsInMonth(purchases, debts, month, dueDateOf), [purchases, debts, month, dueDateOf]);
  const totals = useMemo(() => summarizeDueItems(items), [items]);
  const stageCounts = countBy(items, installmentStage);
  const statusCounts = countBy(items, item => dueStatus(item, today).label);
  const shown = items.filter(item =>
    (!stage || installmentStage(item) === stage) && (!status || dueStatus(item, today).label === status));
  const card = bills.filter(b => b.month === month).reduce((sum, b) => sum + b.amount, 0);

  const activeCount = purchases.filter(p => p.nextDate !== null).length;
  const accountName = (id?: string) => accounts.find(a => a.id === id)?.name;

  if (view === 'purchases') {
    return (
      <section>
        <div className="flex items-baseline justify-between gap-3 mb-4 flex-wrap">
          <h3 className="text-base font-medium text-white">Compras parceladas no cartão</h3>
          {purchases.length > 0 && (
            <p className="text-xs text-textMuted">
              {activeCount} em andamento · {purchases.length - activeCount} concluída(s)
            </p>
          )}
        </div>
        {purchases.length === 0 ? (
          <div className="text-sm text-textMuted py-3 px-3 rounded-md border border-dashed border-[var(--control)]">
            Nenhuma compra parcelada encontrada nas transações do cartão.
          </div>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {purchases.map(p => <PurchaseCard key={p.key} purchase={p} accountName={accountName(p.accountId)}/>)}
          </div>
        )}
      </section>
    );
  }

  return (
    <div className="space-y-6">
      {/* Mês de referência + valor total a pagar no mês */}
      <div className="panel rounded-2xl p-4 flex flex-wrap items-end justify-between gap-4">
        <MonthNavigator id="debt-month" value={month} months={months} onChange={setMonth}/>
        <div className="flex flex-wrap items-end gap-6">
          <MonthTotal label="Fatura do cartão" value={card} color="var(--color-debt)"/>
          <MonthTotal label="Dívidas" value={totals.debt} color="var(--color-debt)"/>
          <MonthTotal label="Valor total" value={Math.round((card + totals.debt) * 100) / 100} color="var(--color-debt)"/>
        </div>
      </div>

      {/* Vencimentos do mês */}
      <section className="panel rounded-2xl p-6">
        <div className="flex items-baseline justify-between gap-3 flex-wrap mb-4">
          <div>
            <h3 className="text-base font-medium text-white">Vencimentos de {formatMonthLabel(month)}</h3>
            {card > totals.card && <p className="text-xs text-textMuted mt-1">Só as parcelas numeradas pelo banco. A fatura do cartão tem também as outras compras.</p>}
          </div>
          {shown.length !== items.length && (
            <p className="text-xs text-textMuted">{shown.length} de {items.length} parcelas</p>
          )}
        </div>
        {items.length === 0 ? (
          <p className="text-sm text-textMuted py-3 px-3 rounded-md border border-dashed border-[var(--control)]">Nenhuma parcela neste mês.</p>
        ) : (
          <div className="relative overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-[var(--line)] text-xs text-textMuted">
                  <th className="pb-2 font-normal">Data</th>
                  <th className="pb-2 font-normal">Descrição</th>
                  <th className="pb-2 font-normal">
                    <ColumnFilter label="Parcela" value={stage} onChange={setStage}
                      options={STAGES.flatMap(label => {
                        const count = stageCounts.find(c => c.value === label)?.count;
                        return count ? [{ value: label, label, count }] : [];
                      })} />
                  </th>
                  <th className="pb-2 font-normal">
                    <ColumnFilter label="Situação" value={status} onChange={setStatus}
                      options={statusCounts.map(c => ({ value: c.value, label: c.value, count: c.count }))} />
                  </th>
                  <th className="pb-2 font-normal text-right">Valor</th>
                </tr>
              </thead>
              <tbody className="text-sm divide-y divide-white/5">
                {shown.length === 0 && (
                  <tr><td colSpan={5} className="py-6 text-textMuted">Nenhuma parcela com esses filtros.</td></tr>
                )}
                {shown.map(item => <DueRow key={item.key} item={item} today={today}/>)}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

/** Em que ponto do parcelamento está a parcela — os botões do filtro "Parcela", nesta ordem. */
const STAGES = ['Primeira parcela', 'Em andamento', 'Última parcela'];
function installmentStage(item: DueItem): string {
  if (item.number === item.totalInstallments) return 'Última parcela';
  return item.number === 1 ? 'Primeira parcela' : 'Em andamento';
}

/**
 * Situação de uma parcela na lista do mês. Parcela de cartão "lançada" é a que já está numa
 * fatura (lançamento até hoje); se essa fatura foi paga, só o extrato da conta corrente diz. Parcela
 * de dívida com data passada e ainda no cronograma está, por definição, vencida.
 */
function dueStatus(item: DueItem, today: string): { label: string; className: string } {
  if (item.source === 'card') {
    return item.chargedOn <= today
      ? { label: 'Lançada na fatura', className: 'text-textMuted' }
      : { label: 'A lançar', className: 'text-white' };
  }
  return item.date < today
    ? { label: 'Vencida', className: 'text-red-400' }
    : { label: 'A vencer', className: 'text-white' };
}

/** Linha da lista de vencimentos do mês. */
function DueRow({ item, today }: { item: DueItem; today: string }) {
  const status = dueStatus(item, today);
  const Icon = item.source === 'card' ? CreditCard : Landmark;
  return (
    <tr className="hover:bg-white/[0.02] transition-colors">
      <td className="py-3 text-textMuted whitespace-nowrap">{formatDateBR(item.date, { day: '2-digit', month: '2-digit' })}</td>
      <td className="py-3 text-white">
        <span className="inline-flex items-center gap-2">
          <Icon size={13} aria-hidden="true" className="text-textMuted shrink-0"/>
          {item.name}
        </span>
      </td>
      <td className="py-3 text-textMuted whitespace-nowrap">
        {item.number}/{item.totalInstallments}
        {item.estimated && (
          <span className="ml-2 text-xs opacity-70"
            title="Parcela deduzida: não veio nos dados sincronizados">estimada</span>
        )}
      </td>
      <td className="py-3"><span className={`text-xs font-medium ${status.className}`}>{status.label}</span></td>
      <td className="py-3 text-right font-medium text-debt whitespace-nowrap">{formatBRL(item.amount)}</td>
    </tr>
  );
}

/** Célula de valor do card de compra parcelada. */
function InfoCell({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <p className="text-xs text-textMuted mb-0.5">{label}</p>
      <p className="text-sm font-bold text-debt">{value}</p>
    </div>
  );
}

/** Card de uma compra parcelada: progresso das parcelas lançadas e valores restantes. */
function PurchaseCard({ purchase: p, accountName }: { purchase: InstallmentPurchase; accountName?: string }) {
  const done = p.nextDate === null;
  const pct = p.totalInstallments > 0 ? (p.chargedInstallments / p.totalInstallments) * 100 : 0;
  const estimatedCount = p.installments.filter(i => i.estimated).length;
  const lastDate = p.installments[p.installments.length - 1].date;
  const barColor = done ? 'var(--color-teal-500)' : 'var(--color-debt)';

  return (
    <div className="panel rounded-xl p-5">
      <div className="flex items-start justify-between gap-3 mb-3">
        <div className="min-w-0">
          <h4 className="text-sm font-medium text-white truncate" title={p.name}>{p.name}</h4>
          <p className="text-xs text-textMuted mt-0.5">{[p.isPix && 'PIX no crédito', accountName, p.category].filter(Boolean).join(' · ')}</p>
        </div>
        {done && <span className="text-xs px-2 py-0.5 rounded-full shrink-0" style={{ backgroundColor: 'var(--fg-6)' }}>Concluída</span>}
      </div>

      <div className="mb-3">
        <div className="flex justify-between text-xs text-textMuted mb-1.5">
          <span>{p.chargedInstallments}/{p.totalInstallments} parcelas lançadas</span>
          <span>{pct.toFixed(0)}%</span>
        </div>
        <div className="h-1.5 rounded-full overflow-hidden" style={{ backgroundColor: 'var(--fg-8)' }}
          role="progressbar" aria-valuemin={0} aria-valuemax={p.totalInstallments} aria-valuenow={p.chargedInstallments}
          aria-label={`${p.chargedInstallments} de ${p.totalInstallments} parcelas lançadas`}>
          <div className="h-full rounded-full transition-all duration-500" style={{ width: `${pct}%`, backgroundColor: barColor }}/>
        </div>
      </div>

      <div className="grid grid-cols-3 gap-3">
        <InfoCell label="Parcela" value={formatBRL(p.installmentAmount)}/>
        <InfoCell label="Restante" value={formatBRL(p.remainingAmount)}/>
        <InfoCell label={done ? 'Última' : 'Próxima'}
          value={formatDateBR(p.nextDate ?? lastDate, { day: '2-digit', month: '2-digit', year: '2-digit' })}/>
      </div>

      <p className="text-xs text-textMuted mt-3">
        Total da compra: {formatBRL(p.totalAmount)}
        {estimatedCount > 0 && ` · ${estimatedCount} parcela(s) estimada(s)`}
      </p>
    </div>
  );
}
