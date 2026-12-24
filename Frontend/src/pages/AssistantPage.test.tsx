// @vitest-environment jsdom
// Assistente — a página de ponta a ponta no navegador: configuração, aceite, conversa e confirmação do orçamento.
// O servidor é simulado no `fetch`; dados fictícios.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { AssistantPage } from './AssistantPage';
import { clearAssistantChat } from '../hooks/useAssistantChat';
import type { AssistantEvent } from '../services/assistant';
import { setValuesHidden } from '../utils/privacy';
import type { Budget } from '../types';

const encoder = new TextEncoder();
type Body = { consent: boolean; messages: { role: string; text: string }[] };

/** Cada pergunta feita à rota: o corpo, o sinal de cancelamento e como responder a ela. */
let asked: { body: Body; signal: AbortSignal; send: (...events: AssistantEvent[]) => Promise<void>; end: () => Promise<void> }[];
let status: () => Response;

beforeEach(() => {
  asked = [];
  status = () => Response.json({ configured: true, model: 'modelo-teste' });
  Element.prototype.scrollIntoView = vi.fn();
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (String(url).endsWith('/status')) return status();
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } });
    const signal = init!.signal!;
    signal.addEventListener('abort', () => stream.error(signal.reason));
    asked.push({
      body: JSON.parse(String(init!.body)) as Body,
      signal,
      send: (...events) => act(async () => { for (const event of events) stream.enqueue(encoder.encode(`${JSON.stringify(event)}\n`)); }),
      end: () => act(async () => stream.enqueue(encoder.encode('{"type":"done","outcome":"complete"}\n'))),
    });
    return new Response(body, { status: 200 });
  });
});

afterEach(() => {
  act(() => { clearAssistantChat(); setValuesHidden(false); });
  localStorage.clear();
  vi.restoreAllMocks();
});

const LAZER: Budget = { id: 'b1', category: 'Lazer', monthlyLimit: 500, createdAt: '2026-12-01' };

function setup({ budgets = [] as Budget[], hasTransactions = true, accepted = true, userId = 'u1' } = {}) {
  if (accepted) localStorage.setItem(`finflow_assistant_consent:${userId}`, '1');
  const onAddBudget = vi.fn(async () => {});
  const onUpdateBudget = vi.fn(async () => {});
  const view = render(<AssistantPage userId={userId} hasTransactions={hasTransactions} budgets={budgets} onAddBudget={onAddBudget} onUpdateBudget={onUpdateBudget} />);
  return { onAddBudget, onUpdateBudget, ...view };
}
const input = () => screen.findByLabelText('Sua pergunta');
async function ask(question: string) {
  fireEvent.change(await input(), { target: { value: question } });
  fireEvent.click(screen.getByRole('button', { name: 'Enviar a pergunta' }));
  await waitFor(() => expect(asked.at(-1)?.body.messages.at(-1)?.text).toBe(question));
  return asked.at(-1)!;
}
const proposal = (over = {}): AssistantEvent => ({ type: 'proposal', category: 'Lazer', limitCents: 35050, currentLimitCents: null, averageCents: 40000, ...over });

describe('antes da conversa', () => {
  it('sem chave no servidor, explica como configurar e deixa verificar de novo', async () => {
    status = () => Response.json({ configured: false, model: 'modelo-teste' });
    setup();
    expect(await screen.findByRole('heading', { name: 'Falta configurar o assistente' })).toBeInTheDocument();
    expect(screen.getByText('ANTHROPIC_API_KEY')).toBeInTheDocument();
    expect(screen.queryByLabelText('Sua pergunta')).not.toBeInTheDocument();

    status = () => Response.json({ configured: true, model: 'modelo-teste' });
    fireEvent.click(screen.getByRole('button', { name: 'Verificar de novo' }));
    expect(await input()).toBeInTheDocument();
  });

  it('se o estado não carregar, oferece tentar de novo', async () => {
    status = () => Response.json({}, { status: 500 });
    setup();
    expect(await screen.findByRole('alert')).toHaveTextContent('Não foi possível carregar o assistente');
    status = () => Response.json({ configured: true, model: 'modelo-teste' });
    fireEvent.click(screen.getByRole('button', { name: 'Tentar de novo' }));
    expect(await input()).toBeInTheDocument();
  });

  it('pede o aceite antes do primeiro uso, e nada é enviado antes dele', async () => {
    const { unmount } = setup({ accepted: false });
    expect(await screen.findByRole('heading', { name: /serão enviados à Anthropic/ })).toBeInTheDocument();
    expect(screen.getByText(/modelo-teste/)).toHaveTextContent('30 dias');
    expect(screen.queryByLabelText('Sua pergunta')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /gastando mais/ })).not.toBeInTheDocument();
    expect(asked).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: 'Aceitar e começar' }));
    expect(await input()).toBeInTheDocument();
    unmount();
    // Fica guardado neste navegador, mas só para esta pessoa.
    const again = setup({ accepted: false });
    expect(await input()).toBeInTheDocument();
    again.unmount();
    setup({ accepted: false, userId: 'u2' });
    expect(await screen.findByRole('button', { name: 'Aceitar e começar' })).toBeInTheDocument();
  });

  it('retirar o aceite cancela a resposta, apaga a conversa e volta a pedir', async () => {
    setup();
    const { signal } = await ask('Oi');
    fireEvent.click(screen.getByRole('button', { name: /Retirar o aceite/ }));
    expect(signal.aborted).toBe(true);
    expect(screen.getByRole('button', { name: 'Aceitar e começar' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Aceitar e começar' }));
    expect(screen.queryByText('Oi')).not.toBeInTheDocument();
  });

  it('avisa quando ainda não há lançamentos', async () => {
    setup({ hasTransactions: false });
    expect(await screen.findByText(/ainda não tem lançamentos/)).toBeInTheDocument();
  });
});

describe('conversa', () => {
  it('uma sugestão pronta vira pergunta, e a resposta aparece à medida que chega', async () => {
    setup();
    fireEvent.click(await screen.findByRole('button', { name: 'Onde estou gastando mais este mês?' }));
    await waitFor(() => expect(asked).toHaveLength(1));
    expect(asked[0].body).toMatchObject({ consent: true, messages: [{ role: 'user', text: 'Onde estou gastando mais este mês?' }] });
    const log = screen.getByRole('log');
    expect(log).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByRole('status')).toHaveTextContent('Pensando…');
    // Quem usa teclado continua no campo, mesmo com o botão da sugestão fora da tela.
    expect(await input()).toHaveFocus();

    await asked[0].send({ type: 'status', text: 'Somando o que entrou e saiu' });
    expect(within(log).getByText('Somando o que entrou e saiu…')).toBeInTheDocument();
    await asked[0].send({ type: 'text', text: 'Foi em **Mora' }, { type: 'text', text: 'dia**:\n- Aluguel' });
    expect(within(log).getByText('Moradia').tagName).toBe('STRONG');
    expect(within(log).getByRole('listitem')).toHaveTextContent('Aluguel');
    await asked[0].end();
    expect(log).toHaveAttribute('aria-busy', 'false');
    expect(screen.getByRole('status')).toHaveTextContent('Resposta pronta.');
  });

  it('a pergunta seguinte leva a conversa; "Nova conversa" começa do zero', async () => {
    setup();
    const first = await ask('Primeira');
    await first.send({ type: 'text', text: 'Resposta um.' });
    await first.end();
    const second = await ask('Segunda');
    expect(second.body.messages).toEqual([{ role: 'user', text: 'Primeira' }, { role: 'assistant', text: 'Resposta um.' }, { role: 'user', text: 'Segunda' }]);
    await second.send({ type: 'text', text: 'Resposta dois.' });
    await second.end();
    fireEvent.click(screen.getByRole('button', { name: 'Nova conversa' }));
    expect(screen.queryByText('Resposta um.')).not.toBeInTheDocument();
    expect((await ask('Terceira')).body.messages).toHaveLength(1);
  });

  it('a conversa continua ao trocar de aba do app, e some ao sair da conta', async () => {
    const { unmount } = setup();
    const { send, end, signal } = await ask('Oi');
    unmount();
    await send({ type: 'text', text: 'Chegou enquanto a aba estava fechada.' });
    await end();
    const again = setup();
    expect(await screen.findByText('Chegou enquanto a aba estava fechada.')).toBeInTheDocument();
    expect(signal.aborted).toBe(false);
    again.unmount();
    act(() => clearAssistantChat());
    setup();
    await input();
    expect(screen.queryByText(/Chegou enquanto/)).not.toBeInTheDocument();
  });

  it('parar interrompe o pedido e mantém o que já chegou', async () => {
    setup();
    const { send, signal } = await ask('Oi');
    await send({ type: 'text', text: 'Começo' });
    fireEvent.click(screen.getByRole('button', { name: 'Parar a resposta' }));
    expect(signal.aborted).toBe(true);
    expect(await screen.findAllByText('Resposta interrompida.')).not.toHaveLength(0);
    expect(screen.getByText('Começo')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('erro: mostra a mensagem, e "Tentar de novo" refaz a mesma pergunta', async () => {
    setup();
    const { send } = await ask('Oi');
    await send({ type: 'text', text: 'Pela met' }, { type: 'error', code: 'unavailable', message: 'A API está instável.' });
    expect(screen.getByRole('alert')).toHaveTextContent('A API está instável.');
    fireEvent.click(screen.getByRole('button', { name: 'Tentar de novo' }));
    await waitFor(() => expect(asked).toHaveLength(2));
    expect(asked[1].body.messages).toEqual([{ role: 'user', text: 'Oi' }]);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByText('Pela met')).not.toBeInTheDocument();
  });

  it('recusa: não oferece repetir, e a pergunta recusada não volta no histórico', async () => {
    setup();
    const { send } = await ask('Pergunta recusada');
    await send({ type: 'error', code: 'refusal', message: 'O assistente não pode responder a essa pergunta.' });
    expect(screen.getByRole('alert')).toHaveTextContent('não pode responder');
    expect(screen.queryByRole('button', { name: 'Tentar de novo' })).not.toBeInTheDocument();
    expect((await ask('Outra')).body.messages).toEqual([{ role: 'user', text: 'Outra' }]);
  });

  it('parte refeita pelo servidor troca o texto, em vez de repetir', async () => {
    setup();
    const { send, end } = await ask('Oi');
    await send({ type: 'text', text: 'Você gastou R$ 1' }, { type: 'replace', text: '' }, { type: 'text', text: 'Você gastou R$ 20,00.' });
    await end();
    expect(screen.getByRole('log')).toHaveTextContent(/Oi\s*Você gastou R\$ 20,00\.$/);
  });

  it('Enter envia; Shift+Enter, Enter de composição e campo vazio, não', async () => {
    setup();
    const field = await input();
    fireEvent.keyDown(field, { key: 'Enter' });
    fireEvent.change(field, { target: { value: 'Oi' } });
    fireEvent.keyDown(field, { key: 'Enter', shiftKey: true });
    fireEvent.keyDown(field, { key: 'Enter', isComposing: true });
    expect(asked).toHaveLength(0);
    fireEvent.keyDown(field, { key: 'Enter' });
    await waitFor(() => expect(asked).toHaveLength(1));
    expect(field).toHaveValue('');
    // Com uma resposta em andamento, o próximo texto espera no campo.
    fireEvent.change(field, { target: { value: 'E depois?' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(asked).toHaveLength(1);
    expect(field).toHaveValue('E depois?');
  });
});

describe('orçamento sugerido', () => {
  it('nada é gravado até confirmar; confirmar cria pela mesma função da aba Orçamento', async () => {
    const { onAddBudget, onUpdateBudget } = setup();
    const { send, end } = await ask('Sugira um orçamento');
    await send(proposal(), { type: 'text', text: 'Confira.' });
    await end();
    const card = screen.getByRole('region', { name: 'Orçamento sugerido: Lazer' });
    expect(card).toHaveTextContent('R$ 350,50 por mês');
    expect(card).toHaveTextContent('gasto médio nesta categoria é de R$ 400,00');
    expect(onAddBudget).not.toHaveBeenCalled();

    fireEvent.click(within(card).getByRole('button', { name: 'Confirmar' }));
    expect(onAddBudget).toHaveBeenCalledExactlyOnceWith({ category: 'Lazer', monthlyLimit: 350.5 });
    expect(await within(card).findByText('Orçamento salvo.')).toBeInTheDocument();
    expect(within(card).queryByRole('button')).not.toBeInTheDocument();
    expect(card).toHaveFocus();
    expect(onUpdateBudget).not.toHaveBeenCalled();
  });

  it('se a categoria já tem orçamento, mostra de quanto para quanto e atualiza o existente', async () => {
    const { onAddBudget, onUpdateBudget } = setup({ budgets: [LAZER] });
    await (await ask('Oi')).send(proposal());
    expect(screen.getByText('De R$ 500,00 para R$ 350,50 por mês')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar' }));
    await screen.findByText('Orçamento salvo.');
    expect(onUpdateBudget).toHaveBeenCalledExactlyOnceWith('b1', { category: 'Lazer', monthlyLimit: 350.5 });
    expect(onAddBudget).not.toHaveBeenCalled();
  });

  it('descartar não grava nada', async () => {
    const { onAddBudget, onUpdateBudget } = setup();
    await (await ask('Oi')).send(proposal());
    fireEvent.click(screen.getByRole('button', { name: 'Descartar' }));
    expect(screen.getByText(/Nada foi alterado/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Confirmar' })).not.toBeInTheDocument();
    expect(onAddBudget).not.toHaveBeenCalled();
    expect(onUpdateBudget).not.toHaveBeenCalled();
  });

  it('se gravar falhar, avisa e deixa tentar de novo', async () => {
    const { onAddBudget } = setup();
    onAddBudget.mockRejectedValueOnce(new Error('sem conexão'));
    await (await ask('Oi')).send(proposal());
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar' }));
    expect(await screen.findByText(/não foi salvo/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar' }));
    expect(await screen.findByText('Orçamento salvo.')).toBeInTheDocument();
    expect(onAddBudget).toHaveBeenCalledTimes(2);
  });

  it('a mesma categoria corrigida na mesma resposta mostra só o último cartão', async () => {
    setup();
    await (await ask('Oi')).send(proposal(), proposal({ limitCents: 20000 }), proposal({ category: 'Compras', limitCents: 10000 }));
    expect(screen.getAllByRole('region').map(r => r.getAttribute('aria-label'))).toEqual(['Orçamento sugerido: Lazer', 'Orçamento sugerido: Compras']);
    expect(screen.queryByText(/350,50/)).not.toBeInTheDocument();
  });
});

describe('valores escondidos', () => {
  it('esconde na pergunta, na resposta e no cartão, e não deixa confirmar sem ver o limite', async () => {
    const { onAddBudget } = setup();
    const { send, end } = await ask('Quero gastar 1500 reais');
    await send({ type: 'text', text: 'Você gastou R$ 1.234,56, ou 36% da renda.' }, proposal());
    await end();
    act(() => setValuesHidden(true));
    expect(document.body.textContent).not.toMatch(/1500|1\.234|350,50|400,00/);
    expect(screen.getByText('Você gastou R$ ••••, ou 36% da renda.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Confirmar' })).toBeDisabled();
    expect(screen.getByText(/Mostre os valores/)).toBeInTheDocument();
    act(() => setValuesHidden(false));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar' }));
    expect(await screen.findByText('Orçamento salvo.')).toBeInTheDocument();
    expect(onAddBudget).toHaveBeenCalledTimes(1);
  });
});
