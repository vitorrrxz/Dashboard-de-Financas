// Assistente — a conversa com `/api/assistant` (Backend/server/routes/assistant.js). A resposta chega aos
// poucos, uma linha de JSON por evento.
import { todayISO } from '../utils/debts';
import { API_URL, apiFetch } from './api';

export interface AssistantStatus {
  /** Se este servidor tem a chave da Anthropic. */
  configured: boolean;
  model: string;
}

export interface ChatMessage {
  role: 'user' | 'assistant';
  text: string;
}

export type AnswerOutcome = 'complete' | 'truncated';

export type AssistantEvent =
  /** O que o assistente está consultando agora. */
  | { type: 'status'; text: string }
  | { type: 'text'; text: string }
  /** Troca tudo o que já chegou: uma parte da resposta falhou e vai ser refeita. */
  | { type: 'replace'; text: string }
  /** Sugestão de orçamento, em centavos. Nada foi gravado. */
  | { type: 'proposal'; category: string; limitCents: number; currentLimitCents: number | null; averageCents: number | null }
  | { type: 'ping' }
  | { type: 'done'; outcome: AnswerOutcome }
  | { type: 'error'; code: string; message: string };

/** Falha já com a mensagem que a tela mostra. */
export class AssistantFailure extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'AssistantFailure';
    this.code = code;
  }
}

// Os mesmos limites da rota. O número de mensagens é ímpar: pares de pergunta e resposta, mais a pergunta de agora.
export const MAX_QUESTION_CHARS = 2000;
const MAX_MESSAGES = 19;
const MAX_ANSWER_CHARS = 8000;
const MAX_TOTAL_CHARS = 40_000;

/** O fim da conversa que cabe num pedido, sem separar uma pergunta da resposta dela. */
export function fitHistory(messages: ChatMessage[]): ChatMessage[] {
  const recent = messages.slice(-MAX_MESSAGES).map(m => (m.role === 'assistant' ? { ...m, text: m.text.slice(0, MAX_ANSWER_CHARS) } : m));
  let total = recent.reduce((sum, m) => sum + m.text.length, 0);
  while (total > MAX_TOTAL_CHARS && recent.length > 1) {
    total -= recent.splice(0, 2).reduce((sum, m) => sum + m.text.length, 0);
  }
  return recent;
}

export function getAssistantStatus(): Promise<AssistantStatus> {
  return apiFetch<AssistantStatus>('/api/assistant/status');
}

/**
 * Faz a pergunta (a última de `messages`) e avisa cada evento em `onEvent`. Devolve como a resposta terminou;
 * lança `AssistantFailure` se não terminou. Só pode ser chamada depois do aceite (utils/assistantConsent.ts).
 */
export async function askAssistant(
  messages: ChatMessage[], onEvent: (event: AssistantEvent) => void, signal: AbortSignal,
): Promise<AnswerOutcome> {
  let res: Response;
  try {
    res = await fetch(`${API_URL}/api/assistant/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ consent: true, today: todayISO(), messages: fitHistory(messages) }),
      signal,
    });
  } catch {
    throw new AssistantFailure('offline', 'Não foi possível falar com o servidor. Verifique a conexão e tente de novo.');
  }
  if (!res.ok || !res.body) {
    const body = await res.json().catch(() => null) as { error?: unknown; code?: unknown } | null;
    throw new AssistantFailure(
      typeof body?.code === 'string' ? body.code : `http_${res.status}`,
      typeof body?.error === 'string' ? body.error : 'O servidor não conseguiu responder. Tente de novo.',
    );
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      const lines = pending.split('\n');
      pending = lines.pop() ?? '';
      for (const line of lines) {
        const event = JSON.parse(line) as AssistantEvent;
        if (event.type === 'done') return event.outcome;
        if (event.type === 'error') throw new AssistantFailure(event.code, event.message);
        onEvent(event);
      }
    }
  } catch (error) {
    if (error instanceof AssistantFailure) throw error;
    // Conexão que caiu ou linha ilegível: cai no aviso abaixo.
  } finally {
    reader.cancel().catch(() => {});
  }
  throw new AssistantFailure('interrupted', 'A conexão caiu antes do fim da resposta. Tente de novo.');
}
