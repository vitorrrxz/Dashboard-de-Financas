// Assistente — o que é ocultado antes de um texto sair daqui para a API da Anthropic. Descrição de
// transação vem do banco e costuma trazer CPF de quem fez o PIX, telefone, conta, código da operação.
// O modelo não precisa de nada disso para falar de gastos, então some aqui, no servidor.

/** Tamanho máximo de uma descrição enviada: o começo basta para reconhecer a loja. */
const MAX_DESCRIPTION_LENGTH = 60;
/** Quanto da descrição original é lido: o resto não chegaria ao texto enviado, e as buscas ficam curtas. */
const MAX_SOURCE_LENGTH = 300;

// Só começa no início de uma palavra: sem isso, um texto longo sem espaço seria relido a cada letra.
const EMAIL = /(?<![^\s@<>()[\]])[^\s@<>()[\]]+@[^\s@<>()[\]]+\.[^\s@<>()[\]]+/g;
const LINK = /\bhttps?:\/\/\S+/gi;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
// Bancos escrevem o documento de terceiros já meio mascarado ("***.456.789-**"): os dígitos que sobram
// também saem. O CNPJ aceita letras (formato alfanumérico, em vigor desde 2026).
const CNPJ = /[0-9A-Z*•]{2}\.[0-9A-Z*•]{3}\.[0-9A-Z*•]{3}\/[0-9A-Z*•]{4}-?[0-9*•]{2}/gi;
const CPF = /[\d*•]{3}\.[\d*•]{3}\.[\d*•]{3}\s?-?\s?[\d*•]{2}/g;
const PARTLY_MASKED_NUMBER = /[*•]{2,}[.\-/]?\d[\d.\-/*•]*|\d[\d.\-/]*[*•]{2,}[\d.\-/*•]*/g;
// "Ag 1234", "Conta: 56789-0": aqui poucos dígitos já identificam.
const BANK_ACCOUNT = /\b(ag[eê]ncia|ag|conta|cta|cc|c\/c)([\s.:]{1,3})\d[\d.\-]*(?:-?x\b)?/gi;

/** Datas ("15/09", "15/09/2026", "09/2026", "2026-09-15") e parcelas ("3/10") não são documento: ficam. */
const DATE_OR_INSTALLMENT = /(?<![\d./-])(?:\d{4}-\d{2}-\d{2}|\d{1,2}\/(?:\d{1,2}(?:\/(?:\d{4}|\d{2}))?|\d{4}))(?![\d/-]|\.\d)/g;
/** Dígitos seguidos ou separados por espaço, ponto, traço, barra ou parênteses: telefone, conta, cartão, protocolo. */
const NUMBER_RUN = /\+?\(?\d(?:[\s.\-/()]{0,2}\d)*/g;
/** Palavra que mistura letras e números, como o identificador de um PIX. */
const MIXED_WORD = /[A-Za-z0-9]{12,}/g;

const countDigits = text => text.replace(/\D/g, '').length;

/** Código, e não nome com número no fim: 4+ dígitos e letras e números alternando ("E607…abc12", não "Loja2026"). */
function looksLikeCode(word) {
  const switches = (word.match(/[A-Za-z](?=\d)|\d(?=[A-Za-z])/g) ?? []).length;
  return switches >= 2 && countDigits(word) >= 4;
}

/** Sem caracteres invisíveis (inclusive os que invertem a direção do texto) e com espaços simples. */
function cleanText(text) {
  return String(text ?? '').slice(0, MAX_SOURCE_LENGTH).normalize('NFKC').replace(/\p{C}+/gu, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Descrição, categoria ou nome vindo do banco de dados, pronto para sair do servidor: sem e-mail, link,
 * CPF/CNPJ, telefone, conta, código de operação nem sequência de 5 ou mais dígitos. Datas e parcelas
 * ("3/10") continuam, porque dizem algo sobre o gasto.
 */
export function maskDescription(text, maxLength = MAX_DESCRIPTION_LENGTH) {
  // As datas e parcelas saem do caminho das máscaras de número, uma por caractere de uso privado
  // (`cleanText` já tirou qualquer um que viesse no texto), e voltam no fim.
  const kept = [];
  const masked = cleanText(text)
    .replace(EMAIL, '[e-mail]')
    .replace(LINK, '[link]')
    .replace(UUID, '[código]')
    .replace(CNPJ, '[documento]')
    .replace(CPF, '[documento]')
    .replace(PARTLY_MASKED_NUMBER, '[número]')
    .replace(BANK_ACCOUNT, '$1$2[número]')
    .replace(DATE_OR_INSTALLMENT, match => String.fromCharCode(0xe000 + kept.push(match) - 1))
    .replace(MIXED_WORD, word => (looksLikeCode(word) ? '[código]' : word))
    .replace(NUMBER_RUN, run => (countDigits(run) >= 5 ? '[número]' : run))
    .replace(/[\ue000-\uf8ff]/g, mark => kept[mark.charCodeAt(0) - 0xe000]);
  return masked.length > maxLength ? `${masked.slice(0, maxLength - 1).trimEnd()}…` : masked;
}

/**
 * O que a pessoa escreve na conversa. Mais leve que `maskDescription`: "150000 reais" é a pergunta, não
 * um documento. Saem e-mail, CPF/CNPJ e sequências de 11 dígitos ou mais (CPF sem ponto, telefone, cartão).
 */
export function maskUserText(text) {
  return String(text ?? '')
    .normalize('NFKC')
    // Quebra de linha e tabulação ficam: aqui o texto é de quem pergunta, não uma linha de extrato.
    .replace(/[^\P{C}\n\t]+/gu, ' ')
    .replace(EMAIL, '[e-mail]')
    .replace(CNPJ, '[documento]')
    .replace(CPF, '[documento]')
    .replace(NUMBER_RUN, run => (countDigits(run) >= 11 ? '[número]' : run))
    .trim();
}
