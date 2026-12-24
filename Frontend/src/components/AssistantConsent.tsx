const RETENTION_URL = 'https://platform.claude.com/docs/en/manage-claude/api-and-data-retention';

/** O que sai do app quando o assistente é usado. Mudou algo aqui? Suba a versão em utils/assistantConsent.ts. */
export function DataSharingInfo({ model }: { model: string }) {
  return (
    <div className="space-y-4 text-sm text-textMuted">
      <div>
        <h3 className="font-medium text-white mb-1">O que é enviado</h3>
        <ul className="list-disc pl-5 space-y-1">
          <li>Suas perguntas e as respostas desta conversa.</li>
          <li>O que cada pergunta precisar: totais por mês e por categoria, renda, orçamentos, assinaturas, faturas, parcelas e dívidas.</li>
          <li>Quando for preciso, alguns lançamentos, com data, descrição, categoria e valor. As descrições podem trazer nomes de lojas e de pessoas, como num PIX.</li>
        </ul>
      </div>
      <div>
        <h3 className="font-medium text-white mb-1">O que não é enviado</h3>
        <ul className="list-disc pl-5 space-y-1">
          <li>Seu e-mail, sua senha e o acesso aos seus bancos.</li>
          <li>Os números e os saldos das contas, suas metas e seus investimentos.</li>
          <li>CPF, CNPJ, telefones e outros números longos: antes do envio, o app os troca por marcas como [documento]. Mesmo assim, não escreva senhas nem documentos na conversa.</li>
        </ul>
      </div>
      <div>
        <h3 className="font-medium text-white mb-1">O que acontece com os dados</h3>
        <p>
          Eles vão para a API da Anthropic, dona do modelo de IA usado aqui ({model}), que pode guardá-los por 30 dias, ou por mais tempo se os
          sistemas de segurança dela sinalizarem o conteúdo (até 2 anos) ou se a lei exigir. A Anthropic diz que não treina modelos com eles sem
          permissão expressa. <a href={RETENTION_URL} target="_blank" rel="noreferrer" className="text-white underline underline-offset-2">Regras de retenção da Anthropic (em inglês)</a>
        </p>
        <p className="mt-2">No app, a conversa fica só na memória deste navegador e some ao recarregar a página ou sair da conta.</p>
      </div>
    </div>
  );
}

/** Pedido de aceite, antes do primeiro uso: sem ele, nada é enviado. */
export function AssistantConsent({ model, onAccept }: { model: string; onAccept: () => void }) {
  return (
    <section aria-labelledby="assistant-consent-title" className="panel rounded-2xl p-5 md:p-6 max-w-3xl">
      <h2 id="assistant-consent-title" className="text-base font-medium text-white">Antes de começar: seus dados financeiros serão enviados à Anthropic</h2>
      <p className="mt-1 mb-5 text-sm text-textMuted">O assistente usa um serviço de IA de fora do app. Nada é enviado até você aceitar.</p>
      <DataSharingInfo model={model} />
      <button type="button" onClick={onAccept}
        className="mt-6 h-9 px-4 rounded-md bg-primary text-on-accent text-sm font-medium hover:opacity-90 transition-opacity">
        Aceitar e começar
      </button>
      <p className="mt-3 text-xs text-textMuted">O aceite vale para este navegador, e você pode retirá-lo nesta página quando quiser.</p>
    </section>
  );
}
