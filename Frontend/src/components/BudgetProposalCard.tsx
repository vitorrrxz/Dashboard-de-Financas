import { useRef } from 'react';
import { Check, Loader2 } from 'lucide-react';
import type { BudgetProposal } from '../hooks/useAssistantChat';
import { useHideValues } from '../hooks/useHideValues';
import { categoryDot } from '../utils/categories';
import { formatBRL, toReais } from '../utils/money';

interface BudgetProposalCardProps {
  proposal: BudgetProposal;
  /** O limite que vale hoje para a categoria, em reais; `null` se ela não tem orçamento. */
  currentLimit: number | null;
  onConfirm: () => void;
  onDismiss: () => void;
}

/** Orçamento sugerido pelo assistente. Só passa a valer se a pessoa confirmar aqui. */
export function BudgetProposalCard({ proposal, currentLimit, onConfirm, onDismiss }: BudgetProposalCardProps) {
  const [hidden] = useHideValues();
  const cardRef = useRef<HTMLElement>(null);
  const { category, state } = proposal;
  const limit = formatBRL(toReais(proposal.limitCents));
  const pending = state === 'open' || state === 'saving' || state === 'failed';

  // Os botões somem depois da escolha: o foco vai para o cartão, e não para o começo da página.
  const choose = (action: () => void) => {
    cardRef.current?.focus();
    action();
  };

  return (
    <section ref={cardRef} tabIndex={-1} aria-label={`Orçamento sugerido: ${category}`} className="panel rounded-xl p-4 max-w-md focus:outline-none">
      <p className="text-xs text-textMuted">Orçamento sugerido</p>
      <p className="mt-1 text-sm font-medium text-white flex items-center gap-2 min-w-0">
        <span className="inline-block w-2 h-2 rounded-full shrink-0" style={categoryDot(category)} aria-hidden="true"/>
        <span className="truncate">{category}</span>
      </p>
      <p className="mt-2 text-base font-medium text-white">
        {pending && currentLimit !== null ? `De ${formatBRL(currentLimit)} para ${limit} por mês` : `${limit} por mês`}
      </p>
      {proposal.averageCents !== null && (
        <p className="mt-0.5 text-xs text-textMuted">Seu gasto médio nesta categoria é de {formatBRL(toReais(proposal.averageCents))} por mês.</p>
      )}

      {pending && (
        <div className="mt-4 flex flex-wrap items-center gap-2">
          <button type="button" onClick={() => choose(onConfirm)} disabled={hidden || state === 'saving'}
            className="h-9 px-4 rounded-md bg-primary text-on-accent text-sm font-medium flex items-center gap-2 hover:opacity-90 transition-opacity disabled:opacity-50">
            {state === 'saving' && <Loader2 size={14} className="animate-spin motion-reduce:animate-none" aria-hidden="true"/>}
            {state === 'saving' ? 'Salvando…' : 'Confirmar'}
          </button>
          <button type="button" onClick={() => choose(onDismiss)} disabled={state === 'saving'}
            className="h-9 px-4 rounded-md text-sm text-white bg-white/[0.06] hover:bg-white/10 transition-colors disabled:opacity-50">
            Descartar
          </button>
        </div>
      )}
      <div role="status" className="text-xs">
        {pending && hidden && <p className="mt-2 text-textMuted">Mostre os valores (o olho, no topo) para conferir o limite antes de confirmar.</p>}
        {state === 'failed' && <p className="mt-2 text-red-400">O orçamento não foi salvo. Tente de novo.</p>}
        {state === 'saved' && <p className="mt-3 text-teal-400 flex items-center gap-1.5"><Check size={14} aria-hidden="true"/>Orçamento salvo.</p>}
        {state === 'dismissed' && <p className="mt-3 text-textMuted">Sugestão descartada. Nada foi alterado.</p>}
      </div>
    </section>
  );
}
