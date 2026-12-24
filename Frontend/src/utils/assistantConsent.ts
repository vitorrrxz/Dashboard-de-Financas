// Assistente — aceite de que dados financeiros serão enviados à API da Anthropic. Fica neste navegador, por
// pessoa. Mudar o que é enviado, ou para quem, pede uma versão nova: todos precisam aceitar de novo.
const CONSENT_VERSION = '1';
const storageKey = (userId: string) => `finflow_assistant_consent:${userId}`;

export function hasAssistantConsent(userId: string): boolean {
  try {
    return window.localStorage.getItem(storageKey(userId)) === CONSENT_VERSION;
  } catch {
    return false;
  }
}

/** Guarda ou apaga o aceite. Sem armazenamento (navegação privada restrita), ele vale só até sair da página. */
export function saveAssistantConsent(userId: string, accepted: boolean): void {
  try {
    if (accepted) window.localStorage.setItem(storageKey(userId), CONSENT_VERSION);
    else window.localStorage.removeItem(storageKey(userId));
  } catch {
    // Sem armazenamento: a pergunta volta na próxima vez.
  }
}
