// Assistente — do texto da resposta para o que a tela desenha. Só parágrafos, listas e negrito: link, imagem e
// HTML ficam como texto comum, para uma descrição de transação maliciosa não virar nada clicável.
import { HIDDEN_VALUE } from './privacy';

export type TextBlock =
  | { kind: 'paragraph'; lines: string[] }
  | { kind: 'list'; ordered: boolean; items: string[] };

const BULLET = /^\s*[-*•]\s+(.*)$/;
const NUMBERED = /^\s*\d{1,2}[.)]\s+(.*)$/;

export function parseAssistantText(text: string): TextBlock[] {
  const blocks: TextBlock[] = [];
  let afterBlank = true;
  for (const raw of text.split('\n')) {
    const line = raw.trimEnd();
    if (!line.trim()) {
      afterBlank = true;
      continue;
    }
    const last = blocks.at(-1);
    const bullet = BULLET.exec(line);
    const numbered = NUMBERED.exec(line);
    const item = bullet ?? numbered;
    if (item) {
      const ordered = !bullet;
      // Uma linha em branco entre os itens não começa outra lista (a numerada voltaria ao 1).
      if (last?.kind === 'list' && last.ordered === ordered) last.items.push(item[1]);
      else blocks.push({ kind: 'list', ordered, items: [item[1]] });
    } else {
      // O assistente não usa títulos; se vier um, vira uma linha em negrito.
      const content = line.trimStart().replace(/^#{1,6}\s+(.*)$/, '**$1**');
      if (last?.kind === 'paragraph' && !afterBlank) last.lines.push(content);
      else blocks.push({ kind: 'paragraph', lines: [content] });
    }
    afterBlank = false;
  }
  return blocks;
}

/** Separa os trechos em negrito. Um `**` ainda sem par (resposta chegando) já vale até o fim da linha. */
export function splitBold(line: string): { text: string; bold: boolean }[] {
  return line.split('**').map((text, i) => ({ text, bold: i % 2 === 1 })).filter(part => part.text !== '');
}

// Tamanho limitado, para um texto só de números e pontos não travar a tela.
const NUMBER = String.raw`\d(?:[\d.,]{0,20}\d)?`;
const SCALE = String.raw`(?:\s*(?:milhão|milhões|bilhão|bilhões|mil|mi|bi)\b)`;
/** O número acabou aqui, e não é uma porcentagem. */
const END = String.raw`\b(?![.,]?\d|\s*%)`;
const MONEY = new RegExp([
  // "R$ 1.234,56", "US$ 10", "R$ 5 mil"
  String.raw`(?<symbol>[A-Z]{0,3}\$|€|£|¥)\s*${NUMBER}${SCALE}?`,
  // "1500 reais", "5 mil"
  String.raw`\b${NUMBER}(?:${SCALE}|(?=\s*(?:reais|real|centavos?|dólares|euros)\b))`,
  // "1.234,56", "1.500", "89,90"
  String.raw`\b(?:\d{1,3}(?:\.\d{3}){1,6}(?:,\d+)?|\d+,\d+)${END}`,
  // "1500": três algarismos ou mais que não sejam um ano
  String.raw`\b(?!(?:19|20)\d{2}\b)\d{3,}${END}`,
].join('|'), 'g');

/** O texto com os valores em dinheiro trocados por "••••", para o botão de esconder valores. */
export function hideMoney(text: string): string {
  return text.replace(MONEY, (...args) => {
    const { symbol } = args.at(-1) as { symbol?: string };
    return symbol ? `${symbol} ${HIDDEN_VALUE}` : HIDDEN_VALUE;
  });
}
