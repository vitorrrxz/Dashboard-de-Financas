// @vitest-environment jsdom
// Assistente — o pedido à rota e a leitura da resposta, que chega em pedaços.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { askAssistant, fitHistory, type AssistantEvent, type ChatMessage } from './assistant';

const encoder = new TextEncoder();
/** Uma resposta da rota, entregue nos pedaços dados. */
function streamed(chunks: (string | Uint8Array)[], { fail = false } = {}) {
  return new Response(new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(typeof chunk === 'string' ? encoder.encode(chunk) : chunk);
      if (fail) controller.error(new TypeError('network error'));
      else controller.close();
    },
  }), { status: 200 });
}
const respond = (response: Response | Error) => vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
  if (response instanceof Error) throw response;
  return response;
});
const ask = async (events: AssistantEvent[] = []) => askAssistant([{ role: 'user', text: 'Oi' }], e => events.push(e), new AbortController().signal);

afterEach(() => vi.restoreAllMocks());

describe('askAssistant', () => {
  it('junta linhas e caracteres partidos entre pedaços', async () => {
    const bytes = encoder.encode('{"type":"text","text":"Você já"}\n');
    const cut = bytes.indexOf(0xc3) + 1; // no meio do "ê"
    respond(streamed([bytes.slice(0, cut), bytes.slice(cut, cut + 3), bytes.slice(cut + 3), '{"type":"pi', 'ng"}\n{"type":"done","outcome":"truncated"}\n']));
    const events: AssistantEvent[] = [];
    expect(await ask(events)).toBe('truncated');
    expect(events).toEqual([{ type: 'text', text: 'Você já' }, { type: 'ping' }]);
  });

  it('manda o aceite, a data de hoje aqui e o cookie da sessão', async () => {
    const fetchSpy = respond(streamed(['{"type":"done","outcome":"complete"}\n']));
    await ask();
    const [url, init] = fetchSpy.mock.calls[0];
    expect(String(url)).toMatch(/\/api\/assistant\/chat$/);
    expect(init).toMatchObject({ method: 'POST', credentials: 'include' });
    expect(JSON.parse(String(init?.body))).toEqual({ consent: true, today: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), messages: [{ role: 'user', text: 'Oi' }] });
  });

  it.each([
    ['erro avisado no meio', streamed(['{"type":"text","text":"a"}\n{"type":"error","code":"refusal","message":"Não posso."}\n']), { code: 'refusal', message: 'Não posso.' }],
    ['erro antes de começar', Response.json({ error: 'Espere.', code: 'RATE_LIMITED' }, { status: 429 }), { code: 'RATE_LIMITED', message: 'Espere.' }],
    ['erro sem corpo legível', new Response('<html>', { status: 502 }), { code: 'http_502' }],
    ['conexão que cai', streamed(['{"type":"text","text":"a"}\n'], { fail: true }), { code: 'interrupted' }],
    ['fim sem aviso', streamed(['{"type":"text","text":"a"}\n']), { code: 'interrupted' }],
    ['servidor fora do ar', new TypeError('Failed to fetch'), { code: 'offline' }],
  ])('%s: lança a falha com a mensagem para a tela', async (_, response, expected) => {
    respond(response);
    await expect(ask()).rejects.toMatchObject({ name: 'AssistantFailure', message: expect.any(String), ...expected });
  });
});

describe('fitHistory', () => {
  const chat = (pairs: number, answer = 'b') => [
    ...Array.from({ length: pairs }, (_, i): ChatMessage[] => [{ role: 'user', text: `p${i}` }, { role: 'assistant', text: answer }]).flat(),
    { role: 'user', text: 'agora' } as ChatMessage,
  ];

  it('mantém o fim da conversa, começando sempre por uma pergunta', () => {
    const cut = fitHistory(chat(30));
    expect(cut).toHaveLength(19);
    expect(cut[0]).toEqual({ role: 'user', text: 'p21' });
    expect(cut.at(-1)?.text).toBe('agora');
    expect(fitHistory(chat(0))).toEqual([{ role: 'user', text: 'agora' }]);
  });

  it('respeita o tamanho de cada resposta e o total', () => {
    const cut = fitHistory(chat(9, 'b'.repeat(9000)));
    expect(cut.reduce((sum, m) => sum + m.text.length, 0)).toBeLessThanOrEqual(40_000);
    expect(cut.map(m => m.role).join()).toBe(['user', ...Array(4).fill('assistant,user')].join());
    expect(cut[1].text).toHaveLength(8000);
  });
});
