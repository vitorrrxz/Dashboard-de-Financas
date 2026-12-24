import { memo, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { ArrowUp, Loader2, Square } from 'lucide-react';
import {
  askQuestion, retryQuestion, setProposalState, stopAnswer, useAssistantChat, type BudgetProposal, type Exchange,
} from '../hooks/useAssistantChat';
import { useHideValues } from '../hooks/useHideValues';
import { useMediaQuery } from '../hooks/useMediaQuery';
import { MAX_QUESTION_CHARS } from '../services/assistant';
import type { Budget } from '../types';
import { hideMoney } from '../utils/assistantText';
import { toReais } from '../utils/money';
import { AssistantText } from './AssistantText';
import { BudgetProposalCard } from './BudgetProposalCard';

const SUGGESTIONS = [
  'Onde estou gastando mais este mês?',
  'O que cresceu em relação ao mês passado?',
  'Quais assinaturas eu pago e quanto custam por ano?',
  'Quanto dos próximos meses já está comprometido com parcelas?',
  'Onde posso cortar e quanto eu economizaria?',
  'Sugira um orçamento para a categoria em que mais gasto.',
];

/** A esta distância do fim da página, em pixels, a tela acompanha a resposta que está chegando. */
const FOLLOW_DISTANCE = 160;

export interface BudgetActions {
  budgets: Budget[];
  /** Os mesmos da aba Orçamento: gravam pela rota de sempre e falham com exceção. */
  onAddBudget: (budget: Omit<Budget, 'id' | 'createdAt'>) => Promise<void>;
  onUpdateBudget: (id: string, budget: Omit<Budget, 'id' | 'createdAt'>) => Promise<void>;
}

const ExchangeView = memo(function ExchangeView({ exchange, isLast, budgets, onAddBudget, onUpdateBudget }: BudgetActions & { exchange: Exchange; isLast: boolean }) {
  const [hidden] = useHideValues();
  const { id, status, error } = exchange;

  const confirmProposal = async ({ category, limitCents }: BudgetProposal) => {
    const current = budgets.find(b => b.category === category);
    const budget = { category, monthlyLimit: toReais(limitCents) };
    setProposalState(id, category, 'saving');
    try {
      await (current ? onUpdateBudget(current.id, budget) : onAddBudget(budget));
      setProposalState(id, category, 'saved');
    } catch {
      setProposalState(id, category, 'failed');
    }
  };

  return (
    <article className="space-y-4">
      <div className="flex justify-end">
        <p className="max-w-[85%] rounded-xl px-3.5 py-2 bg-white/[0.06] text-sm text-white whitespace-pre-wrap break-words">
          <span className="sr-only">Você perguntou: </span>{hidden ? hideMoney(exchange.question) : exchange.question}
        </p>
      </div>
      {exchange.answer.trim() !== '' && <AssistantText text={exchange.answer} />}
      {exchange.proposals.map(proposal => (
        <BudgetProposalCard key={proposal.category} proposal={proposal}
          currentLimit={budgets.find(b => b.category === proposal.category)?.monthlyLimit ?? null}
          onConfirm={() => confirmProposal(proposal)}
          onDismiss={() => setProposalState(id, proposal.category, 'dismissed')} />
      ))}
      {status === 'answering' && (
        <p className="flex items-center gap-2 text-sm text-textMuted">
          <Loader2 size={14} className="animate-spin motion-reduce:animate-none shrink-0" aria-hidden="true"/>{activityLabel(exchange)}
        </p>
      )}
      {status === 'stopped' && <p className="text-xs text-textMuted">Resposta interrompida.</p>}
      {status === 'truncated' && <p className="text-xs text-textMuted">A resposta ficou longa e foi cortada. Peça a continuação ou faça uma pergunta mais específica.</p>}
      {error && (
        <div role="alert" className="panel rounded-xl p-4 text-sm text-white">
          <p>{error.message}</p>
          {/* A mesma pergunta recusada seria recusada de novo. */}
          {isLast && error.code !== 'refusal' && (
            <button type="button" onClick={() => retryQuestion(id)}
              className="mt-3 h-9 px-4 rounded-md text-sm text-white bg-white/[0.06] hover:bg-white/10 transition-colors">
              Tentar de novo
            </button>
          )}
        </div>
      )}
    </article>
  );
});

function activityLabel({ activity, answer }: Exchange): string {
  if (activity) return `${activity}…`;
  return answer ? 'Escrevendo…' : 'Pensando…';
}

/** O que o leitor de tela ouve sobre o andamento; a resposta em si é lida quando termina (`aria-busy`). */
function progressLabel(exchange: Exchange | undefined): string {
  if (!exchange || exchange.status === 'failed') return '';
  if (exchange.status === 'answering') return exchange.answer ? 'Escrevendo a resposta…' : activityLabel(exchange);
  return exchange.status === 'stopped' ? 'Resposta interrompida.' : 'Resposta pronta.';
}

/** A conversa: sugestões, perguntas, respostas e o campo de escrever. Só aparece depois do aceite. */
export function AssistantChat({ hasTransactions, ...budgetActions }: BudgetActions & { hasTransactions: boolean }) {
  const exchanges = useAssistantChat();
  const [draft, setDraft] = useState('');
  const touch = useMediaQuery('(pointer: coarse)');
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const last = exchanges.at(-1);
  const answering = last?.status === 'answering';

  // Acompanha a resposta enquanto a pessoa está no fim da página; se ela subir para reler, não puxa de volta.
  useEffect(() => {
    const onScroll = () => {
      following.current = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - FOLLOW_DISTANCE;
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);
  useLayoutEffect(() => {
    if (exchanges.length > 0 && following.current) endRef.current?.scrollIntoView({ block: 'end' });
  }, [exchanges]);

  const send = (question: string) => {
    if (!question.trim() || answering) return;
    following.current = true;
    void askQuestion(question);
    // Numa tela de toque, o foco abriria o teclado por cima da resposta.
    if (!touch) inputRef.current?.focus();
  };
  const sendDraft = () => {
    if (!draft.trim() || answering) return;
    send(draft);
    setDraft('');
  };
  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    sendDraft();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // Na tela de toque, Enter quebra a linha; `isComposing`: Enter que só confirma um acento ou ideograma.
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || touch) return;
    event.preventDefault();
    sendDraft();
  };

  return (
    <>
      <div className="flex-1 pb-6 max-w-3xl w-full">
        {exchanges.length === 0 && (
          <div>
            {!hasTransactions && (
              <p className="mb-4 text-sm text-textMuted">Você ainda não tem lançamentos. Conecte um banco ou importe um extrato para o assistente ter o que analisar.</p>
            )}
            <h2 id="assistant-suggestions" className="text-sm text-textMuted mb-3">Comece por uma destas perguntas ou escreva a sua:</h2>
            <ul aria-labelledby="assistant-suggestions" className="grid gap-2 sm:grid-cols-2">
              {SUGGESTIONS.map(suggestion => (
                <li key={suggestion}>
                  <button type="button" onClick={() => send(suggestion)}
                    className="panel w-full h-full min-h-11 rounded-xl px-4 py-3 text-left text-sm text-white hover:bg-white/[0.04] transition-colors">
                    {suggestion}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
        <div role="log" aria-label="Conversa com o assistente" aria-live="polite" aria-busy={answering} className="space-y-8">
          {exchanges.map(exchange => <ExchangeView key={exchange.id} exchange={exchange} isLast={exchange === last} {...budgetActions} />)}
        </div>
        <p role="status" className="sr-only">{progressLabel(last)}</p>
      </div>

      <form onSubmit={onSubmit} className="sticky bottom-0 max-w-3xl w-full bg-background pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
        <div className="flex items-end gap-2">
          <label htmlFor="assistant-question" className="sr-only">Sua pergunta</label>
          <textarea id="assistant-question" ref={inputRef} rows={2} maxLength={MAX_QUESTION_CHARS} value={draft}
            onChange={event => setDraft(event.target.value)} onKeyDown={onKeyDown} aria-describedby="assistant-hint"
            placeholder="Pergunte sobre seus gastos"
            className="input-field field-sizing-content min-h-11 max-h-40 !py-[11px] resize-none !text-base md:!text-sm" />
          {answering ? (
            <button type="button" onClick={stopAnswer} aria-label="Parar a resposta" title="Parar a resposta"
              className="h-11 w-11 shrink-0 rounded-md flex items-center justify-center text-white bg-white/[0.06] hover:bg-white/10 transition-colors">
              <Square size={14} fill="currentColor" aria-hidden="true"/>
            </button>
          ) : (
            <button type="submit" disabled={!draft.trim()} aria-label="Enviar a pergunta" title="Enviar a pergunta"
              className="h-11 w-11 shrink-0 rounded-md flex items-center justify-center bg-primary text-on-accent hover:opacity-90 transition-opacity disabled:opacity-50">
              <ArrowUp size={18} aria-hidden="true"/>
            </button>
          )}
        </div>
        <p id="assistant-hint" className="mt-1.5 text-xs text-textMuted">
          {draft.length > MAX_QUESTION_CHARS - 200
            ? `${draft.length} de ${MAX_QUESTION_CHARS} caracteres`
            : `As respostas podem ter erros: confira antes de decidir.${touch ? '' : ' Enter envia; Shift+Enter quebra a linha.'}`}
        </p>
      </form>
      <div ref={endRef} aria-hidden="true" />
    </>
  );
}
