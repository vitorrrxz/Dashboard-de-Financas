// Servidor local que imita a Messages API da Anthropic em streaming. O SDK de verdade fala com ele (via
// ANTHROPIC_BASE_URL), então os testes do assistente conferem o pedido como ele sai pela rede — e nenhum
// chega à API real.
import http from 'http';

const sse = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
const pieces = text => text.match(/[\s\S]{1,12}/g) ?? [];

function blockEvents(block, index) {
  if (block.type === 'text') {
    return [
      sse('content_block_start', { index, content_block: { type: 'text', text: '' } }),
      ...pieces(block.text).map(text => sse('content_block_delta', { index, delta: { type: 'text_delta', text } })),
      sse('content_block_stop', { index }),
    ];
  }
  if (block.type === 'tool_use') {
    // `json`: o argumento como o modelo o escreveu, para os testes em que ele vem ilegível.
    const { json = JSON.stringify(block.input), ...start } = block;
    return [
      sse('content_block_start', { index, content_block: { ...start, input: {} } }),
      ...pieces(json)
        .map(partial_json => sse('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json } })),
      sse('content_block_stop', { index }),
    ];
  }
  return [sse('content_block_start', { index, content_block: block }), sse('content_block_stop', { index })];
}

const messageStart = model => sse('message_start', {
  message: {
    id: 'msg_teste', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null,
    usage: { input_tokens: 100, cache_creation_input_tokens: 20, cache_read_input_tokens: 30, output_tokens: 1 },
  },
});

/** Um turno do modelo, com os blocos e o motivo de parada dados. */
export const turn = (content, stop_reason = 'end_turn', { outputTokens = 50 } = {}) => (res, body) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.write(messageStart(body.model));
  for (const event of content.flatMap(blockEvents)) res.write(event);
  res.write(sse('message_delta', { delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: outputTokens } }));
  res.end(sse('message_stop', {}));
};

export const say = (text, stopReason) => turn([{ type: 'text', text }], stopReason);

let calls = 0;
export const toolUse = (name, input = {}) => ({ type: 'tool_use', id: `toolu_${++calls}`, name, input });
/** Pede ferramentas: cada argumento é `[nome, entrada]`. */
export const callTools = (...list) => turn(list.map(([name, input]) => toolUse(name, input)), 'tool_use');

export const httpError = (status, type, details) => res => {
  res.writeHead(status, { 'Content-Type': 'application/json', 'x-should-retry': 'false' });
  res.end(JSON.stringify({ type: 'error', error: { type, message: 'mensagem interna da API', details } }));
};

/** Começa a responder e derruba a conexão no meio. */
export const dropAfter = text => (res, body) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.write(messageStart(body.model));
  for (const event of blockEvents({ type: 'text', text }, 0).slice(0, -1)) res.write(event);
  setTimeout(() => res.destroy(), 20);
};

/** Começa a responder e avisa um erro no meio, já com o status 200 enviado. */
export const errorAfter = (text, type) => (res, body) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.write(messageStart(body.model));
  for (const event of blockEvents({ type: 'text', text }, 0)) res.write(event);
  res.end(sse('error', { error: { type, message: 'mensagem interna da API' } }));
};

/** Começa a responder e não termina nunca. `onClose` avisa quando o cliente desistiu. */
export const hang = (text, onClose = () => {}) => (res, body) => {
  res.on('close', onClose);
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.write(messageStart(body.model));
  for (const event of blockEvents({ type: 'text', text }, 0).slice(0, -1)) res.write(event);
};

/**
 * Sobe o servidor. `replies(...)` define as respostas, na ordem dos pedidos; a última se repete se sobrarem
 * pedidos. `requests` guarda o que chegou: cabeçalhos e corpo.
 */
export async function startFakeAnthropic() {
  const requests = [];
  let queue = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    requests.push({ url: req.url, headers: req.headers, body, raw });
    const reply = queue.length > 1 ? queue.shift() : queue[0];
    if (reply) reply(res, body); else httpError(500, 'api_error')(res);
  });
  // No mesmo endereço dos servidores de `createTestApp`: assim o sistema nunca dá a dois deles a mesma porta.
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    replies(...list) {
      requests.length = 0;
      queue = list;
    },
    close: () => new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    }),
  };
}
