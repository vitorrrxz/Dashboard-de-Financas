// @vitest-environment node
// Assistente — a rota de ponta a ponta: sessão, limites, laço de ferramentas, erros e o que sai pela rede.
// O SDK da Anthropic é o de verdade, mas fala com um servidor local (test/fake-anthropic.js). Dados fictícios.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { createTestApp } from './test/backend-test-utils.js';
import { callTools, dropAfter, errorAfter, hang, httpError, say, startFakeAnthropic, toolUse, turn } from './test/fake-anthropic.js';
import { addDaysISO, shiftMonthKey, todayISO } from './server/lib/dates.js';

const KEY = 'sk-ant-chave-ficticia-de-teste';
const TODAY = todayISO();
const THIS_MONTH = TODAY.slice(0, 7);
const LAST_MONTH = shiftMonthKey(THIS_MONTH, -1);

let app;
let cleanup;
let prisma;
let limits;
let fake;
let ana;
let bia;
let log;
let errorLog;

async function signUp(name, email) {
  const res = await request(app).post('/api/auth/sign-up/email').send({ name, email, password: 'senha-de-teste-123' });
  const token = res.body.token;
  const session = await request(app).get('/api/auth/get-session').set('Authorization', `Bearer ${token}`);
  return { token, id: session.body.user.id, name, email };
}

const question = (text = 'Onde gasto mais?') => ({ consent: true, messages: [{ role: 'user', text }] });

/** Faz uma pergunta e devolve o status e os eventos (ou o JSON do erro, se não chegou a começar). */
async function ask(user, body = question()) {
  const res = await request(app).post('/api/assistant/chat').set('Authorization', `Bearer ${user.token}`).send(body)
    .buffer(true).parse((stream, done) => {
      let raw = '';
      stream.setEncoding('utf8');
      stream.on('data', chunk => { raw += chunk; });
      stream.on('end', () => done(null, raw));
    });
  if (res.status !== 200) return { status: res.status, json: JSON.parse(res.body), headers: res.headers };
  const events = res.body.trim().split('\n').map(line => JSON.parse(line));
  let text = '';
  for (const event of events) {
    if (event.type === 'text') text += event.text;
    if (event.type === 'replace') text = event.text;
  }
  return { status: 200, headers: res.headers, events, text, last: events.at(-1), types: [...new Set(events.map(e => e.type))] };
}

/** Os resultados de ferramenta que foram para o modelo no pedido `i`. */
const toolResults = i => fake.requests[i].body.messages.at(-1).content;

beforeAll(async () => {
  ({ app, cleanup } = await createTestApp('assistant'));
  ({ prisma } = await import('./server.js'));
  ({ CHAT_LIMITS: limits } = await import('./server/lib/assistantChat.js'));
  limits.restartMs = 1;
  fake = await startFakeAnthropic();
  process.env.ANTHROPIC_BASE_URL = fake.url;
  ana = await signUp('Ana Ficticia', 'ana@exemplo.com');
  bia = await signUp('Bia Ficticia', 'bia@exemplo.com');

  const account = await prisma.account.create({ data: { userId: ana.id, name: 'Conta Secreta da Ana', bank: 'Banco Secreto', type: 'checking', balance: 987654, color: '#fff', pluggyId: 'pluggy-id-secreto' } });
  await prisma.transaction.createMany({
    data: [
      { userId: ana.id, accountId: account.id, name: 'Mercado da Ana 123.456.789-09', category: 'Alimentação', date: `${THIS_MONTH}-01`, amount: -12345, pluggyId: 'tx-pluggy-secreto' },
      { userId: ana.id, accountId: account.id, name: 'Mercado da Ana', category: 'Alimentação', date: `${LAST_MONTH}-01`, amount: -10000 },
      { userId: bia.id, name: 'Joalheria da Bia', category: 'Compras', date: `${THIS_MONTH}-01`, amount: -7777700 },
    ],
  });
  await prisma.budget.create({ data: { userId: bia.id, category: 'Compras', monthlyLimit: 8888800 } });
  await prisma.debt.create({ data: { userId: bia.id, name: 'Dívida da Bia', category: 'Pessoal', totalAmount: 6666600, paidAmount: 0, monthlyPayment: 6666600, totalInstallments: 1, paidInstallments: 0, nextDueDate: `${shiftMonthKey(THIS_MONTH, 1)}-01` } });
  await prisma.recurringTransaction.create({ data: { userId: bia.id, name: 'Aluguel da Bia', category: 'Moradia', amount: -5555500, frequency: 'monthly', nextOccurrence: `${shiftMonthKey(THIS_MONTH, 1)}-01` } });
});

afterAll(async () => {
  delete process.env.ANTHROPIC_BASE_URL;
  delete process.env.ASSISTANT_MODEL;
  delete process.env.ASSISTANT_RATE_LIMIT;
  await fake.close();
  await cleanup();
});

beforeEach(() => {
  process.env.ANTHROPIC_API_KEY = KEY;
  process.env.ASSISTANT_RATE_LIMIT = '1000';
  delete process.env.ASSISTANT_MODEL;
  fake.replies(say('Resposta.'));
  log = vi.spyOn(console, 'log').mockImplementation(() => {});
  errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('quem pode usar', () => {
  it('exige sessão nas duas rotas', async () => {
    expect((await request(app).get('/api/assistant/status')).status).toBe(401);
    expect((await request(app).post('/api/assistant/chat').send(question())).status).toBe(401);
    expect(fake.requests).toHaveLength(0);
  });

  it.each(['', '   '])('sem chave (%j), a rota de estado avisa, a conversa responde 503 e o resto do app funciona', async key => {
    process.env.ANTHROPIC_API_KEY = key;
    const status = await request(app).get('/api/assistant/status').set('Authorization', `Bearer ${ana.token}`);
    expect(status.body).toEqual({ configured: false, model: 'claude-opus-5-6' });
    expect(await ask(ana)).toMatchObject({ status: 503, json: { code: 'ASSISTANT_NOT_CONFIGURED' } });
    expect((await request(app).get('/api/transactions').set('Authorization', `Bearer ${ana.token}`)).status).toBe(200);
    expect(fake.requests).toHaveLength(0);
  });

  it('com chave, diz só que está configurado: a chave nunca sai do servidor', async () => {
    const status = await request(app).get('/api/assistant/status').set('Authorization', `Bearer ${ana.token}`);
    expect(status.body).toEqual({ configured: true, model: 'claude-opus-5-6' });
  });

  it.each([undefined, false, 'true', 1])('sem o aceite (consent: %j), nada é enviado', async consent => {
    expect(await ask(ana, { ...question(), consent })).toMatchObject({ status: 403, json: { code: 'CONSENT_REQUIRED' } });
    expect(fake.requests).toHaveLength(0);
  });
});

describe('tamanho da conversa', () => {
  const chat = (...texts) => ({ consent: true, messages: texts.map((text, i) => ({ role: i % 2 ? 'assistant' : 'user', text })) });

  it.each([
    ['vazia', { consent: true, messages: [] }], ['sem mensagens', { consent: true }], ['pergunta em branco', chat('   ')],
    ['pergunta longa demais', chat('a'.repeat(2001))], ['resposta anterior longa demais', chat('a', 'b'.repeat(8001), 'c')],
    ['mensagens demais', chat(...Array(21).fill('a'))], ['total longo demais', chat(...Array(11).fill('').map((_, i) => 'a'.repeat(i % 2 ? 8000 : 1)))],
    ['termina numa resposta', chat('a', 'b')], ['papéis fora de ordem', { consent: true, messages: [{ role: 'assistant', text: 'a' }] }],
    ['papel desconhecido', { consent: true, messages: [{ role: 'system', text: 'a' }] }], ['data inválida', { ...question(), today: 'hoje' }],
  ])('recusa: %s', async (_, body) => {
    const res = await ask(ana, body);
    expect(res.status).toBe(400);
    expect(res.json.error).toEqual(expect.any(String));
    expect(fake.requests).toHaveLength(0);
  });

  it('aceita a conversa no limite e manda o histórico só como texto, já mascarado', async () => {
    expect((await ask(ana, chat('meu cpf é 123.456.789-09', 'Certo.', 'a'.repeat(2000)))).status).toBe(200);
    const { messages } = fake.requests[0].body;
    expect(messages.map(m => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(messages[0].content[0].text).toBe('meu cpf é [documento]');
    expect(messages[1].content).toEqual([{ type: 'text', text: 'Certo.' }]);
  });
});

describe('resposta com os dados da pessoa', () => {
  it('roda a ferramenta, devolve o número calculado aqui e transmite o texto', async () => {
    fake.replies(callTools(['get_month_summary', {}]), say('Você gastou **R$ 123,45** neste mês.'));
    const res = await ask(ana);
    expect(res.headers['content-type']).toContain('application/x-ndjson');
    expect(res.headers['cache-control']).toContain('no-store');
    expect(res.events[0]).toEqual({ type: 'status', text: 'Somando o que entrou e saiu' });
    expect(res.text).toBe('Você gastou **R$ 123,45** neste mês.');
    expect(res.events.filter(e => e.type === 'text').length).toBeGreaterThan(1);
    expect(res.last).toEqual({ type: 'done', outcome: 'complete' });

    expect(fake.requests).toHaveLength(2);
    const [result] = toolResults(1);
    expect(result).toMatchObject({ type: 'tool_result' });
    expect(JSON.parse(result.content)).toMatchObject({ saiu: 'R$ 123,45', categorias: [{ categoria: 'Alimentação' }] });
  });

  it('pede do jeito que o modelo padrão aceita, e não muda o começo entre as voltas', async () => {
    fake.replies(callTools(['get_budgets', {}]), say('Pronto.'));
    await ask(ana);
    const [first, second] = fake.requests;
    expect(first.url).toContain('/v1/messages');
    expect(first.headers['anthropic-beta']).toContain('server-side-fallback-2026-07-01');
    expect(first.body).toMatchObject({
      model: 'claude-opus-5-6', stream: true, max_tokens: 8000, thinking: { type: 'adaptive' }, output_config: { effort: 'medium' }, fallbacks: 'default', tool_choice: { type: 'auto' },
    });
    for (const parameter of ['temperature', 'top_p', 'top_k', 'metadata', 'betas']) expect(first.body).not.toHaveProperty(parameter);
    // Instruções, ferramentas e mensagens já enviadas iguais: senão o cache se perde e o raciocínio é recusado.
    expect(second.body.system).toEqual(first.body.system);
    expect(second.body.tools).toEqual(first.body.tools);
    expect(second.body.messages.slice(0, 1)).toEqual(first.body.messages);
    expect(first.body.system[0].text).not.toMatch(/20\d\d/);
  });

  it.each([
    ['claude-haiku-5-5', { effort: true, fallbacks: false }], ['modelo-que-nao-conheco', { effort: false, fallbacks: false }],
  ])('ASSISTANT_MODEL=%s: só manda os parâmetros que o modelo aceita', async (model, expected) => {
    process.env.ASSISTANT_MODEL = model;
    await ask(ana);
    const { body, headers } = fake.requests[0];
    expect(body.model).toBe(model);
    expect('output_config' in body && 'thinking' in body).toBe(expected.effort);
    expect('fallbacks' in body || 'anthropic-beta' in headers).toBe(expected.fallbacks);
  });

  it('usa o "hoje" da pessoa, se for plausível', async () => {
    const note = () => fake.requests[0].body.messages.at(-1).content.at(-1).text;
    const brazilian = iso => iso.split('-').reverse().join('/');
    await ask(ana, { ...question(), today: addDaysISO(TODAY, -1) });
    expect(note()).toContain(brazilian(addDaysISO(TODAY, -1)));
    fake.replies(say('Ok.'));
    await ask(ana, { ...question(), today: '2031-01-01' });
    expect(note()).toContain(brazilian(TODAY));
  });
});

describe('isolamento e privacidade', () => {
  const everyTool = [
    ['get_month_summary', {}], ['get_category_spending', {}], ['get_category_spending', { category: 'Compras' }], ['compare_months', {}], ['get_monthly_history', {}],
    ['get_recurring_charges', {}], ['get_upcoming_bills', {}], ['get_budgets', {}], ['search_transactions', {}], ['search_transactions', { text: 'joalheria' }],
    ['simulate_savings', { cuts: [{ category: 'Compras', percent: 50 }] }],
  ];

  it('nenhuma ferramenta mostra dado de outra pessoa, nem se o modelo mandar o id dela', async () => {
    fake.replies(callTools(...everyTool.map(([name, input]) => [name, { ...input, userId: bia.id, user_id: bia.id, where: { userId: bia.id } }])), say('Ok.'));
    await ask(ana);
    expect(toolResults(1)).toHaveLength(everyTool.length);
    const sent = JSON.stringify(toolResults(1));
    expect(sent).toContain('Mercado da Ana');
    expect(sent).not.toMatch(/Bia|77\.777|88\.888|66\.666|55\.555/);

    // E o inverso, para o teste não passar por falta de dado.
    fake.replies(callTools(...everyTool), say('Ok.'));
    await ask(bia);
    const other = JSON.stringify(toolResults(1));
    expect(other).toMatch(/77\.777,00/);
    expect(other).toMatch(/88\.888,00/);
    expect(other).toMatch(/66\.666,00/);
    expect(other).toMatch(/55\.555,00/);
    expect(other).not.toContain('Ana');
  });

  it('nem nome, e-mail, id, conta, banco, saldo ou CPF saem do servidor, nem vão para o log', async () => {
    fake.replies(callTools(...everyTool), say('Ok.'));
    await ask(ana, question('Meu CPF é 123.456.789-09 e meu e-mail é ana@exemplo.com. Onde gasto mais?'));
    const sent = fake.requests.map(r => r.raw + JSON.stringify(r.headers)).join('\n');
    for (const secret of [ana.id, ana.email, 'Ana Ficticia', ana.token, '123.456', 'Conta Secreta', 'Banco Secreto', '987654', '9.876,54', 'pluggy-id-secreto', 'tx-pluggy-secreto']) {
      expect(sent).not.toContain(secret);
    }
    const logged = JSON.stringify([...log.mock.calls, ...errorLog.mock.calls]);
    expect(logged).toContain('tokens');
    expect(logged).not.toMatch(/gasto mais|Mercado|Ana|exemplo\.com|sk-ant/);
  });
});

describe('orçamento só com confirmação', () => {
  it('a proposta chega à tela e nada é gravado; grava quando a pessoa confirma, pela rota de sempre', async () => {
    fake.replies(callTools(['propose_budget', { category: 'Alimentação', monthly_limit_brl: 90 }]), say('Confira o cartão.'));
    const res = await ask(ana);
    expect(res.events).toContainEqual({ type: 'proposal', category: 'Alimentação', limitCents: 9000, currentLimitCents: null, averageCents: 10000 });
    expect(toolResults(1)[0].content).toContain('Nada foi gravado');
    expect(await prisma.budget.count({ where: { userId: ana.id } })).toBe(0);

    await request(app).post('/api/budgets').set('Authorization', `Bearer ${ana.token}`).send({ category: 'Alimentação', monthlyLimit: 9000 }).expect(200);
    expect(await prisma.budget.findMany({ where: { userId: ana.id }, select: { category: true, monthlyLimit: true } })).toEqual([{ category: 'Alimentação', monthlyLimit: 9000 }]);
    await prisma.budget.deleteMany({ where: { userId: ana.id } });
  });

  it('se o modelo mostrar o cartão e encerrar sem texto, a resposta explica o cartão em vez de dar erro', async () => {
    fake.replies(callTools(['propose_budget', { category: 'Alimentação', monthly_limit_brl: 90 }]), turn([]));
    expect(await ask(ana)).toMatchObject({ text: expect.stringContaining('só passa a valer se você confirmar'), last: { type: 'done', outcome: 'complete' } });
    // Sem cartão nem texto, não há resposta.
    fake.replies(callTools(['propose_budget', { category: 'Alimentação', monthly_limit_brl: 0 }]), turn([]));
    expect((await ask(ana)).last).toMatchObject({ type: 'error', code: 'empty' });
  });

  it('nenhuma conversa escreve nos dados da pessoa', async () => {
    const tables = ['transaction', 'budget', 'account', 'debt', 'recurringTransaction', 'goal', 'categoryRule', 'notification', 'user'];
    const dump = async () => JSON.stringify(await Promise.all(tables.map(table => prisma[table].findMany())));
    const before = await dump();
    fake.replies(callTools(['get_month_summary', {}], ['propose_budget', { category: 'Lazer', monthly_limit_brl: 10 }], ['create_budget', { category: 'Lazer' }], ['delete_transaction', { id: 1 }]), say('Ok.'));
    await ask(ana);
    expect(toolResults(1).map(r => Boolean(r.is_error))).toEqual([false, false, true, true]);
    expect(await dump()).toBe(before);
  });
});

describe('limites do laço', () => {
  it('para depois de 6 chamadas, e a última vai sem ferramentas', async () => {
    const reply = (res, body) => (body.tool_choice.type === 'none' ? say('Com o que já vi: ok.') : callTools(['get_budgets', {}]))(res, body);
    fake.replies(reply);
    const res = await ask(ana);
    expect(fake.requests.map(r => r.body.tool_choice.type)).toEqual(['auto', 'auto', 'auto', 'auto', 'auto', 'none']);
    expect(res).toMatchObject({ text: 'Com o que já vi: ok.', last: { type: 'done', outcome: 'complete' } });
  });

  it('se o modelo insistir em ferramentas mesmo assim, termina com erro em vez de continuar', async () => {
    fake.replies(callTools(['get_budgets', {}]));
    expect((await ask(ana)).last).toMatchObject({ type: 'error', code: 'empty' });
    expect(fake.requests).toHaveLength(6);
  });

  it('no máximo 12 consultas: as demais voltam como erro, e a próxima chamada é a última', async () => {
    fake.replies(callTools(...Array(15).fill(['get_budgets', {}])), say('Ok.'));
    await ask(ana);
    expect(toolResults(1).filter(r => r.is_error)).toHaveLength(3);
    expect(fake.requests[1].body.tool_choice.type).toBe('none');
  });

  it('perto do teto de tokens da pergunta, a próxima chamada é a última e mais curta', async () => {
    fake.replies(turn([toolUse('get_budgets')], 'tool_use', { outputTokens: 7000 }), turn([toolUse('get_budgets')], 'tool_use', { outputTokens: 6500 }), say('Ok.'));
    await ask(ana);
    expect(fake.requests.map(r => [r.body.tool_choice.type, r.body.max_tokens])).toEqual([['auto', 8000], ['auto', 8000], ['none', 6500]]);
  });

  it('resposta cortada por tamanho: avisa, e a ferramenta pela metade não roda', async () => {
    fake.replies(turn([{ type: 'text', text: 'Vou propor' }, toolUse('propose_budget', { category: 'Lazer', monthly_limit_brl: 1 })], 'max_tokens'));
    const res = await ask(ana);
    expect(res).toMatchObject({ text: 'Vou propor', last: { type: 'done', outcome: 'truncated' } });
    expect(res.types).not.toContain('proposal');
  });

  it('argumento inválido volta ao modelo como erro, que tenta de novo', async () => {
    fake.replies(callTools(['get_month_summary', { month: 'dezembro' }]), callTools(['get_month_summary', {}]), say('Ok.'));
    expect((await ask(ana)).last.type).toBe('done');
    expect(toolResults(1)[0]).toMatchObject({ is_error: true, content: expect.stringContaining('AAAA-MM') });
    expect(toolResults(2).at(-1).is_error).toBeUndefined();
  });

  it('separa em parágrafos o texto de voltas diferentes', async () => {
    fake.replies(turn([{ type: 'text', text: 'Vou olhar.' }, toolUse('get_budgets')], 'tool_use'), say('Pronto.'));
    expect((await ask(ana)).text).toBe('Vou olhar.\n\nPronto.');
  });
});

describe('recusa, erros e tempo esgotado', () => {
  it('recusa: explica, sem rodar ferramenta nem dizer que terminou bem', async () => {
    fake.replies(turn([toolUse('propose_budget', { category: 'Lazer', monthly_limit_brl: 1 })], 'refusal'));
    const res = await ask(ana);
    expect(res.last).toMatchObject({ type: 'error', code: 'refusal' });
    expect(res.types).toEqual(['error']);
  });

  it('modelo reserva no meio do turno: devolve à API só o que ela aceita de volta', async () => {
    const { continuationContent } = await import('./server/lib/assistantChat.js');
    const blocks = [{ type: 'thinking', thinking: '' }, { type: 'text', text: 'a' }, { type: 'tool_use', id: '1' }, { type: 'fallback' }, { type: 'thinking', thinking: '' }, { type: 'tool_use', id: '2' }];
    expect(continuationContent(blocks)).toEqual([blocks[1], blocks[3], blocks[4], blocks[5]]);
    // Sem troca de modelo, o turno volta inteiro.
    expect(continuationContent(blocks.slice(0, 3))).toEqual(blocks.slice(0, 3));
  });

  it.each([
    [401, 'authentication_error', undefined, 'key'], [403, 'permission_error', undefined, 'key'], [402, 'billing_error', undefined, 'billing'],
    [404, 'not_found_error', undefined, 'model'], [400, 'invalid_request_error', undefined, 'rejected'], [413, 'request_too_large', undefined, 'rejected'],
    [408, 'timeout_error', undefined, 'timeout'], [429, 'rate_limit_error', undefined, 'busy'],
    [429, 'rate_limit_error', { error_code: 'enforced_spend_limit_reached' }, 'billing'], [500, 'api_error', undefined, 'unavailable'], [529, 'overloaded_error', undefined, 'unavailable'],
  ])('erro %i %s: mensagem em português, sem o detalhe da API', async (status, type, details, code) => {
    fake.replies(httpError(status, type, details));
    const res = await ask(ana);
    expect(res.last).toMatchObject({ type: 'error', code });
    expect(JSON.stringify([res.events, ...errorLog.mock.calls])).not.toMatch(/mensagem interna|sk-ant/);
  });

  it.each([
    ['conexão que cai', dropAfter('Você gastou R$ 12')], ['erro avisado pela API', errorAfter('Você gastou R$ 12', 'overloaded_error')],
    ['argumento ilegível', turn([{ type: 'text', text: 'Você' }, { ...toolUse('get_budgets'), json: '}{' }], 'tool_use')],
  ])('falha no meio da resposta (%s): refaz a chamada e troca o texto que ficou pela metade', async (_, failure) => {
    fake.replies(callTools(['get_budgets', {}]), failure, say('Você gastou R$ 123,45.'));
    const res = await ask(ana);
    expect(res.events).toContainEqual({ type: 'replace', text: '' });
    expect(res).toMatchObject({ text: 'Você gastou R$ 123,45.', last: { type: 'done', outcome: 'complete' } });
    // A mesma chamada de novo: a ferramenta já respondida não roda outra vez.
    expect(fake.requests[2].body).toEqual(fake.requests[1].body);
  });

  it.each([
    [dropAfter('Você'), 'network'], [errorAfter('Você', 'overloaded_error'), 'unavailable'],
  ])('se continuar falhando, desiste: no máximo 2 chamadas refeitas por pergunta', async (failure, code) => {
    fake.replies(failure);
    expect((await ask(ana)).last).toMatchObject({ type: 'error', code });
    expect(fake.requests).toHaveLength(3);
    // O limite é da pergunta, e não de cada volta.
    fake.replies(failure, callTools(['get_budgets', {}]), failure, callTools(['get_budgets', {}]), failure, say('Tarde demais.'));
    expect((await ask(ana)).last).toMatchObject({ type: 'error', code });
    expect(fake.requests).toHaveLength(5);
  });

  it('tempo esgotado: encerra a chamada e avisa', async () => {
    const { totalMs } = limits;
    limits.totalMs = 300;
    const closed = new Promise(resolve => fake.replies(hang('Pensando', resolve)));
    try {
      expect((await ask(ana)).last).toMatchObject({ type: 'error', code: 'timeout' });
      await closed;
    } finally {
      limits.totalMs = totalMs;
    }
  });

  it('a pessoa parou ou fechou a página: a chamada à API é cancelada, para não pagar o resto', async () => {
    const closed = new Promise(resolve => fake.replies(hang('Começando', resolve)));
    const stop = new AbortController();
    const res = await fetch(`http://127.0.0.1:${app.address().port}/api/assistant/chat`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ana.token}` }, body: JSON.stringify(question()), signal: stop.signal,
    });
    await res.body.getReader().read();
    stop.abort();
    await closed;
    expect(fake.requests).toHaveLength(1);
  });
});

describe('limite de uso', () => {
  it('conta por pessoa, no banco, e pedido inválido não gasta a cota', async () => {
    await prisma.rateLimit.deleteMany({ where: { key: { startsWith: 'assistant:' } } });
    process.env.ASSISTANT_RATE_LIMIT = '2';
    await ask(ana, { consent: true, messages: [] });
    await ask(ana, { ...question(), consent: false });
    expect((await ask(ana)).status).toBe(200);
    expect((await ask(ana)).status).toBe(200);
    const blocked = await ask(ana);
    expect(blocked).toMatchObject({ status: 429, json: { code: 'RATE_LIMITED' } });
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(800);
    expect(fake.requests).toHaveLength(2);
    expect((await ask(bia)).status).toBe(200);

    const key = `assistant:${ana.id}`;
    expect(await prisma.rateLimit.findUnique({ where: { key } })).toMatchObject({ count: 3 });
    // Passada a janela, recomeça.
    await prisma.rateLimit.update({ where: { key }, data: { lastRequest: Date.now() - 16 * 60 * 1000 } });
    expect((await ask(ana)).status).toBe(200);
    expect(await prisma.rateLimit.findUnique({ where: { key } })).toMatchObject({ count: 1 });
  });

  it('pedidos ao mesmo tempo contam cada um', async () => {
    const { DatabaseRateLimitStore } = await import('./server/lib/rateLimitStore.js');
    const store = new DatabaseRateLimitStore({ prisma, prefix: 'teste' });
    store.init({ windowMs: 60_000 });
    await store.increment('a');
    await Promise.all(Array.from({ length: 5 }, () => store.increment('a')));
    expect((await store.increment('a')).totalHits).toBe(7);
    await store.decrement('a');
    expect((await store.increment('a')).totalHits).toBe(7);
    await store.resetKey('a');
    expect((await store.increment('a')).totalHits).toBe(1);
  });
});
