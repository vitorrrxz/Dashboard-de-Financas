// Assistente — a conversa. Fica só na memória do navegador: sobrevive à troca de aba do app e some ao
// recarregar a página ou sair da conta. Por isso mora no módulo, e não no estado da página.
import { useSyncExternalStore } from 'react';
import { askAssistant, AssistantFailure, type AssistantEvent, type ChatMessage } from '../services/assistant';

export interface BudgetProposal {
  category: string;
  limitCents: number;
  averageCents: number | null;
  state: 'open' | 'saving' | 'saved' | 'failed' | 'dismissed';
}

/** Uma pergunta e a resposta dela. */
export interface Exchange {
  id: number;
  question: string;
  answer: string;
  status: 'answering' | 'complete' | 'truncated' | 'stopped' | 'failed';
  /** O que o assistente está consultando agora. */
  activity: string | null;
  proposals: BudgetProposal[];
  error: { code: string; message: string } | null;
}

let exchanges: Exchange[] = [];
let nextId = 1;
let controller: AbortController | null = null;
const listeners = new Set<() => void>();

function commit(next: Exchange[]) {
  exchanges = next;
  listeners.forEach(listener => listener());
}

function update(id: number, change: (exchange: Exchange) => Partial<Exchange>) {
  commit(exchanges.map(e => (e.id === id ? { ...e, ...change(e) } : e)));
}

function applyEvent(id: number, event: AssistantEvent) {
  if (event.type === 'status') update(id, () => ({ activity: event.text }));
  if (event.type === 'text') update(id, e => ({ answer: e.answer + event.text, activity: null }));
  if (event.type === 'replace') update(id, () => ({ answer: event.text, activity: null }));
  if (event.type === 'proposal') {
    const { category, limitCents, averageCents } = event;
    // A mesma categoria de novo na mesma resposta é uma correção: vale a última.
    update(id, e => ({ proposals: [...e.proposals.filter(p => p.category !== category), { category, limitCents, averageCents, state: 'open' }] }));
  }
}

/** Só o que teve resposta volta como contexto: uma pergunta recusada, repetida, seria recusada de novo. */
function history(): ChatMessage[] {
  return exchanges
    .filter(e => e.status !== 'failed' && e.answer.trim() !== '')
    .flatMap(e => [{ role: 'user' as const, text: e.question }, { role: 'assistant' as const, text: e.answer }]);
}

/** Faz uma pergunta, se não houver outra sendo respondida. Quem chama já conferiu o aceite. */
export async function askQuestion(question: string): Promise<void> {
  const text = question.trim();
  if (!text || controller) return;
  const id = nextId++;
  const abort = new AbortController();
  const messages: ChatMessage[] = [...history(), { role: 'user', text }];
  controller = abort;
  commit([...exchanges, { id, question: text, answer: '', status: 'answering', activity: null, proposals: [], error: null }]);
  try {
    const status = await askAssistant(messages, event => { if (!abort.signal.aborted) applyEvent(id, event); }, abort.signal);
    update(id, () => ({ status, activity: null }));
  } catch (error) {
    const { code, message } = error instanceof AssistantFailure ? error : { code: 'internal', message: 'Algo deu errado. Tente de novo.' };
    update(id, () => (abort.signal.aborted ? { status: 'stopped', activity: null } : { status: 'failed', activity: null, error: { code, message } }));
  } finally {
    if (controller === abort) controller = null;
  }
}

/** Interrompe a resposta em andamento; o servidor cancela a chamada à API. */
export function stopAnswer(): void {
  controller?.abort();
}

/** Repete a pergunta que falhou, no lugar da tentativa anterior. */
export function retryQuestion(id: number): void {
  const failed = exchanges.find(e => e.id === id);
  if (!failed || controller) return;
  commit(exchanges.filter(e => e.id !== id));
  void askQuestion(failed.question);
}

export function setProposalState(id: number, category: string, state: BudgetProposal['state']): void {
  update(id, e => ({ proposals: e.proposals.map(p => (p.category === category ? { ...p, state } : p)) }));
}

/** Apaga a conversa: "Nova conversa", retirada do aceite ou saída da conta. */
export function clearAssistantChat(): void {
  controller?.abort();
  controller = null;
  commit([]);
}

export function useAssistantChat(): Exchange[] {
  return useSyncExternalStore(listener => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }, () => exchanges, () => exchanges);
}
