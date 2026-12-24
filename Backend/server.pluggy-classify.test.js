// @vitest-environment node
// Tipo de cada lançamento da Pluggy (PIX, débito, crédito à vista, parcelado, PIX no crédito), correção do que já
// foi importado, período lido e o mesmo gasto que chega mais de uma vez. A Pluggy é um cliente de mentira.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { createTestApp } from './test/backend-test-utils.js';
import { SYNC_VERSION, classifyPluggyTransaction as classify, mergePaymentType as merge, pluggyLocalDate as localDate } from './server/lib/pluggyClassify.js';

const pluggy = vi.hoisted(() => ({
  fetchItem: vi.fn(), fetchAccounts: vi.fn(), fetchAllTransactions: vi.fn(), fetchCreditCardBills: vi.fn(),
}));
vi.mock('pluggy-sdk', () => ({ PluggyClient: class { constructor() { return pluggy; } } }));

const BANK = { id: 'conta', type: 'BANK', subtype: 'CHECKING_ACCOUNT', name: 'Conta', marketingName: null, balance: 10, currencyCode: 'BRL' };
const CARD = { ...BANK, id: 'cartao', type: 'CREDIT', subtype: 'CREDIT_CARD', name: 'Cartão' };
const FUNDING = 'Valor adicionado na conta por cartão de crédito|valor adicionado para Pix no Crédito';

const iso = date => date.toISOString().slice(0, 10);
/** Dia `day` do mês atual deslocado em `months`. Datas relativas: a sincronização só lê a partir do mês anterior. */
const day = (months, dayOfMonth) => {
  const now = new Date();
  return iso(new Date(Date.UTC(now.getFullYear(), now.getMonth() + months, dayOfMonth)));
};
let seq = 0;
/** Lançamento como a Pluggy manda: na conta, saída negativa; no cartão, compra positiva. */
const tx = (description, amount, date, extra = {}) => ({
  id: `p${String(++seq).padStart(4, '0')}`, description, amount, date: new Date(`${date}T03:00:00Z`), category: null, status: 'POSTED', ...extra,
});

describe('classifyPluggyTransaction', () => {
  it.each([
    ['PIX pelo tipo da operação', { description: 'Transferência enviada|Ana', amount: -5, operationType: 'PIX' }, 'pix'],
    ['PIX pelo método de pagamento', { description: 'Transferência recebida|Ana', amount: 5, paymentData: { paymentMethod: 'PIX' } }, 'pix'],
    ['PIX pela categoria', { description: 'Ana', amount: -5, category: 'Transfer - PIX' }, 'pix'],
    ['PIX pela descrição', { description: 'Transferência enviada pelo Pix|Ana', amount: -5 }, 'pix'],
    ['compra no débito', { description: 'Compra no débito|Mercado', amount: -5, operationType: 'CARTAO' }, 'debit'],
    ['compra no débito numa loja com Pix no nome', { description: 'Compra no débito|Pix Modas', amount: -5 }, 'debit'],
    ['tarifa de PIX não é PIX', { description: 'Tarifa Pix recebido', amount: -5, operationType: 'TARIFA_SERVICOS_AVULSOS' }, 'debit'],
    ['transferência no mesmo banco, com Pix no texto', { description: 'Pix enviado', amount: -5, operationType: 'TRANSFERENCIA_MESMA_INSTITUICAO' }, 'pix'],
    ['boleto', { description: 'Pagamento de boleto', amount: -5, operationType: 'BOLETO' }, 'debit'],
    ['limite do cartão liberado para um PIX não é PIX recebido', { description: FUNDING, amount: 5 }, 'debit'],
  ])('conta: %s', (_, entry, expected) => {
    expect(classify(entry, 'checking')).toMatchObject({ paymentType: expected, installmentNumber: null, totalInstallments: null });
  });

  it.each([
    ['à vista', { description: 'Loja', amount: 5, creditCardMetadata: null }, 'credit', null, null],
    ['1 de 1 é à vista', { description: 'Loja', amount: 5, creditCardMetadata: { installmentNumber: 1, totalInstallments: 1 } }, 'credit', null, null],
    ['parcelada pelo dado do banco, sem "n/N" no nome', { description: 'Loja', amount: 5, creditCardMetadata: { installmentNumber: 3, totalInstallments: 10 } }, 'credit', 3, 10],
    ['parcelada pelo sufixo do nome', { description: 'Loja - Parcela 3/10', amount: 5, creditCardMetadata: {} }, 'credit', 3, 10],
    ['data no fim do nome não é parcela', { description: 'Loja 25/12', amount: 5 }, 'credit', null, null],
    ['PIX no crédito à vista', { description: 'Pix Ana Souza', amount: 5 }, 'pix_credit', null, null],
    ['PIX no crédito parcelado', { description: 'Pix Ana Souza 02/10', amount: 5 }, 'pix_credit', 2, 10],
  ])('cartão: %s', (_, entry, paymentType, installmentNumber, totalInstallments) => {
    expect(classify(entry, 'credit')).toMatchObject({ paymentType, installmentNumber, totalInstallments });
  });

  it('sem evidência do banco, o tipo gravado fica; com evidência, vale o do banco', () => {
    const unsure = classify({ description: 'Transferência enviada|Ana', amount: -5 }, 'checking');
    expect(merge('pix', unsure, 'checking')).toBe('pix');
    expect(merge('debit', classify({ description: 'Ana', amount: -5, operationType: 'PIX' }, 'checking'), 'checking')).toBe('pix');
    expect(merge('pix_credit', classify({ description: 'Ana', amount: 5 }, 'credit'), 'credit')).toBe('pix_credit');
    expect(merge('debit', classify({ description: 'Ana', amount: 5 }, 'credit'), 'credit')).toBe('credit');
  });

  it('a data é a do Brasil: compra às 22h30 do dia 31 não vai para o mês seguinte', () => {
    expect(localDate(new Date('2026-11-01T01:30:00Z'))).toBe('2026-10-31');
    expect(localDate(new Date('2026-10-31T03:00:00Z'))).toBe('2026-10-31');
    expect(localDate(new Date('2026-11-01T00:00:00Z'))).toBe('2026-11-01'); // só data, sem hora
  });
});

describe('sincronização: o que é gravado', () => {
  let app;
  let cleanup;
  let prisma;
  let token;
  let userId;
  let syncWindowStart;
  const auth = () => ({ Authorization: `Bearer ${token}` });

  /** Sincroniza com a Pluggy devolvendo estes lançamentos, já filtrados pela data pedida, como a API faz. */
  async function sync({ bank = [], card = [] }) {
    pluggy.fetchAllTransactions.mockImplementation(async (accountId, { dateFrom }) =>
      (accountId === 'conta' ? bank : card).filter(entry => iso(entry.date) >= dateFrom));
    const res = await request(app).post('/api/pluggy/sync/item').set(auth());
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body;
  }
  const row = pluggyId => prisma.transaction.findUnique({ where: { userId_pluggyId: { userId, pluggyId } } });
  const setItem = data => prisma.pluggyItem.updateMany({ where: { userId }, data });
  const accountId = async pluggyId => (await prisma.account.findFirst({ where: { pluggyId } })).id;
  /** Receitas e despesas como o app soma: fora as transferências próprias e o pagamento de fatura. */
  async function totals() {
    const { OWN_TRANSFER_CATEGORIES } = await import('./server.js');
    const rows = (await prisma.transaction.findMany()).filter(t => !OWN_TRANSFER_CATEGORIES.includes(t.category));
    const sum = list => list.reduce((s, t) => s + t.amount, 0);
    return { income: sum(rows.filter(t => t.amount > 0)), expense: -sum(rows.filter(t => t.amount < 0)) };
  }

  beforeAll(async () => {
    ({ app, cleanup } = await createTestApp('pluggy_classify'));
    ({ prisma } = await import('./server.js'));
    ({ syncWindowStart } = await import('./server/lib/pluggyTransactions.js'));
    process.env.PLUGGY_CLIENT_ID = 'test-client';
    process.env.PLUGGY_CLIENT_SECRET = 'test-secret';
    const res = await request(app).post('/api/auth/sign-up/email').send({ name: 'a', email: 'a@classify.test', password: 'senha123' });
    token = res.body.token;
    userId = res.body.user.id;
  });
  afterAll(() => cleanup());

  beforeEach(async () => {
    vi.resetAllMocks();
    pluggy.fetchItem.mockResolvedValue({ id: 'item', status: 'UPDATED', connector: { name: 'Banco' }, clientUserId: null });
    pluggy.fetchAccounts.mockResolvedValue({ results: [BANK, CARD] });
    pluggy.fetchCreditCardBills.mockResolvedValue({ results: [] });
    await prisma.transaction.deleteMany();
    await prisma.account.deleteMany();
    await prisma.pluggyItem.deleteMany();
    await prisma.categoryRule.deleteMany();
    await prisma.pluggyItem.create({ data: { userId, pluggyId: 'item', providerName: 'Banco', status: 'UPDATED' } });
  });

  it('cada tipo de lançamento entra com a forma de pagamento e a parcela certas', async () => {
    const d = day(-1, 10);
    const bank = [
      tx('Transferência enviada|Ana', -10, d, { operationType: 'PIX' }), tx('Transferência recebida|Ana', 20, d, { operationType: 'PIX' }),
      tx('Compra no débito|Mercado', -30, d),
    ];
    const card = [
      tx('Loja', 40, d), tx('Loja de móveis', 50, d, { creditCardMetadata: { installmentNumber: 1, totalInstallments: 3 } }),
      tx('Loja de móveis', 50, day(1, 10), { status: 'PENDING', creditCardMetadata: { installmentNumber: 2, totalInstallments: 3 } }),
      tx('Pix Ana Souza', 60, d), tx('Estorno Loja', -15, d),
    ];
    await sync({ bank, card });
    const saved = async list => Promise.all(list.map(async t => {
      const r = await row(t.id);
      return [r.paymentType, r.amount, r.installmentNumber, r.totalInstallments];
    }));
    expect(await saved(bank)).toEqual([['pix', -1000, null, null], ['pix', 2000, null, null], ['debit', -3000, null, null]]);
    expect(await saved(card)).toEqual([
      ['credit', -4000, null, null], ['credit', -5000, 1, 3], ['credit', -5000, 2, 3], ['pix_credit', -6000, null, null], ['credit', 1500, null, null],
    ]);
  });

  it('pagamento de fatura no extrato do cartão não vira receita, também pelo tipo do banco e como "com saldo"', async () => {
    const d = day(-1, 10);
    await sync({
      bank: [tx('Pagamento de fatura', -100, d, { category: 'Transfers' })],
      card: [tx('Pagamento com saldo', -100, d), tx('Qualquer texto', -100, d, { operationType: 'PAGAMENTO_FATURA' }), tx('Loja', 100, d)],
    });
    expect(await prisma.transaction.count()).toBe(2);
    expect(await totals()).toEqual({ income: 0, expense: 10000 });
  });

  it('PIX agendado na conta só entra quando acontece; parcela futura do cartão entra', async () => {
    await sync({
      bank: [tx('Pix agendado', -10, day(1, 10), { status: 'PENDING' })],
      card: [tx('Loja 2/2', 10, day(1, 10), { status: 'PENDING' })],
    });
    expect((await prisma.transaction.findMany()).map(t => t.name)).toEqual(['Loja 2/2']);
  });

  describe('PIX no crédito: um gasto, três lançamentos', () => {
    const d = day(-1, 10);
    const legs = () => [
      tx(FUNDING, 100, d, { category: 'Same person transfer' }),
      tx('Transferência enviada|Ana Souza', -100, d, { category: 'Services' }),
    ];

    it('à vista: conta uma vez só, pela cobrança do cartão', async () => {
      const bank = legs();
      const card = [tx('Ana Souza', 111, d, { category: 'Transfers' })];
      await sync({ bank, card });
      expect(await totals()).toEqual({ income: 0, expense: 11100 });
      expect(await row(bank[1].id)).toMatchObject({ paymentType: 'pix', category: 'Transferência entre contas' });
      // A cobrança dizia só "Transferências": herda a categoria do PIX, que é a do gasto.
      expect(await row(card[0].id)).toMatchObject({ paymentType: 'pix_credit', category: 'Serviços', totalInstallments: null });
    });

    it('parcelado sem "n/N": as parcelas são reconhecidas pela série que fecha com o valor do PIX', async () => {
      const card = [d, day(1, 5), day(2, 5), day(3, 5)].map(date => tx('Ana Souza', 33, date, { category: 'Transfers' }));
      // Outra compra no mesmo dia, de outro lugar, não é confundida com a cobrança.
      const other = tx('Padaria', 105, d);
      await sync({ bank: legs(), card: [...card, other] });
      const rows = await Promise.all(card.map(t => row(t.id)));
      expect(rows.map(r => [r.paymentType, r.installmentNumber, r.totalInstallments]))
        .toEqual([1, 2, 3, 4].map(n => ['pix_credit', n, 4]));
      expect((await row(other.id)).paymentType).toBe('credit');
      expect(await totals()).toEqual({ income: 0, expense: 4 * 3300 + 10500 });
    });

    it.each([[false], [true]])('dois no mesmo dia para a mesma pessoa: cada um com a sua cobrança (cartão em outra ordem: %s)', async reversed => {
      const bank = [...legs(), tx(FUNDING, 127, d), tx('Transferência enviada|Ana Souza', -127, d)];
      const series = amount => [d, day(1, 5), day(2, 5), day(3, 5)].map(date => tx('Ana Souza', amount, date));
      const card = (reversed ? [42.3, 33.4] : [33.4, 42.3]).flatMap(series);
      await sync({ bank, card });
      for (const t of card) expect(await row(t.id)).toMatchObject({ paymentType: 'pix_credit', totalInstallments: 4 });
      expect(await totals()).toEqual({ income: 0, expense: 4 * 3340 + 4 * 4230 });
    });

    it('no cartão, o mesmo texto é a cobrança: conta como gasto', async () => {
      const charge = tx(FUNDING, 111, d);
      await sync({ card: [charge] });
      expect(await row(charge.id)).toMatchObject({ amount: -11100, category: 'Outros' });
      expect(await totals()).toEqual({ income: 0, expense: 11100 });
    });

    it('PIX à vista igual todo mês para a mesma pessoa não vira compra parcelada', async () => {
      const months = [-1, 0].map(m => day(m, 1));
      const bank = months.flatMap(date => [tx(FUNDING, 100, date), tx('Transferência enviada|Ana Souza', -100, date)]);
      const card = months.map(date => tx('Ana Souza', 111, date));
      await sync({ bank, card });
      for (const t of card) expect(await row(t.id)).toMatchObject({ paymentType: 'pix_credit', totalInstallments: null });
      expect(await totals()).toEqual({ income: 0, expense: 22200 });
    });

    it('a cobrança de outra pessoa não serve: o PIX sem cobrança continua como despesa', async () => {
      const bank = legs();
      await sync({ bank, card: [tx('Pix Bruno Lima', 112, d)] });
      expect((await row(bank[1].id)).category).toBe('Serviços');
      expect(await totals()).toEqual({ income: 0, expense: 10000 + 11200 });
    });

    it('cobrança que só diz "Pix no crédito", sem nome, serve pelo dia e pelo valor', async () => {
      const bank = legs();
      await sync({ bank, card: [tx('Pix no crédito', 112, d)] });
      expect(await totals()).toEqual({ income: 0, expense: 11200 });
    });

    it('conta que chega depois do cartão: todas as parcelas já importadas viram PIX no crédito', async () => {
      const card = [d, day(1, 5), day(2, 5)].map((date, i) =>
        tx('Ana Souza', 40, date, { creditCardMetadata: { installmentNumber: i + 1, totalInstallments: 3 } }));
      await sync({ card });
      expect((await row(card[2].id)).paymentType).toBe('credit');
      await sync({ bank: legs(), card });
      for (const t of card) expect((await row(t.id)).paymentType).toBe('pix_credit');
    });

    it('sem a cobrança no cartão, o PIX continua como despesa — e a entrada do limite não é receita', async () => {
      await sync({ bank: legs(), card: [tx('Padaria', 105, d)] });
      expect(await totals()).toEqual({ income: 0, expense: 10000 + 10500 });
    });

    it('a cobrança que chega depois completa o grupo; a parcela seguinte segue como PIX no crédito', async () => {
      const bank = legs();
      await sync({ bank });
      expect(await totals()).toEqual({ income: 0, expense: 10000 });
      const first = tx('Ana Souza', 55, d, { creditCardMetadata: { installmentNumber: 1, totalInstallments: 2 } });
      await sync({ bank, card: [first] });
      expect(await totals()).toEqual({ income: 0, expense: 5500 });
      const second = tx('Ana Souza', 55, day(0, 5), { creditCardMetadata: { installmentNumber: 2, totalInstallments: 2 } });
      await sync({ bank, card: [first, second] });
      expect((await row(second.id)).paymentType).toBe('pix_credit');
    });

    it('a categoria que o usuário escolher depois não é desfeita pela próxima sincronização', async () => {
      const bank = legs();
      const card = [tx('Ana Souza', 111, d)];
      await sync({ bank, card });
      const { id } = await row(bank[1].id);
      await prisma.transaction.update({ where: { id }, data: { category: 'Serviços' } }); // a mesma que a Pluggy dá
      await sync({ bank, card });
      expect((await row(bank[1].id)).category).toBe('Serviços');
    });

    it('cobrança com categoria própria fica com ela; a parcela que chega depois segue a da primeira', async () => {
      const parcel = (n, date, category) => tx('Ana Souza', 55, date, { category, creditCardMetadata: { installmentNumber: n, totalInstallments: 2 } });
      const bank = legs();
      const own = parcel(1, d, 'Groceries');
      await sync({ bank, card: [own] });
      expect((await row(own.id)).category).toBe('Supermercado');
      const next = parcel(2, day(0, 5), 'Transfers');
      await sync({ bank, card: [own, next] });
      expect((await row(next.id)).category).toBe('Supermercado');
    });

    it('com regra do usuário para o PIX, o gasto conta uma vez, com a categoria da regra', async () => {
      await prisma.categoryRule.create({ data: { userId, match: 'Transferência enviada|Ana', category: 'Moradia' } });
      const bank = legs();
      const card = [tx('Ana Souza', 111, d, { category: 'Groceries' })];
      await sync({ bank, card });
      expect((await row(bank[1].id)).category).toBe('Transferência entre contas');
      expect((await row(card[0].id)).category).toBe('Moradia');
      expect(await totals()).toEqual({ income: 0, expense: 11100 });
    });

    it('regra aplicada às já gravadas muda a cobrança, e não traz o PIX de volta para os totais', async () => {
      const bank = legs();
      const card = [tx('Ana Souza', 111, d)];
      const other = tx('Transferência enviada|Ana Souza', -70, day(-1, 20), { category: 'Same person transfer' });
      await sync({ bank: [...bank, other], card });
      const res = await request(app).post('/api/category-rules').set(auth()).send({ match: 'Ana Souza', category: 'Lazer', applyToExisting: true });
      expect(res.body.updated).toBe(2);
      expect((await row(card[0].id)).category).toBe('Lazer');
      expect((await row(other.id)).category).toBe('Lazer'); // transferência comum: a regra vale
      expect(await totals()).toEqual({ income: 0, expense: 11100 + 7000 });
    });
  });

  describe('fatura do cartão', () => {
    const month = months => day(months, 1).slice(0, 7);
    const bills = [
      { id: 'fechada', dueDate: `${day(-1, 19)}T00:00:00.000Z`, billClosingDate: `${day(-1, 12)}T00:00:00.000Z`, totalAmount: 100 },
      { id: 'anterior', dueDate: `${day(-2, 19)}T00:00:00.000Z`, billClosingDate: `${day(-2, 12)}T00:00:00.000Z`, totalAmount: 50 },
    ];
    const meta = creditCardMetadata => ({ creditCardMetadata });

    it('o mês é o do vencimento: o da fatura fechada ou o previsto pelo banco; sem os dois, nulo — nunca pela data', async () => {
      const { pluggyBillMonthReader } = await import('./server/lib/pluggyHelpers.js');
      const read = pluggyBillMonthReader([], [{ id: 'f', dueDate: new Date('2026-10-19T00:00:00Z') }, { id: 'sem-data' }]);
      expect(read(meta({ billId: 'f', billForecastDate: '2026-11' }))).toBe('2026-10');
      expect(read(meta({ billForecastDate: '2026-11' }))).toBe('2026-11');
      expect(read(meta({ billForecastDate: '2026-5' }))).toBe('2026-05'); // o padrão aceita mês com um dígito
      expect(read(meta({ billId: 'desconhecida' }))).toBeNull();
      expect(read(meta({ billId: 'sem-data' }))).toBeNull();
      expect(read(meta({}))).toBeNull();
      expect(read({ date: new Date('2026-10-10T03:00:00Z') })).toBeNull();
    });

    it('banco cuja previsão é o mês do fechamento: os lançamentos com os dois dados mostram, e a previsão é corrigida', async () => {
      const { pluggyBillMonthReader } = await import('./server/lib/pluggyHelpers.js');
      const dueOn5th = [{ id: 'f', dueDate: '2026-12-05T00:00:00.000Z' }]; // fecha em novembro
      const inBill = meta({ billId: 'f', billForecastDate: '2026-11' });
      const read = pluggyBillMonthReader([inBill, inBill, meta({ billId: 'f', billForecastDate: '2026-12' })], dueOn5th);
      expect(read(meta({ billForecastDate: '2026-12' }))).toBe('2027-01');
      expect(read(inBill)).toBe('2026-12');
    });

    it('é gravado em compra, parcela futura, estorno e fatura parcelada; conta corrente e cartão sem o dado ficam nulos', async () => {
      pluggy.fetchCreditCardBills.mockResolvedValue({ results: bills });
      const card = [
        tx('Loja', 10, day(-1, 5), meta({ billId: 'fechada' })), tx('Loja B', 20, day(-1, 20), meta({ billForecastDate: month(0) })),
        tx('Loja C', 30, day(2, 12), { status: 'PENDING', ...meta({ billForecastDate: month(2), installmentNumber: 3, totalInstallments: 3 }) }),
        tx('Estorno Loja D', -5, day(-1, 20), meta({ billForecastDate: month(0) })),
        tx('Parcelamento de fatura', 250.4, day(-1, 23), { category: 'Credit card payment', ...meta({ billForecastDate: month(0) }) }),
        tx('Loja E', 40, day(-1, 20)),
      ];
      const bank = [tx('Compra no débito|Mercado', -30, day(-1, 20))];
      await sync({ bank, card });
      const months = await Promise.all([...card, ...bank].map(async t => (await row(t.id)).billMonth));
      expect(months).toEqual([month(-1), month(0), month(2), month(0), month(0), null, null]);
      // A fatura parcelada é cobrança, mas não gasto novo: as compras já contaram.
      expect(await row(card[4].id)).toMatchObject({ category: 'Pagamento de fatura', amount: -25040 });
    });

    it('preenche nas já importadas, muda quando o banco muda e não se perde quando as faturas não vêm', async () => {
      const purchase = tx('Loja', 10, day(-1, 5), meta({ billForecastDate: month(-1) }));
      await sync({ card: [purchase] });
      await prisma.transaction.updateMany({ data: { billMonth: null } });
      await setItem({ syncVersion: 0 });
      await sync({ card: [purchase] });
      expect((await row(purchase.id)).billMonth).toBe(month(-1));

      pluggy.fetchCreditCardBills.mockResolvedValue({ results: [{ ...bills[0], dueDate: `${day(0, 19)}T00:00:00.000Z` }] });
      const billed = { ...purchase, ...meta({ billId: 'fechada' }) };
      await sync({ card: [billed] });
      expect((await row(purchase.id)).billMonth).toBe(month(0));

      vi.spyOn(console, 'error').mockImplementation(() => {});
      pluggy.fetchCreditCardBills.mockRejectedValue(new Error('fora do ar'));
      await sync({ card: [billed] });
      expect((await row(purchase.id)).billMonth).toBe(month(0));
    });

    it('dia de fechamento: vem da fatura ou da conta, só quando falta e só se fizer sentido com o vencimento', async () => {
      const closingDay = async () => (await prisma.account.findFirst({ where: { pluggyId: 'cartao' } })).closingDay;
      const withAccount = creditData => pluggy.fetchAccounts.mockResolvedValue({ results: [BANK, { ...CARD, creditData }] });

      withAccount({ balanceCloseDate: day(0, 20), balanceDueDate: day(0, 20) }); // repete o vencimento
      await sync({});
      expect(await closingDay()).toBeNull();
      withAccount({ balanceCloseDate: day(-1, 11), balanceDueDate: day(-1, 18) });
      await sync({});
      expect(await closingDay()).toBe(11);
      pluggy.fetchCreditCardBills.mockResolvedValue({ results: bills });
      await sync({});
      expect(await closingDay()).toBe(11); // já preenchido: fica
      await prisma.account.updateMany({ where: { pluggyId: 'cartao' }, data: { closingDay: null } });
      await sync({});
      expect(await closingDay()).toBe(12); // a da fatura vale sobre a da conta
    });
  });

  describe('entradas no cartão', () => {
    const d = day(-1, 10);

    it('pagamento com texto desconhecido é reconhecido pela saída igual da conta, no mesmo dia', async () => {
      const paid = tx('Pagamento de fatura', -150, d);
      const refund = tx('Estorno Loja', -150, d);
      const credit = tx('Lançamento a crédito', -150, d);
      const sameAmountLater = tx('Lançamento a crédito', -150, day(-1, 20));
      await sync({ bank: [paid], card: [refund, credit, sameAmountLater, tx('Loja', 400, day(-1, 5))] });
      expect((await row(refund.id)).category).toBe('Outros');
      expect((await row(credit.id)).category).toBe('Pagamento de fatura');
      expect((await row(sameAmountLater.id)).category).toBe('Outros');
      expect(await prisma.transaction.count()).toBe(5); // recategoriza, não apaga
    });

    it('estorno de compra vai para a categoria da compra, da mesma loja', async () => {
      const refund = tx('Estorno Loja Azul', -80, day(-1, 20), { category: 'Transfers' });
      const unnamed = tx('Estorno', -35, day(-1, 20), { category: 'Transfers' });
      const orphan = tx('Estorno Loja Verde', -80, day(-1, 20), { category: 'Transfers' });
      await sync({ card: [
        tx('Loja Azul', 80, d, { category: 'Clothing' }), tx('Posto', 80, d, { category: 'Gas stations' }),
        tx('Farmácia', 35, d, { category: 'Pharmacy' }), refund, unnamed, orphan,
      ] });
      const category = async name => (await prisma.transaction.findFirst({ where: { name } })).category;
      expect((await row(refund.id)).category).toBe(await category('Loja Azul'));
      expect((await row(unnamed.id)).category).toBe(await category('Farmácia'));
      expect((await row(orphan.id)).category).toBe('Transferências'); // sem a compra, fica como veio
      expect(await totals()).toEqual({ income: 8000 + 3500 + 8000, expense: 8000 + 8000 + 3500 });
    });

    it('estorno sem loja, com compras do mesmo valor em categorias diferentes: não escolhe', async () => {
      const refund = tx('Estorno', -80, day(-1, 20), { category: 'Transfers' });
      await sync({ card: [tx('Loja Azul', 80, d, { category: 'Clothing' }), tx('Posto', 80, d, { category: 'Gas stations' }), refund] });
      expect((await row(refund.id)).category).toBe('Transferências');
    });

    it('"Estorno de pagamento" que soma o valor dos PIX no crédito do dia não reduz o gasto', async () => {
      const bank = [100, 60].flatMap(v => [tx(FUNDING, v, d), tx('Transferência enviada|Ana Souza', -v, d)]);
      const pieces = [70, 30, 45, 15].map(v => tx('Estorno de pagamento', -v, d, { category: 'Transfers' }));
      const charges = [120, 72].map(v => tx('Ana Souza', v, d));
      await sync({ bank, card: [...charges, ...pieces] });
      for (const piece of pieces) expect((await row(piece.id)).category).toBe('Transferência entre contas');
      expect(await totals()).toEqual({ income: 0, expense: 19200 });
    });

    it('"Estorno de pagamento" que não soma o valor do PIX fica como estorno', async () => {
      const piece = tx('Estorno de pagamento', -70, d, { category: 'Transfers' });
      await sync({
        bank: [tx(FUNDING, 100, d), tx('Transferência enviada|Ana Souza', -100, d)], card: [tx('Ana Souza', 120, d), piece],
      });
      expect((await row(piece.id)).category).toBe('Transferências');
    });
  });

  describe('transações já importadas', () => {
    /** Como a versão anterior gravava: conta = débito, cartão = crédito, sem parcela. */
    async function importedBefore(entries, { months = 0 } = {}) {
      await sync({});
      await prisma.pluggyItem.updateMany({ where: { userId }, data: { syncVersion: 0, lastSyncAt: new Date(Date.UTC(new Date().getFullYear(), new Date().getMonth() - months, 15)) } });
      for (const [account, t, extra] of entries) {
        await prisma.transaction.create({
          data: {
            userId, accountId: await accountId(account), pluggyId: t.id, name: t.description, date: iso(t.date),
            amount: Math.round((account === 'cartao' ? -1 : 1) * t.amount * 100), paymentType: account === 'cartao' ? 'credit' : 'debit',
            category: 'Outros', ...extra,
          },
        });
      }
    }

    it('são corrigidas uma vez, até a mais antiga, sem mexer na categoria nem no nome mudados pelo usuário', async () => {
      const old = tx('Transferência enviada|Ana', -10, day(-5, 20), { operationType: 'PIX' });
      const payment = tx('Pagamento com saldo', -80, day(-5, 21));
      const parcel = tx('Loja', 30, day(-5, 22), { creditCardMetadata: { installmentNumber: 2, totalInstallments: 6 } });
      const missed = tx('Compra no débito|Mercado', -7, day(-5, 3)); // de antes do início da primeira sincronização
      await importedBefore([['conta', old, { category: 'Moradia', name: 'Aluguel' }], ['cartao', payment], ['cartao', parcel]]);

      await sync({ bank: [missed, old], card: [payment, parcel] });
      expect(await row(old.id)).toMatchObject({ paymentType: 'pix', category: 'Moradia', name: 'Aluguel' });
      expect(await row(payment.id)).toMatchObject({ category: 'Pagamento de fatura' });
      expect(await row(parcel.id)).toMatchObject({ paymentType: 'credit', installmentNumber: 2, totalInstallments: 6 });
      expect(await row(missed.id)).toMatchObject({ paymentType: 'debit' });
      expect((await prisma.pluggyItem.findFirst()).syncVersion).toBe(SYNC_VERSION);

      // Na seguinte, só a janela normal é lida.
      await sync({ bank: [missed, old], card: [payment, parcel] });
      expect(pluggy.fetchAllTransactions).toHaveBeenLastCalledWith('cartao', { dateFrom: day(-2, 1) });
    });

    it('data gravada em UTC volta para o dia do Brasil; a corrigida à mão fica', async () => {
      const night = day(-5, 1); // 22h30 do último dia do mês anterior, no Brasil
      const [stored, edited] = ['Farmácia', 'Padaria'].map(name => ({ ...tx(`Compra no débito|${name}`, -5, night), date: new Date(`${night}T01:30:00Z`) }));
      await importedBefore([['conta', stored], ['conta', edited, { date: day(-5, 9) }], ['conta', tx('Antiga', -1, day(-6, 9))]]);
      await sync({ bank: [stored, edited] });
      expect((await row(stored.id)).date).toBe(iso(new Date(new Date(`${night}T00:00:00Z`).getTime() - 86_400_000)));
      expect((await row(edited.id)).date).toBe(day(-5, 9));
    });

    it('um PIX no crédito antigo, contado duas vezes, passa a contar uma', async () => {
      const d = day(-3, 10);
      const [funding, payment] = [tx(FUNDING, 100, d), tx('Transferência enviada|Ana Souza', -100, d)];
      const charge = tx('Ana Souza', 111, d);
      await importedBefore([['conta', funding], ['conta', payment], ['cartao', charge]]);
      expect(await totals()).toEqual({ income: 10000, expense: 21100 });
      await sync({ bank: [funding, payment], card: [charge] });
      expect(await totals()).toEqual({ income: 0, expense: 11100 });
    });

    it('a que a Pluggy não devolve mais fica, classificada pela descrição', async () => {
      const lost = tx('Transferência enviada pelo Pix|Ana', -10, day(-3, 10));
      await importedBefore([['conta', lost]]);
      await sync({});
      expect(await row(lost.id)).toMatchObject({ paymentType: 'pix', amount: -1000 });
    });

    it('conexão com a classificação antiga sincroniza ao abrir o app, mesmo recente', async () => {
      await sync({});
      await setItem({ syncVersion: 0 });
      const res = await request(app).post('/api/pluggy/auto-sync').set(auth());
      expect(res.body.synced).toBe(1);
      expect((await request(app).post('/api/pluggy/auto-sync').set(auth())).body.synced).toBe(0);
    });
  });

  it('o tipo corrigido à mão fica quando o banco não diz qual é', async () => {
    const unsure = tx('Transferência enviada|Ana', -10, day(-1, 10));
    await sync({ bank: [unsure] });
    await prisma.transaction.updateMany({ where: { pluggyId: unsure.id }, data: { paymentType: 'pix' } });
    await sync({ bank: [unsure] });
    expect((await row(unsure.id)).paymentType).toBe('pix');
  });

  it('editar a transação na tela, que manda a linha inteira, não perde parcela nem fatura', async () => {
    const parcel = tx('Loja', 30, day(-1, 10), { creditCardMetadata: { installmentNumber: 2, totalInstallments: 6, billForecastDate: day(0, 1).slice(0, 7) } });
    const single = tx('Padaria', 5, day(-1, 10));
    await sync({ card: [parcel, single] });
    for (const t of [parcel, single]) {
      const saved = await row(t.id);
      const listed = (await request(app).get('/api/transactions').set(auth())).body.find(x => x.id === saved.id);
      expect((await request(app).put(`/api/transactions/${saved.id}`).set(auth()).send({ ...listed, category: 'Lazer' })).status).toBe(200);
      expect(await row(t.id)).toEqual({ ...saved, category: 'Lazer' });
    }
  });

  it('mais de mil lançamentos numa conta: entram uma vez, inclusive quando a sincronização relê tudo', async () => {
    const bank = Array.from({ length: 1200 }, (_, i) => tx(`Loja ${i}`, -1, day(-1, 1 + (i % 28))));
    expect((await sync({ bank })).message).toContain('1200 novas');
    await setItem({ syncVersion: 0 });
    expect((await sync({ bank })).message).toContain(' 0 novas');
    expect(await prisma.transaction.count()).toBe(1200);
  });

  it('transação que o usuário passou para outra conta não entra de novo', async () => {
    const bank = [tx('Mercado', -10, day(0, 1))];
    await sync({ bank });
    await prisma.transaction.updateMany({ data: { accountId: null } });
    expect((await sync({ bank })).message).toContain(' 0 novas');
  });

  describe('período lido', () => {
    it('começa no mês anterior ao da última sincronização, sem deixar buraco depois de uma pausa', () => {
      const now = new Date('2026-12-24T12:00:00Z');
      expect(syncWindowStart(null, now)).toBe('2026-11-01');
      expect(syncWindowStart(new Date('2026-12-23T12:00:00Z'), now)).toBe('2026-11-01');
      expect(syncWindowStart(new Date('2026-10-26T12:00:00Z'), now)).toBe('2026-09-01');
    });

    it('conexão refeita continua de onde a antiga parou', async () => {
      const lastSyncAt = new Date(Date.UTC(new Date().getFullYear(), new Date().getMonth() - 4, 15));
      await sync({});
      await setItem({ lastSyncAt, createdAt: lastSyncAt });
      await prisma.pluggyItem.create({ data: { userId, pluggyId: 'item-novo', providerName: 'Banco', status: 'UPDATED' } });
      pluggy.fetchAllTransactions.mockResolvedValue([]);
      const res = await request(app).post('/api/pluggy/sync/item-novo').set(auth());
      expect(res.status).toBe(200);
      expect(await prisma.pluggyItem.count()).toBe(1);
      expect(pluggy.fetchAllTransactions).toHaveBeenCalledWith('conta', { dateFrom: day(-5, 1) });
    });
  });

  describe('lançamento que volta com outro id', () => {
    it('é o mesmo: não entra duas vezes e mantém a categoria do usuário', async () => {
      const before = tx('Loja', 30, day(-1, 10));
      const future = tx('Loja grande 2/3', 50, day(1, 9), { status: 'PENDING' });
      await sync({ card: [before, future] });
      await prisma.transaction.updateMany({ where: { pluggyId: before.id }, data: { category: 'Lazer' } });
      const after = tx('Loja', 30, day(-1, 11));
      const billed = tx('Loja grande 2/3', 50, day(1, 21));
      await sync({ card: [after, billed] });
      expect(await prisma.transaction.count()).toBe(2);
      expect(await row(after.id)).toMatchObject({ category: 'Lazer', date: day(-1, 11) });
      expect((await row(billed.id)).date).toBe(day(1, 21));
    });

    it('duas compras iguais que a Pluggy ainda devolve são duas compras', async () => {
      const first = tx('Loja', 30, day(-1, 10));
      await sync({ card: [first] });
      await sync({ card: [first, tx('Loja', 30, day(-1, 10))] });
      expect(await prisma.transaction.count()).toBe(2);
    });

    it('com valor ou descrição diferentes, nada é juntado nem apagado', async () => {
      await sync({ card: [tx('Loja', 30, day(-1, 10))] });
      await sync({ card: [tx('Loja', 31, day(-1, 10)), tx('Outra loja', 30, day(-1, 10))] });
      expect(await prisma.transaction.count()).toBe(3);
    });
  });
});
