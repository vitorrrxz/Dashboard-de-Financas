import '../lib/env.js';
import express from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { requireAuth } from '../lib/auth.js';
import { answerQuestion, AssistantError, assistantConfigured, assistantModel, CHAT_LIMITS, createClient, toAssistantError } from '../lib/assistantChat.js';
import { loadSnapshot } from '../lib/assistantData.js';
import { createToolRunner } from '../lib/assistantTools.js';
import { addDaysISO, todayISO } from '../lib/dates.js';
import { getExchangeRates } from '../lib/exchangeRates.js';
import { validateBody } from '../lib/http.js';
import { prisma } from '../lib/prisma.js';
import { DatabaseRateLimitStore } from '../lib/rateLimitStore.js';

export const router = express.Router();

/** Tamanho da conversa aceita: a tela manda só o fim dela (ver `services/assistant.ts`, com os mesmos números). */
const MAX_MESSAGES = 20;
const MAX_QUESTION_CHARS = 2000;
const MAX_ANSWER_CHARS = 8000;
const MAX_TOTAL_CHARS = 40_000;
/** Enquanto o modelo pensa não sai texto: um sinal de vida evita que um proxy no caminho feche a conexão. */
const PING_MS = 15_000;

const chatSchema = z.object({
  today: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Data inválida.').optional(),
  messages: z.array(z.object({
    role: z.enum(['user', 'assistant'], { message: 'Mensagem inválida.' }),
    text: z.string({ error: 'Mensagem inválida.' }).trim().min(1, 'Escreva uma pergunta.'),
  })).min(1, 'Escreva uma pergunta.').max(MAX_MESSAGES, 'A conversa ficou longa demais. Comece uma nova.'),
}).superRefine(({ messages }, ctx) => {
  const issue = message => ctx.addIssue({ code: 'custom', message });
  // Pergunta e resposta alternadas, da primeira pergunta até a que vai ser respondida agora.
  if (messages.length % 2 === 0 || messages.some((m, i) => m.role !== (i % 2 === 0 ? 'user' : 'assistant'))) {
    issue('A conversa precisa alternar perguntas e respostas.');
  }
  if (messages.some(m => m.role === 'user' && m.text.length > MAX_QUESTION_CHARS)) {
    issue(`A pergunta pode ter até ${MAX_QUESTION_CHARS} caracteres.`);
  }
  if (messages.some(m => m.role === 'assistant' && m.text.length > MAX_ANSWER_CHARS)
    || messages.reduce((total, m) => total + m.text.length, 0) > MAX_TOTAL_CHARS) {
    issue('A conversa ficou longa demais. Comece uma nova.');
  }
});

function requireConfigured(req, res, next) {
  if (assistantConfigured()) return next();
  res.status(503).json({ error: 'O assistente ainda não foi configurado neste servidor.', code: 'ASSISTANT_NOT_CONFIGURED' });
}

// Antes do limite de uso, para um pedido inválido não gastar a cota da pessoa.
function readChat(req, res, next) {
  // A tela só libera a conversa depois do aceite; aqui é a garantia de que nada sai sem ele.
  if (req.body?.consent !== true) {
    return res.status(403).json({ error: 'Aceite o envio dos dados à Anthropic antes de usar o assistente.', code: 'CONSENT_REQUIRED' });
  }
  const validation = validateBody(chatSchema, req.body);
  if (!validation.ok) return res.status(400).json({ error: validation.message });
  req.chat = validation.data;
  next();
}

const chatLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: () => Number(process.env.ASSISTANT_RATE_LIMIT) || 20,
  // Por pessoa, e não por IP: a rota já exige sessão, e o custo é da conta de quem pergunta.
  keyGenerator: req => req.user.userId,
  store: new DatabaseRateLimitStore({ prisma, prefix: 'assistant' }),
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Você fez muitas perguntas em pouco tempo. Espere alguns minutos e tente de novo.', code: 'RATE_LIMITED' },
});

/**
 * "Hoje" no fuso da pessoa: na Vercel o relógio é UTC, e às 22h no Brasil já seria amanhã — no último dia do mês,
 * o assistente falaria de um mês e a tela de outro. Só vale se estiver a no máximo um dia da data do servidor.
 */
function personToday(claimed) {
  const server = todayISO();
  return claimed && claimed >= addDaysISO(server, -1) && claimed <= addDaysISO(server, 1) ? claimed : server;
}

// `configured` diz à tela se mostra a conversa ou como configurar. A chave nunca sai do servidor.
router.get('/status', requireAuth, (req, res) => {
  res.json({ configured: assistantConfigured(), model: assistantModel() });
});

/**
 * Responde uma pergunta. A resposta é uma linha de JSON por evento (NDJSON), à medida que acontecem:
 * `status`, `text`, `replace`, `proposal`, `ping` e, no fim, `done` ou `error`. Antes de começar, os erros saem
 * como em qualquer rota (status HTTP e `{ error, code }`).
 */
router.post('/chat', requireAuth, requireConfigured, readChat, chatLimiter, async (req, res) => {
  const { userId } = req.user;
  const today = personToday(req.chat.today);
  const model = assistantModel();

  const disconnected = new AbortController();
  const deadline = AbortSignal.timeout(CHAT_LIMITS.totalMs);
  const signal = AbortSignal.any([disconnected.signal, deadline]);
  // Quem fecha a página ou aperta Parar não paga o resto da resposta.
  res.on('close', () => disconnected.abort());

  res.status(200).set({
    'Content-Type': 'application/x-ndjson; charset=utf-8',
    'Cache-Control': 'no-store, no-transform',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();
  const emit = event => {
    if (!disconnected.signal.aborted) res.write(`${JSON.stringify(event)}\n`);
  };
  const ping = setInterval(() => emit({ type: 'ping' }), PING_MS);

  try {
    const runTool = createToolRunner({
      load: () => loadSnapshot({ prisma, userId, today, getRates: getExchangeRates }),
      emit,
      onError: error => console.error('Assistente: falha ao ler os dados.', error),
    });
    const { outcome, usage, rounds } = await answerQuestion({
      client: createClient(), model, history: req.chat.messages, today, runTool, emit, signal,
    });
    // Só contagens, para acompanhar o custo: nem pergunta, nem resposta, nem quem perguntou.
    console.log(`Assistente: ${model}, ${rounds} chamada(s), tokens: ${usage.input} de entrada, ${usage.cacheWrite} gravados e ${usage.cacheRead} lidos do cache, ${usage.output} de saída.`);
    emit({ type: 'done', outcome });
  } catch (error) {
    if (disconnected.signal.aborted) return;
    const known = deadline.aborted
      ? new AssistantError('timeout', 'A resposta demorou demais. Tente de novo ou faça uma pergunta mais curta.')
      : toAssistantError(error);
    // O corpo do erro da API não vai para o log: pode repetir trechos do pedido.
    if (known.code === 'internal') console.error('Assistente: erro inesperado.', error);
    else console.error(`Assistente: ${known.code}`, { status: error?.status, type: error?.type, requestId: error?.requestID });
    emit({ type: 'error', code: known.code, message: known.message });
  } finally {
    clearInterval(ping);
    res.end();
  }
});
