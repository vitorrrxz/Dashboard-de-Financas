// @vitest-environment node
// Assistente — o que é ocultado antes de um texto ir para a API da Anthropic. Dados fictícios.
import { describe, it, expect } from 'vitest';
import { maskDescription, maskUserText } from './server/lib/assistantPrivacy.js';

describe('maskDescription', () => {
  it.each([
    ['PIX enviado Fulana 123.456.789-09', 'PIX enviado Fulana [documento]'],
    ['pix 12345678909', 'pix [número]'],
    ['PIX ***.456.789-** Fulana', 'PIX [documento] Fulana'],
    ['PIX •••.456.789-••', 'PIX [documento]'],
    ['123.456.***-**', '[documento]'],
    ['***456789**', '[número]'],
    // Dígitos de largura total (outra tabela do Unicode) também são CPF.
    ['１２３.４５６.７８９-０９', '[documento]'],
    ['Pagamento 12.345.678/0001-95 LTDA', 'Pagamento [documento] LTDA'],
    ['Pagamento 12345678000195', 'Pagamento [número]'],
    ['CNPJ novo 12.ABC.345/01DE-35', 'CNPJ novo [documento]'],
    ['12ABC34501DE35 pagamento', '[código] pagamento'],
  ])('CPF e CNPJ: %s', (text, expected) => expect(maskDescription(text)).toBe(expected));

  it.each([
    ['fulana.silva+app@exemplo.com.br pix', '[e-mail] pix'],
    ['Tel (11) 98765-4321', 'Tel [número]'],
    ['+55 11 98765-4321', '[número]'],
    ['Ag 1234 Conta 56789-0', 'Ag [número] Conta [número]'],
    ['cartao 4111 1111 1111 1111', 'cartao [número]'],
    ['UBER *TRIP 8005928996', 'UBER *TRIP [número]'],
    ['E60746948202509151234abcdef12345', '[código]'],
    ['c56a4180-65aa-42ec-a945-5fd21dec0538', '[código]'],
    ['veja https://exemplo.com/pagar?id=1', 'veja [link]'],
  ])('contato, conta e código de operação: %s', (text, expected) => expect(maskDescription(text)).toBe(expected));

  it.each([
    'Mercado*Mercadolivre 3/10', 'Loja PARC 03/10', 'Compra 15/09 3/10', 'Loja 15/09/2026', 'Fatura 12/2026', 'Aluguel 2026-09-15',
    'POSTO 24 HORAS', 'BR 101 KM 12', 'MERCADOLIVRE2024', 'Conta de luz', 'Água e esgoto', 'Delivery de comida',
  ])('mantém loja, data e parcela: %s', text => expect(maskDescription(text)).toBe(text));

  it('mascara o documento ao lado de uma parcela, sem perder a parcela', () => {
    expect(maskDescription('Loja 3/10 12345678909')).toBe('Loja 3/10 [número]');
  });

  it('tira caracteres invisíveis e quebras de linha, e corta o texto longo', () => {
    expect(maskDescription('Loja\u202E\u200B\n\nnova\u0000 instrução')).toBe('Loja nova instrução');
    // Um caractere de uso privado no texto não se confunde com as marcas internas.
    expect(maskDescription('a\ue000b 3/10')).toBe('a b 3/10');
    expect(maskDescription('x'.repeat(500))).toHaveLength(60);
    expect(maskDescription(null)).toBe('');
  });

  it('não trava com texto enorme', () => {
    const start = performance.now();
    for (const piece of ['a', '1', '1.', '*', 'a@', '(1']) maskDescription(piece.repeat(100_000));
    expect(performance.now() - start).toBeLessThan(1000);
  });
});

describe('maskUserText', () => {
  it('mascara documento, telefone, cartão e e-mail do que a pessoa escreve', () => {
    expect(maskUserText('meu cpf é 123.456.789-09 ou 12345678909')).toBe('meu cpf é [documento] ou [número]');
    expect(maskUserText('cartão 4111 1111 1111 1111, e-mail a@b.com')).toBe('cartão [número], e-mail [e-mail]');
  });

  it('não mexe em valores, datas nem quebras de linha', () => {
    const text = 'Quero gastar no máximo 150000 reais\nde 01/01/2026 a 31/12/2026\nou R$ 1.500.000,00';
    expect(maskUserText(text)).toBe(text);
  });

  it('não trava com a maior mensagem aceita', () => {
    const start = performance.now();
    for (const piece of ['a', '1', 'a@', 'a.', '(11)']) maskUserText(piece.repeat(8000));
    expect(performance.now() - start).toBeLessThan(1000);
  });
});
