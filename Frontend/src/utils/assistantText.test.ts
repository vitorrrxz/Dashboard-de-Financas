// Assistente — como a resposta vira blocos na tela e como os valores são escondidos.
import { describe, it, expect } from 'vitest';
import { hideMoney, parseAssistantText, splitBold } from './assistantText';

describe('parseAssistantText', () => {
  it('separa parágrafos e listas', () => {
    expect(parseAssistantText('Você gastou **R$ 10,00**.\nEm 2 dias.\n\nO que mais pesa:\n- Mercado\n- Lazer\n\nQuer ver mais?')).toEqual([
      { kind: 'paragraph', lines: ['Você gastou **R$ 10,00**.', 'Em 2 dias.'] },
      { kind: 'paragraph', lines: ['O que mais pesa:'] },
      { kind: 'list', ordered: false, items: ['Mercado', 'Lazer'] },
      { kind: 'paragraph', lines: ['Quer ver mais?'] },
    ]);
  });

  it('lista numerada com linhas em branco continua uma lista só', () => {
    expect(parseAssistantText('1. Um\n\n2. Dois\n  - Detalhe')).toEqual([
      { kind: 'list', ordered: true, items: ['Um', 'Dois'] }, { kind: 'list', ordered: false, items: ['Detalhe'] },
    ]);
  });

  it('título vira negrito; link e HTML ficam como texto', () => {
    expect(parseAssistantText('## Resumo\n[clique](https://mal.exemplo) <img src=x onerror=alert(1)>')).toEqual([
      { kind: 'paragraph', lines: ['**Resumo**', '[clique](https://mal.exemplo) <img src=x onerror=alert(1)>'] },
    ]);
    expect(parseAssistantText(' \n\n')).toEqual([]);
  });

  it('negrito, inclusive o que ainda não fechou', () => {
    expect(splitBold('Saiu **R$ 10** hoje')).toEqual([{ text: 'Saiu ', bold: false }, { text: 'R$ 10', bold: true }, { text: ' hoje', bold: false }]);
    expect(splitBold('Saiu **R$ 1')).toEqual([{ text: 'Saiu ', bold: false }, { text: 'R$ 1', bold: true }]);
  });
});

describe('hideMoney', () => {
  it.each([
    ['Saiu R$ 1.234,56.', 'Saiu R$ ••••.'],
    ['**R$ 10** a mais', '**R$ ••••** a mais'],
    ['Diferença de -R$\u00a030,50 (US$ 10,00)', 'Diferença de -R$ •••• (US$ ••••)'],
    ['R$ 5 mil ou R$ 2 milhões', 'R$ •••• ou R$ ••••'],
    ['gastei 50 reais e 3 mil no cartão', 'gastei •••• reais e •••• no cartão'],
    ['máximo 1500, ou 1.500, ou 89,90', 'máximo ••••, ou ••••, ou ••••'],
    // Resposta ainda chegando.
    ['Você gastou R$ 1', 'Você gastou R$ ••••'],
  ])('esconde: %s', (text, expected) => expect(hideMoney(text)).toBe(expected));

  it.each([
    'subiu 36%, ou 36,55%, ou 112,6%, ou 1.234,5%', 'entre 01/12/2026 e 24/12/2026', 'em 2026', 'parcela 3 de 10', '12 lançamentos em 5 minutos', '2026-12-24 às 10:30',
  ])('mantém porcentagens, datas e contagens: %s', text => expect(hideMoney(text)).toBe(text));
});
