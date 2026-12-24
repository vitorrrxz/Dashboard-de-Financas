// Assistente — as contas. O modelo não soma nada: tudo o que ele cita sai pronto daqui, calculado em
// centavos sobre os dados de UM usuário (o da sessão). Este módulo devolve números; quem os transforma em
// texto para o modelo é `assistantTools.js`.
//
// As regras espelham as da tela, para o assistente nunca dizer um total diferente do que ela mostra:
// - entrou/saiu e a comparação com o mês anterior: `computeRealized` (Frontend/src/utils/realized.ts);
// - faturas do cartão e parcelas: `cardBills.js`; dívidas: utils/debts.ts;
// - assinaturas: utils/subscriptions.ts; orçamento: utils/budget.ts.
// Duplicadas, e não importadas, pelo motivo de sempre: backend e frontend não compartilham módulos. Um
// teste (server.assistant-data.test.js) confere as duas versões com os mesmos dados.
import { installmentOf, isCardTransaction, openPurchases, parseInstallment, unpaidCardBills } from './cardBills.js';
import { foldText } from './categorization.js';
import { addDaysISO, advanceOccurrence, dateInMonth, daysBetween, shiftMonthKey } from './dates.js';
import { BASE_CURRENCY } from './money.js';
import { isDebtPaid } from './notificationsCore.js';
import { OWN_TRANSFER_CATEGORIES } from './pluggyHelpers.js';

const MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;
/** O histórico cobre o mês inteiro se o primeiro lançamento é até este dia dele (mesmo valor do Dashboard). */
const HISTORY_GRACE_DAYS = 5;
/** Meses fechados que formam a média usada como base de economia e de sugestão de orçamento. */
const BASELINE_MONTHS = 3;

const sum = values => values.reduce((total, value) => total + value, 0);
const monthOf = date => date.slice(0, 7);
const byAmountThenName = (a, b) => b.cents - a.cents || a.name.localeCompare(b.name, 'pt-BR');
/** Acrescenta `value` à lista de `key` num Map de listas. */
const pushTo = (map, key, value) => {
  if (map.has(key)) map.get(key).push(value); else map.set(key, [value]);
};

/* -------------------------------------------------------------------------- */
/*                                   LEITURA                                  */
/* -------------------------------------------------------------------------- */

/**
 * Lê os dados do usuário uma vez por pergunta. Todo `where` usa o `userId` recebido de quem chama (a
 * sessão) — nenhuma ferramenta recebe id do modelo. Nome, e-mail, nome de conta e de banco nem são lidos.
 *
 * Valores em outra moeda entram convertidos pela cotação do dia; sem cotação, ficam de fora e são
 * contados em `withoutRate`, como na tela.
 */
export async function loadSnapshot({ prisma, userId, today, getRates }) {
  const [transactions, accounts, debts, budgets, recurring, user] = await Promise.all([
    prisma.transaction.findMany({
      where: { userId },
      select: {
        name: true, category: true, date: true, amount: true, currency: true, paymentType: true, accountId: true,
        installmentNumber: true, totalInstallments: true, billMonth: true, createdAt: true,
      },
    }),
    prisma.account.findMany({ where: { userId }, select: { id: true, type: true, currency: true, pendingBill: true, dueDay: true, closingDay: true } }),
    prisma.debt.findMany({
      where: { userId },
      select: {
        name: true, totalAmount: true, paidAmount: true, monthlyPayment: true,
        totalInstallments: true, paidInstallments: true, nextDueDate: true,
      },
    }),
    prisma.budget.findMany({ where: { userId }, select: { category: true, monthlyLimit: true } }),
    prisma.recurringTransaction.findMany({
      where: { userId },
      select: { name: true, category: true, amount: true, frequency: true, active: true, accountId: true },
    }),
    prisma.user.findUnique({
      where: { id: userId },
      select: { salaryCents: true, salarySecondCents: true, salaryFrequency: true, extraIncomes: true },
    }),
  ]);
  const accountById = new Map(accounts.map(account => [account.id, account]));
  const creditAccounts = accounts.filter(a => a.type === 'credit');
  const cardIds = new Set(creditAccounts.map(a => a.id));

  const foreign = [...transactions.map(t => t.currency), ...accounts.map(a => a.currency)].some(c => c && c !== BASE_CURRENCY);
  // Só consulta a cotação quando há outra moeda: quem usa só real não depende do provedor de câmbio.
  const rates = foreign ? await getRates().then(result => result.rates, () => ({})) : {};
  let withoutRate = 0;
  const toBase = (cents, currency) => {
    if (!cents || !currency || currency === BASE_CURRENCY) return cents;
    const rate = Object.prototype.hasOwnProperty.call(rates, currency) ? rates[currency] : null;
    if (rate) return Math.sign(cents) * Math.round(Math.abs(cents) * rate);
    withoutRate += 1;
    return null;
  };

  const rows = [];
  for (const t of transactions) {
    const cents = toBase(t.amount, t.currency);
    if (cents === null) continue;
    rows.push({
      date: t.date,
      name: t.name,
      category: t.category,
      cents,
      foreign: t.currency && t.currency !== BASE_CURRENCY ? { cents: t.amount, currency: t.currency } : null,
      paymentType: t.paymentType,
      accountId: t.accountId ?? null,
      card: isCardTransaction(t, cardIds),
      ownTransfer: OWN_TRANSFER_CATEGORIES.includes(t.category),
      installmentNumber: t.installmentNumber ?? null,
      totalInstallments: t.totalInstallments ?? null,
      billMonth: MONTH_PATTERN.test(t.billMonth ?? '') ? t.billMonth : null,
      recordedOn: t.createdAt ? new Date(t.createdAt).toISOString().slice(0, 10) : null,
    });
  }

  // A recorrência usa a moeda da conta em que cai, como a transação que ela gera.
  const recurringInBase = recurring
    .map(r => ({ ...r, cents: toBase(r.amount, accountById.get(r.accountId)?.currency) }))
    .filter(r => r.cents !== null);
  const cards = creditAccounts
    .map(a => ({ id: a.id, dueDay: a.dueDay, closingDay: a.closingDay, pendingBill: toBase(a.pendingBill, a.currency) }));

  return buildSnapshot({
    today,
    rows,
    withoutRate,
    debts,
    budgets,
    recurring: recurringInBase,
    cards,
    salary: {
      monthly: (user?.salaryCents ?? 0) + (user?.salaryFrequency === 'biweekly' ? user?.salarySecondCents ?? 0 : 0),
      extras: Array.isArray(user?.extraIncomes) ? user.extraIncomes : [],
    },
  });
}

/** Completa o retrato com o que quase toda conta usa: o que já aconteceu e desde quando há histórico. */
export function buildSnapshot({ today, rows, withoutRate = 0, debts = [], budgets = [], recurring = [], cards = [], salary = { monthly: 0, extras: [] } }) {
  // O realizado: até hoje e sem o dinheiro que só mudou de conta. Parcela com data futura é compromisso.
  const past = rows.filter(row => !row.ownTransfer && row.date <= today);
  return {
    today,
    currentMonth: monthOf(today),
    rows,
    past,
    firstDate: past.reduce((min, row) => (min === null || row.date < min ? row.date : min), null),
    withoutRate,
    debts,
    budgets,
    recurring,
    cards,
    salary,
  };
}

/* -------------------------------------------------------------------------- */
/*                               ENTROU E SAIU                                */
/* -------------------------------------------------------------------------- */

/** Entrada: valor positivo fora do cartão. Estorno no cartão não é entrada: ele diminui o que saiu. */
const isIncome = row => row.cents > 0 && !row.card;

function totalsOf(rows) {
  const income = sum(rows.filter(isIncome).map(row => row.cents));
  const expense = 0 - sum(rows.filter(row => !isIncome(row)).map(row => row.cents));
  return { income, expense, balance: income - expense };
}

/** Total por categoria, do maior para o menor. Nas saídas, um estorno sem compra no período fica negativo. */
function byCategory(rows, sign) {
  const totals = new Map();
  for (const row of rows) {
    const entry = totals.get(row.category) ?? { name: row.category, cents: 0, count: 0 };
    entry.cents += sign * row.cents;
    entry.count += 1;
    totals.set(row.category, entry);
  }
  return [...totals.values()].filter(entry => entry.cents !== 0).sort(byAmountThenName);
}

const expensesByCategory = rows => byCategory(rows.filter(row => !isIncome(row)), -1);

/** Forma de pagamento de uma saída, com a mesma divisão do Dashboard. */
function spendingKind(row) {
  if (row.paymentType === 'pix_credit') return 'pixCredit';
  if (row.paymentType === 'pix_installment') return 'installment';
  if (row.card) return (row.totalInstallments ?? 0) > 1 || parseInstallment(row.name) ? 'installment' : 'credit';
  return row.paymentType === 'pix' ? 'pix' : 'debit';
}

/** O histórico cobre este mês inteiro? Um mês pela metade, comparado com um cheio, enganaria. */
export function coversMonth(snapshot, month) {
  return snapshot.firstDate !== null && snapshot.firstDate <= dateInMonth(month, HISTORY_GRACE_DAYS);
}

/** Último dia contado de um mês (hoje, no corrente) e se ele ainda está em andamento. */
function monthWindow(snapshot, month) {
  const end = dateInMonth(month, 31);
  if (month > snapshot.currentMonth) return { until: null, partial: false };
  if (month < snapshot.currentMonth) return { until: end, partial: false };
  return { until: snapshot.today, partial: snapshot.today < end };
}

const rowsOfMonth = (snapshot, month) => snapshot.past.filter(row => monthOf(row.date) === month);

/** O que entrou e saiu num mês, até hoje — os mesmos números do Dashboard. */
export function realizedMonth(snapshot, month) {
  const rows = rowsOfMonth(snapshot, month);
  const expenses = rows.filter(row => !isIncome(row));
  const byKind = { pix: 0, debit: 0, pixCredit: 0, credit: 0, installment: 0 };
  for (const row of expenses) byKind[spendingKind(row)] -= row.cents;
  return {
    month,
    ...monthWindow(snapshot, month),
    ...totalsOf(rows),
    count: rows.length,
    covered: coversMonth(snapshot, month),
    incomeByCategory: byCategory(rows.filter(isIncome), 1),
    expenseByCategory: byCategory(expenses, -1),
    expenseByKind: byKind,
  };
}

/**
 * Um mês contra outro anterior (por padrão, o mês antes dele). Mês em andamento é comparado com os mesmos
 * dias do outro; mês fechado, com o mês inteiro. `unavailable: 'history'` quando o histórico não cobre o
 * mês de base: a comparação sairia com um mês pela metade.
 */
export function compareMonths(snapshot, month, baseMonth = shiftMonthKey(month, -1)) {
  const { until, partial } = monthWindow(snapshot, month);
  if (until === null) return { unavailable: 'future' };
  if (baseMonth >= month) return { unavailable: 'order' };
  if (!coversMonth(snapshot, baseMonth)) return { unavailable: 'history', firstDate: snapshot.firstDate };

  const baseUntil = dateInMonth(baseMonth, partial ? Number(snapshot.today.slice(8, 10)) : 31);
  const rows = rowsOfMonth(snapshot, month);
  const fullBaseRows = rowsOfMonth(snapshot, baseMonth);
  const baseRows = fullBaseRows.filter(row => row.date <= baseUntil);

  const current = new Map(expensesByCategory(rows).map(c => [c.name, c.cents]));
  const base = new Map(expensesByCategory(baseRows).map(c => [c.name, c.cents]));
  const categories = [...new Set([...current.keys(), ...base.keys()])]
    .map(name => ({ name, current: current.get(name) ?? 0, base: base.get(name) ?? 0 }))
    .map(c => ({ ...c, change: c.current - c.base }))
    .filter(c => c.change !== 0)
    .sort((a, b) => Math.abs(b.change) - Math.abs(a.change) || a.name.localeCompare(b.name, 'pt-BR'));

  return {
    month, until, partial, baseMonth, baseUntil,
    current: totalsOf(rows),
    base: { ...totalsOf(baseRows), count: baseRows.length },
    // Num mês em andamento, o total do outro mês inteiro é a referência de "como ele terminou".
    fullBase: partial ? totalsOf(fullBaseRows) : null,
    categories,
  };
}

/** Entradas e saídas mês a mês, até o corrente, e a média dos meses inteiros. */
export function monthlyHistory(snapshot, count) {
  if (snapshot.firstDate === null) return { months: [], average: null };
  const months = Array.from({ length: count }, (_, i) => shiftMonthKey(snapshot.currentMonth, i - count + 1))
    .filter(month => month >= monthOf(snapshot.firstDate))
    .map(month => {
      const rows = rowsOfMonth(snapshot, month);
      return { month, ...monthWindow(snapshot, month), ...totalsOf(rows), count: rows.length, covered: coversMonth(snapshot, month) };
    });
  const complete = months.filter(m => !m.partial && m.covered && m.count > 0);
  const average = key => Math.round(sum(complete.map(m => m[key])) / complete.length);
  return {
    months,
    average: complete.length === 0 ? null
      : { months: complete.length, income: average('income'), expense: average('expense'), balance: average('balance') },
  };
}

/** Saídas de um intervalo de meses, por categoria. `average` = por mês, só com os meses inteiros do intervalo. */
export function categorySpending(snapshot, fromMonth, toMonth) {
  const inRange = snapshot.past.filter(row => monthOf(row.date) >= fromMonth && monthOf(row.date) <= toMonth);
  const months = [];
  for (let month = fromMonth; month <= toMonth && month <= snapshot.currentMonth; month = shiftMonthKey(month, 1)) months.push(month);
  const complete = months.filter(month => !monthWindow(snapshot, month).partial && coversMonth(snapshot, month)
    && inRange.some(row => monthOf(row.date) === month));
  const inComplete = new Map(expensesByCategory(inRange.filter(row => complete.includes(monthOf(row.date)))).map(c => [c.name, c.cents]));
  return {
    ...totalsOf(inRange),
    completeMonths: complete.length,
    categories: expensesByCategory(inRange).map(c => ({
      ...c, average: complete.length > 1 ? Math.round((inComplete.get(c.name) ?? 0) / complete.length) : null,
    })),
  };
}

/**
 * Onde se gastou dentro de uma categoria: saídas agrupadas por descrição. `labelOf` devolve a descrição já
 * mascarada — compras na mesma loja com códigos diferentes no nome caem no mesmo grupo.
 */
export function categoryMerchants(snapshot, category, fromMonth, toMonth, labelOf) {
  const groups = new Map();
  for (const row of snapshot.past) {
    if (row.category !== category || isIncome(row) || monthOf(row.date) < fromMonth || monthOf(row.date) > toMonth) continue;
    const label = labelOf(parseInstallment(row.name)?.baseName || row.name);
    const entry = groups.get(foldText(label)) ?? { name: label, cents: 0, count: 0 };
    entry.cents -= row.cents;
    entry.count += 1;
    groups.set(foldText(label), entry);
  }
  return [...groups.values()].sort(byAmountThenName);
}

/**
 * Média mensal de saída por categoria, para simular cortes e sugerir limites: os últimos meses inteiros.
 * Sem nenhum, os últimos 30 dias, se o histórico chega até lá; senão `null` (pouco dado para uma média).
 */
export function spendingBaseline(snapshot) {
  const months = Array.from({ length: BASELINE_MONTHS }, (_, i) => shiftMonthKey(snapshot.currentMonth, -(i + 1)))
    .filter(month => coversMonth(snapshot, month) && rowsOfMonth(snapshot, month).length > 0);
  const last30 = addDaysISO(snapshot.today, -29);
  if (months.length === 0 && (snapshot.firstDate === null || snapshot.firstDate > last30)) return null;

  const rows = months.length > 0
    ? snapshot.past.filter(row => months.includes(monthOf(row.date)))
    : snapshot.past.filter(row => row.date >= last30);
  const divisor = Math.max(1, months.length);
  const totals = totalsOf(rows);
  return {
    months: months.length,
    income: Math.round(totals.income / divisor),
    expense: Math.round(totals.expense / divisor),
    byCategory: new Map(expensesByCategory(rows).map(c => [c.name, Math.round(c.cents / divisor)])),
  };
}

/* -------------------------------------------------------------------------- */
/*                         ASSINATURAS E RECORRÊNCIAS                         */
/* -------------------------------------------------------------------------- */

const MIN_OCCURRENCES = 3;
const AMOUNT_TOLERANCE = 0.15;
const INTERVAL_BOUNDS_DAYS = { weekly: [5, 9], biweekly: [13, 17], monthly: [24, 35], yearly: [355, 376] };
/** Dias além do intervalo máximo sem cobrança nova para considerar que a assinatura acabou. */
const ENDED_AFTER_DAYS = 10;
/** Dias entre a gravação e a data do lançamento a partir dos quais ele veio com antecedência. */
const POSTED_AHEAD_DAYS = 3;
const OCCURRENCES_PER_YEAR = { weekly: 52, biweekly: 365 / 15, monthly: 12, yearly: 1 };

const recurrenceKey = name => foldText(name).trim().replace(/\s+/g, ' ');
const monthlyCost = (cents, frequency) => Math.round((cents * OCCURRENCES_PER_YEAR[frequency]) / 12);
const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

/**
 * Cobranças que se repetem: as recorrências cadastradas pelo usuário e as assinaturas reconhecidas nos
 * lançamentos (3 ou mais, em intervalo regular e valor estável). Ficam de fora as que pararam de ser cobradas
 * e as compras parceladas, que têm fim — inclusive as sem "n de N", que o banco lança no cartão antes da própria
 * data. `yearly` é o custo em 12 meses.
 */
export function recurringCharges(snapshot) {
  const charges = snapshot.recurring
    .filter(r => r.active && r.cents < 0 && !OWN_TRANSFER_CATEGORIES.includes(r.category))
    .map(r => ({ name: r.name, category: r.category, cents: -r.cents, frequency: r.frequency, registered: true, lastCents: null, lastDate: null }));

  // Inclusive as pausadas: a pessoa já sabe delas e escolheu não contar.
  const known = new Set(snapshot.recurring.map(r => recurrenceKey(r.name)));
  for (const row of snapshot.rows) {
    const postedAhead = row.date > snapshot.today || (row.recordedOn && daysBetween(row.recordedOn, row.date) > POSTED_AHEAD_DAYS);
    if (row.card && row.cents < 0 && postedAhead) known.add(recurrenceKey(row.name));
  }
  const groups = new Map();
  for (const row of snapshot.past) {
    if (row.cents >= 0 || row.paymentType === 'pix_installment' || installmentOf(row)) continue;
    const key = recurrenceKey(row.name);
    if (!known.has(key)) pushTo(groups, key, row);
  }
  for (const group of groups.values()) {
    if (group.length < MIN_OCCURRENCES) continue;
    const sorted = group.sort((a, b) => a.date.localeCompare(b.date));
    const gaps = sorted.slice(1).map((row, i) => daysBetween(sorted[i].date, row.date));
    const frequency = Object.keys(INTERVAL_BOUNDS_DAYS)
      .find(f => gaps.every(gap => gap >= INTERVAL_BOUNDS_DAYS[f][0] && gap <= INTERVAL_BOUNDS_DAYS[f][1]));
    if (!frequency) continue;
    const amounts = sorted.map(row => -row.cents);
    const typical = median(amounts);
    if (amounts.some(amount => Math.abs(amount - typical) > typical * AMOUNT_TOLERANCE)) continue;
    const last = sorted[sorted.length - 1];
    if (daysBetween(last.date, snapshot.today) > INTERVAL_BOUNDS_DAYS[frequency][1] + ENDED_AFTER_DAYS) continue;
    charges.push({ name: last.name, category: last.category, cents: typical, frequency, registered: false, lastCents: -last.cents, lastDate: last.date });
  }

  const items = charges
    .map(c => ({ ...c, monthly: monthlyCost(c.cents, c.frequency), yearly: Math.round(c.cents * OCCURRENCES_PER_YEAR[c.frequency]) }))
    .sort((a, b) => b.monthly - a.monthly || a.name.localeCompare(b.name, 'pt-BR'));
  return { items, monthly: sum(items.map(i => i.monthly)), yearly: sum(items.map(i => i.yearly)) };
}

/* -------------------------------------------------------------------------- */
/*                         FATURAS E DÍVIDAS A VENCER                         */
/* -------------------------------------------------------------------------- */

const MAX_INSTALLMENTS = 600;

/** Parcelas que faltam pagar de uma dívida cadastrada: limitadas ao saldo, e a última o fecha. */
export function debtSchedule(debt) {
  if (isDebtPaid(debt)) return [];
  const remaining = debt.totalInstallments - debt.paidInstallments;
  const schedule = [];
  let balance = debt.totalAmount - debt.paidAmount;
  let date = debt.nextDueDate;
  for (let i = 0; i < Math.min(remaining, MAX_INSTALLMENTS) && balance > 0; i++) {
    const cents = i === remaining - 1 ? balance : Math.min(debt.monthlyPayment, balance);
    if (cents <= 0) break;
    schedule.push({ number: debt.paidInstallments + i + 1, date, month: monthOf(date), cents });
    balance -= cents;
    date = advanceOccurrence(date, 'monthly');
  }
  return schedule;
}

/** Renda para pôr as parcelas em proporção: a informada no perfil ou, sem ela, a média do que entrou. */
export function referenceIncome(snapshot) {
  if (snapshot.salary.monthly > 0) return { cents: snapshot.salary.monthly, source: 'profile' };
  const average = spendingBaseline(snapshot);
  return average && average.income > 0 ? { cents: average.income, source: 'average' } : null;
}

/** Renda informada no perfil para um mês: salário mais as receitas extras dele (as anuais se repetem). */
export function plannedIncome(snapshot, month) {
  const extras = snapshot.salary.extras.filter(e => e.month === month || (e.yearly && e.month < month && e.month.slice(5) === month.slice(5)));
  return snapshot.salary.monthly + sum(extras.map(e => e.amountCents));
}

/**
 * O que falta pagar de hoje em diante, nos próximos `count` meses a partir do corrente: as faturas do cartão, no mês em
 * que vencem (`installments` é a parte delas que vem de parcelas), e as parcelas das dívidas em aberto. São as faturas
 * do Dashboard. É compromisso, não gasto: a fatura cobra compras que já contam no que "saiu".
 */
export function upcomingBills(snapshot, count) {
  const { today, currentMonth } = snapshot;
  const bills = unpaidCardBills(snapshot).map(bill => ({ ...bill, month: monthOf(bill.date) }));
  const debts = snapshot.debts.map(debt => ({ debt, ahead: debtSchedule(debt) })).filter(d => d.ahead.length > 0);
  const debtDues = debts.flatMap(d => d.ahead);
  const pending = debtDues.filter(i => i.date >= today);
  const lastMonth = shiftMonthKey(currentMonth, count - 1);
  const cents = items => sum(items.map(i => i.cents));

  return {
    months: Array.from({ length: count }, (_, i) => shiftMonthKey(currentMonth, i)).map(month => {
      const due = bills.filter(bill => bill.month === month);
      const [card, debt] = [cents(due), cents(pending.filter(i => i.month === month))];
      return { month, card, installments: sum(due.map(bill => bill.installments)), debt, total: card + debt };
    }),
    after: cents([...bills, ...pending].filter(i => i.month > lastMonth)),
    overdueDebts: cents(debtDues.filter(i => i.date < today)),
    total: cents([...bills, ...debtDues]),
    items: [
      ...openPurchases(snapshot).map(purchase => ({ kind: 'card', ...purchase })),
      ...debts.map(({ debt, ahead }) => ({
        kind: 'debt', name: debt.name, total: debt.totalInstallments, next: ahead[0].number, cents: ahead[0].cents,
        left: ahead.length, remaining: cents(ahead), endMonth: ahead[ahead.length - 1].month,
      })),
    ].sort((a, b) => b.cents - a.cents || a.name.localeCompare(b.name, 'pt-BR')),
  };
}

/* -------------------------------------------------------------------------- */
/*                                 ORÇAMENTOS                                 */
/* -------------------------------------------------------------------------- */

/**
 * Orçamentos no mês corrente, com o mesmo gasto da aba Orçamento: toda saída da categoria no mês, menos os estornos do
 * cartão, inclusive a que já está lançada com data adiante (`scheduled`, à parte).
 */
export function budgetsOverview(snapshot) {
  const { currentMonth, today } = snapshot;
  const daysLeft = daysBetween(today, dateInMonth(currentMonth, 31)) + 1;
  const outflows = snapshot.rows.filter(row => !isIncome(row) && monthOf(row.date) === currentMonth);
  const budgets = snapshot.budgets.map(({ category, monthlyLimit }) => {
    const rows = outflows.filter(row => row.category === category);
    const spent = Math.max(0, -sum(rows.map(row => row.cents)));
    const left = monthlyLimit - spent;
    return {
      category, limit: monthlyLimit, spent, left,
      scheduled: Math.max(0, -sum(rows.filter(row => row.date > today).map(row => row.cents))),
      perDay: left > 0 ? Math.floor(left / daysLeft) : 0,
    };
  }).sort((a, b) => b.spent / b.limit - a.spent / a.limit);

  const withBudget = new Set(snapshot.budgets.map(b => b.category));
  const baseline = spendingBaseline(snapshot);
  const withoutBudget = [...(baseline?.byCategory ?? [])]
    .filter(([category, cents]) => cents > 0 && !withBudget.has(category))
    .map(([name, cents]) => ({ name, cents }));
  return { budgets, daysLeft, withoutBudget };
}

/* -------------------------------------------------------------------------- */
/*                              BUSCA E SIMULAÇÃO                             */
/* -------------------------------------------------------------------------- */

/**
 * Lançamentos até hoje que passam pelos filtros. `kind`: 'income', 'expense' (com os estornos do cartão, que
 * a diminuem) ou 'own_transfer'; sem ele, entradas e saídas. O total é de tudo o que foi encontrado, não só
 * das linhas devolvidas. `labelOf` = descrição mascarada: a busca só enxerga o que o modelo também vê.
 */
export function searchTransactions(snapshot, { text, category, kind, from, to, minCents, maxCents, sort = 'recent', limit }, labelOf) {
  const pool = kind === 'own_transfer' ? snapshot.rows.filter(row => row.ownTransfer && row.date <= snapshot.today) : snapshot.past;
  const needle = text ? foldText(text).trim() : '';
  const found = pool.filter(row => (kind === 'income' ? isIncome(row) : kind === 'expense' ? !isIncome(row) : true)
    && (!category || row.category === category)
    && (!from || row.date >= from)
    && (!to || row.date <= to)
    && (minCents === undefined || Math.abs(row.cents) >= minCents)
    && (maxCents === undefined || Math.abs(row.cents) <= maxCents)
    && (!needle || foldText(labelOf(row.name)).includes(needle)));
  const order = sort === 'largest'
    ? (a, b) => Math.abs(b.cents) - Math.abs(a.cents) || b.date.localeCompare(a.date)
    : (a, b) => b.date.localeCompare(a.date) || Math.abs(b.cents) - Math.abs(a.cents);
  return {
    count: found.length,
    ...totalsOf(found),
    moved: sum(found.map(row => Math.abs(row.cents))),
    rows: [...found].sort(order).slice(0, limit),
  };
}

/**
 * Quanto se economiza cortando `cuts` ([{ category, percent }]) e cancelando `cancel` (itens de
 * `recurringCharges`). A cobrança cancelada sai da média da categoria antes do corte, para o mesmo real não
 * ser economizado duas vezes. `null` sem dados para uma média.
 */
export function simulateSavings(snapshot, { cuts = [], cancel = [] }) {
  const baseline = spendingBaseline(snapshot);
  if (!baseline) return null;
  const cancelled = cancel.map(c => ({ name: c.name, category: c.category, monthly: c.monthly, yearly: c.yearly }));
  const reduced = cuts.map(({ category, percent }) => {
    const average = baseline.byCategory.get(category) ?? 0;
    const alreadyCut = sum(cancelled.filter(c => c.category === category).map(c => c.monthly));
    const base = Math.max(0, average - alreadyCut);
    const monthly = Math.round((base * percent) / 100);
    return { category, percent, average, base, monthly, yearly: monthly * 12 };
  });
  const all = [...cancelled, ...reduced];
  const monthly = sum(all.map(i => i.monthly));
  return {
    baselineMonths: baseline.months,
    averageExpense: baseline.expense,
    cancelled,
    reduced,
    monthly,
    yearly: sum(all.map(i => i.yearly)),
    expenseAfter: baseline.expense - monthly,
  };
}
