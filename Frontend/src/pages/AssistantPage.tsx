import { useEffect, useState } from 'react';
import { AssistantChat, type BudgetActions } from '../components/AssistantChat';
import { AssistantConsent, DataSharingInfo } from '../components/AssistantConsent';
import { AssistantSetup } from '../components/AssistantSetup';
import { clearAssistantChat, useAssistantChat } from '../hooks/useAssistantChat';
import { getAssistantStatus, type AssistantStatus } from '../services/assistant';
import { hasAssistantConsent, saveAssistantConsent } from '../utils/assistantConsent';

interface AssistantPageProps extends BudgetActions {
  userId: string;
  hasTransactions: boolean;
}

/**
 * Aba "Assistente": perguntas sobre os gastos, respondidas por IA com números calculados no servidor. Antes da
 * conversa, confere se o servidor tem a chave da Anthropic e pede o aceite para enviar os dados.
 */
export function AssistantPage({ userId, hasTransactions, ...budgetActions }: AssistantPageProps) {
  const [status, setStatus] = useState<AssistantStatus | 'loading' | 'failed'>('loading');
  const [attempt, setAttempt] = useState(0);
  const [accepted, setAccepted] = useState(() => hasAssistantConsent(userId));
  const exchanges = useAssistantChat();

  useEffect(() => {
    let cancelled = false;
    getAssistantStatus()
      .then(result => { if (!cancelled) setStatus(result); })
      .catch(() => { if (!cancelled) setStatus('failed'); });
    return () => { cancelled = true; };
  }, [attempt]);

  const checkAgain = () => {
    setStatus('loading');
    setAttempt(n => n + 1);
  };
  const changeConsent = (next: boolean) => {
    saveAssistantConsent(userId, next);
    setAccepted(next);
    if (!next) clearAssistantChat();
  };
  const ready = typeof status === 'object' && status.configured;

  return (
    // Ocupa a altura da tela, para o campo de escrever ficar embaixo; `-mb-16` desconta a margem do App.
    <div className="flex flex-col min-h-[calc(100dvh-4rem)] -mb-16">
      <div className="mb-6 max-w-3xl">
        <div className="flex items-start justify-between gap-3">
          <h1 className="text-2xl font-medium tracking-tight text-white mb-1">Assistente</h1>
          {ready && accepted && exchanges.length > 0 && (
            <button type="button" onClick={clearAssistantChat}
              className="h-9 px-4 shrink-0 rounded-md text-sm text-white bg-white/[0.06] hover:bg-white/10 transition-colors">
              Nova conversa
            </button>
          )}
        </div>
        <p className="text-textMuted text-sm">Pergunte sobre seus gastos e descubra onde dá para economizar</p>
        {ready && accepted && (
          <details className="mt-3 text-sm">
            <summary className="w-fit cursor-pointer text-textMuted hover:text-white transition-colors">Privacidade: o que é enviado à Anthropic</summary>
            <div className="panel rounded-2xl p-5 mt-3">
              <DataSharingInfo model={status.model} />
              <button type="button" onClick={() => changeConsent(false)}
                className="mt-5 h-9 px-4 rounded-md text-sm text-white bg-white/[0.06] hover:bg-white/10 transition-colors">
                Retirar o aceite e apagar a conversa
              </button>
            </div>
          </details>
        )}
      </div>

      {status === 'loading' && <p role="status" className="text-sm text-textMuted">Carregando…</p>}
      {status === 'failed' && (
        <div role="alert" className="panel rounded-2xl p-5 max-w-3xl text-sm text-white">
          <p>Não foi possível carregar o assistente. Verifique a conexão e tente de novo.</p>
          <button type="button" onClick={checkAgain}
            className="mt-3 h-9 px-4 rounded-md text-sm text-white bg-white/[0.06] hover:bg-white/10 transition-colors">
            Tentar de novo
          </button>
        </div>
      )}
      {typeof status === 'object' && !status.configured && <AssistantSetup onRetry={checkAgain} />}
      {ready && !accepted && <AssistantConsent model={status.model} onAccept={() => changeConsent(true)} />}
      {ready && accepted && <AssistantChat hasTransactions={hasTransactions} {...budgetActions} />}
    </div>
  );
}
