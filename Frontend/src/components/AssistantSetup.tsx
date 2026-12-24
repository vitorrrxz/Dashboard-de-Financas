const KEYS_URL = 'https://platform.claude.com/keys/api-keys';

/** O servidor está sem a chave da Anthropic: explica como configurar. O resto do app não depende dela. */
export function AssistantSetup({ onRetry }: { onRetry: () => void }) {
  return (
    <section aria-labelledby="assistant-setup-title" className="panel rounded-2xl p-5 md:p-6 max-w-3xl text-sm text-textMuted">
      <h2 id="assistant-setup-title" className="text-base font-medium text-white">Falta configurar o assistente</h2>
      <p className="mt-1">O resto do app funciona normalmente. O assistente precisa de uma chave da API da Anthropic, guardada no servidor:</p>
      <ol className="mt-4 list-decimal pl-5 space-y-2">
        <li>
          Entre em <a href={KEYS_URL} target="_blank" rel="noreferrer" className="text-white underline underline-offset-2">platform.claude.com</a>,
          compre créditos e crie uma chave. Ela aparece uma vez só.
        </li>
        <li>
          Guarde a chave no servidor com o nome <code className="text-white">ANTHROPIC_API_KEY</code>: no arquivo <code className="text-white">.env</code> da
          raiz do projeto (vale também para o Docker) ou, na Vercel, nas variáveis de ambiente do projeto.
        </li>
        <li>Reinicie o servidor (na Vercel, faça um novo deploy) e volte a esta página.</li>
      </ol>
      <p className="mt-4">O uso é cobrado pela Anthropic, conforme a quantidade de texto, na conta dona da chave. Não cole a chave em nenhuma tela do app.</p>
      <button type="button" onClick={onRetry}
        className="mt-5 h-9 px-4 rounded-md text-sm text-white bg-white/[0.06] hover:bg-white/10 transition-colors">
        Verificar de novo
      </button>
    </section>
  );
}
