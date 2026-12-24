// Lançamentos da Pluggy que são o mesmo dinheiro visto duas vezes. Funções puras sobre linhas do banco (valores
// em centavos, saída negativa); quem grava é pluggyTransactions.js.
import { foldText } from './categorization.js';
import { daysBetween } from './dates.js';
import { isPixCreditFunding } from './pluggyClassify.js';
import { isCreditCardBillPayment, OWN_TRANSFER_CATEGORIES } from './pluggyHelpers.js';

const sameText = text => foldText(text).replace(/\s+/g, ' ').trim();

/**
 * O banco às vezes para de mandar um lançamento e o devolve com outro id: sem reconhecê-lo, ele entraria duas
 * vezes. `gone` são as linhas gravadas que a Pluggy não devolveu mais; `incoming`, os lançamentos ainda sem linha.
 * Só casa com a mesma descrição e o mesmo valor, até `maxDays` dias de distância, os mais próximos primeiro.
 * Devolve Map(id novo na Pluggy → linha gravada).
 */
export function matchReplacedTransactions(gone, incoming, maxDays) {
  const pairs = gone.flatMap(row => incoming
    .filter(tx => tx.amount === row.amount && sameText(tx.name) === sameText(row.name))
    .map(tx => ({ row, tx, days: Math.abs(daysBetween(row.date, tx.date)) })))
    .filter(pair => pair.days <= maxDays)
    .sort((a, b) => a.days - b.days);
  const matched = new Map();
  const usedRows = new Set();
  for (const { row, tx } of pairs) {
    if (usedRows.has(row.id) || matched.has(tx.pluggyId)) continue;
    usedRows.add(row.id);
    matched.set(tx.pluggyId, row);
  }
  return matched;
}

// Palavras do próprio extrato, que não dizem quem recebeu.
const STATEMENT_WORDS = new Set(('transferencia enviada enviado recebida recebido pelo pela com por para via pix cartao credito '
  + 'debito conta valor adicionado compra pagamento pagamentos agencia banco instituicao ltda eireli dos das '
  + 'estorno estornado cancelamento cancelada devolucao').split(' '));
const recipientWords = name => new Set((foldText(name).match(/[a-z]{3,}/g) ?? []).filter(word => !STATEMENT_WORDS.has(word)));

/** Quantas palavras do destinatário as duas descrições têm em comum, e se a menor está inteira na outra. */
function sharedRecipient(a, b) {
  const [left, right] = [recipientWords(a), recipientWords(b)];
  const shared = [...left].filter(word => right.has(word)).length;
  return { shared, full: shared > 0 && shared === Math.min(left.size, right.size) };
}

/**
 * Parcelas seguintes de uma cobrança que veio sem "n/N": mesma conta, descrição e valor, uma por fatura. A 2ª
 * pode cair até duas faturas depois da compra (compra feita com a fatura já fechada).
 */
function followingInstallments(charge, cardRows) {
  const later = cardRows
    .filter(row => row.accountId === charge.accountId && row.amount === charge.amount && row.date > charge.date
      && !row.totalInstallments && sameText(row.name) === sameText(charge.name))
    .sort((a, b) => a.date.localeCompare(b.date));
  const series = [];
  let previous = charge;
  for (const row of later) {
    const gap = daysBetween(previous.date, row.date);
    if (gap < (series.length ? 20 : 10)) continue;
    if (gap > (series.length ? 40 : 62)) break;
    series.push(row);
    previous = row;
  }
  return series;
}

/** Se `charge` pode ser a cobrança no cartão do PIX `payment`, com uma nota para desempatar; `null` se não pode. */
function chargeOption(funding, payment, charge, cardRows) {
  const days = Math.abs(daysBetween(funding.date, charge.date));
  // Cobrança já fora dos totais não carrega o gasto: neutralizar o PIX por causa dela o faria sumir.
  if (charge.amount >= 0 || days > 1 || OWN_TRANSFER_CATEGORIES.includes(charge.category)) return null;
  if (charge.totalInstallments && charge.installmentNumber !== 1) return null;
  // O que se paga no cartão é o valor do PIX mais juros, que crescem com o número de parcelas.
  const ratio = count => (-charge.amount * count) / funding.amount;
  const isPlausible = count => ratio(count) >= 0.995 && ratio(count) <= 1.35 + 0.1 * (count - 1);
  // Sem "n/N", vale a série inteira de cobranças iguais. Se ela não fecha com este PIX, a cobrança sozinha: um PIX à
  // vista do mesmo valor todo mês também forma uma série. Um meio-termo casaria com quase qualquer PIX.
  const series = charge.totalInstallments ? [] : followingInstallments(charge, cardRows);
  const whole = charge.totalInstallments ?? series.length + 1;
  const count = isPlausible(whole) || charge.totalInstallments ? whole : 1;
  const plausible = isPlausible(count);
  const { shared, full } = sharedRecipient(payment.name, charge.name);
  const isPix = charge.paymentType === 'pix_credit';
  // A cobrança tem o nome de quem recebeu, ou é um "Pix no crédito" que não diz de quem.
  const sameRecipient = shared > 0 || (isPix && recipientWords(charge.name).size === 0);
  // Só a 1ª parcela visível, sem o total: aí o nome precisa ser o mesmo por inteiro.
  const partial = !charge.totalInstallments && ratio(whole) < 0.995 && full && shared >= 2;
  if (!(plausible && sameRecipient) && !partial) return null;
  return {
    payment, charge,
    following: plausible ? series.slice(0, count - 1) : [],
    // Decisões já gravadas pesam mais: rodar de novo não pode escolher outro par.
    score: (isPix ? 100 : 0) + (OWN_TRANSFER_CATEGORIES.includes(payment.category) ? 50 : 0) + (plausible ? 20 : 0)
      + (full ? 10 : 0) + Math.min(shared, 5) - 2 * days,
  };
}

/**
 * PIX no crédito: um só gasto que chega em três lançamentos — a entrada do limite do cartão na conta, o PIX que
 * sai com o mesmo valor e a cobrança no cartão (com juros, às vezes parcelada). Devolve um grupo por entrada
 * que tem os outros dois: `{ funding, payment, charge, following, reversals }`. Faltando qualquer um, não há grupo.
 */
export function matchPixCredit(bankRows, cardRows) {
  const isBillPayment = row => row.category === 'Pagamento de fatura' || isCreditCardBillPayment({ description: row.name });
  let pending = bankRows
    .filter(row => isPixCreditFunding({ amount: row.amount, description: row.name }))
    .map(funding => ({
      funding,
      options: bankRows
        .filter(row => row.accountId === funding.accountId && row.amount === -funding.amount
          && Math.abs(daysBetween(funding.date, row.date)) <= 1 && !isBillPayment(row))
        .flatMap(payment => cardRows.map(charge => chargeOption(funding, payment, charge, cardRows)).filter(Boolean)),
    }));

  const groups = [];
  const used = new Set();
  const charges = entry => new Set(entry.options.map(option => option.charge.id)).size;
  const bestScore = entry => Math.max(...entry.options.map(option => option.score));
  while (pending.length) {
    pending = pending
      .map(entry => ({ ...entry, options: entry.options.filter(o => !used.has(o.payment.id) && !used.has(o.charge.id)) }))
      .filter(entry => entry.options.length)
      // Quem tem menos opções escolhe primeiro: dois PIX no mesmo dia para a mesma pessoa não trocam de cobrança.
      .sort((a, b) => charges(a) - charges(b) || bestScore(b) - bestScore(a));
    const entry = pending.shift();
    if (!entry) break;
    const { payment, charge, following } = entry.options.reduce((best, option) => (option.score > best.score ? option : best));
    for (const row of [payment, charge, ...following]) used.add(row.id);
    groups.push({ funding: entry.funding, payment, charge, following });
  }
  return groups.map(group => ({ ...group, reversals: principalReversals(group, groups, cardRows) }));
}

/**
 * Se a linha é a saída da conta de um PIX no crédito, já fora dos totais: o gasto é a cobrança no cartão. Uma mudança
 * de categoria em lote não pode trazê-la de volta, ou o mesmo gasto contaria duas vezes.
 */
export const isNeutralPixPayment = (row, rows) => row.amount < 0 && OWN_TRANSFER_CATEGORIES.includes(row.category)
  && rows.some(funding => funding.accountId === row.accountId && funding.amount === -row.amount
    && isPixCreditFunding({ amount: funding.amount, description: funding.name }) && Math.abs(daysBetween(funding.date, row.date)) <= 1);

const sum = rows => rows.reduce((total, row) => total + row.amount, 0);

/**
 * Entradas "Estorno de pagamento" que o banco às vezes lança no cartão ao fazer um PIX no crédito, em pedaços que
 * somam exatamente o valor dele (ou dos PIX do dia). Não devolvem compra nenhuma: contá-las como estorno faria um
 * PIX financiado custar só os juros.
 */
function principalReversals({ funding, charge }, groups, cardRows) {
  const reversals = cardRows.filter(row => row.accountId === charge.accountId && row.date === funding.date && row.amount > 0
    && /\bestorno de pagamento\b/.test(foldText(row.name)));
  const sameDay = groups.filter(group => group.charge.accountId === charge.accountId && group.funding.date === funding.date);
  return [funding.amount, sum(sameDay.map(group => group.funding))].includes(sum(reversals)) ? reversals : [];
}

/**
 * Pagamento de fatura visto do cartão, com um texto que `isCreditCardBillPayment` não conhece: a entrada do mesmo
 * valor de um "Pagamento de fatura" que saiu de uma conta no mesmo dia, ou na véspera. O que se diz estorno não é
 * pagamento. Devolve pares `{ payment, credit }`.
 */
export function matchBillPayments(payments, cardRows) {
  const used = new Set();
  const credits = cardRows.filter(row => row.amount > 0 && !/\b(estorno|cancelamento|devolucao)\b/.test(foldText(row.name)));
  const isKnown = row => Number(row.category === 'Pagamento de fatura');
  return credits.sort((a, b) => isKnown(b) - isKnown(a)).flatMap(credit => {
    const payment = payments.find(row => !used.has(row.id) && row.amount === -credit.amount
      && [0, 1].includes(daysBetween(row.date, credit.date)));
    if (!payment) return [];
    used.add(payment.id);
    return [{ payment, credit }];
  });
}

/**
 * Categoria da compra que um estorno devolve: mesmo cartão e valor, até 120 dias antes, da mesma loja — ou de
 * qualquer uma, se o estorno não diz qual. `null` sem compra assim ou com candidatas de categorias diferentes.
 */
export function refundedCategory(refund, cardRows) {
  const purchases = cardRows.filter(row => row.accountId === refund.accountId && row.amount === -refund.amount
    && row.date <= refund.date && daysBetween(row.date, refund.date) <= 120);
  const options = recipientWords(refund.name).size
    ? purchases.filter(row => sharedRecipient(row.name, refund.name).full) : purchases;
  const categories = new Set(options.map(row => row.category));
  return categories.size === 1 ? [...categories][0] : null;
}

/** Mês da 1ª parcela, contado em meses desde o ano 0. */
const startMonth = row => Number(row.date.slice(0, 4)) * 12 + Number(row.date.slice(5, 7)) - row.installmentNumber;

/**
 * Parcelas de um PIX no crédito que chegaram depois, como crédito comum: mesma conta, descrição e total de
 * parcelas de uma já reconhecida, com valor igual (a 1ª pode ter o arredondamento) e o mesmo início, com um mês de folga.
 * Devolve pares `{ known, row }`: a reconhecida e a parcela.
 */
export function laterPixCreditInstallments(cardRows) {
  const known = cardRows.filter(row => row.paymentType === 'pix_credit' && row.totalInstallments);
  const base = row => sameText(row.name).replace(/\s*(?:-\s*)?(?:parc(?:ela)?\.?\s*)?\d{1,2}\s*\/\s*\d{1,2}$/, '');
  return cardRows.filter(row => row.paymentType === 'credit' && row.totalInstallments && row.amount < 0).flatMap(row => {
    const match = known.find(pix => pix.accountId === row.accountId && pix.totalInstallments === row.totalInstallments
      && pix.installmentNumber !== row.installmentNumber && base(pix) === base(row)
      && Math.abs(pix.amount - row.amount) <= Math.abs(pix.amount) * 0.02 && Math.abs(startMonth(pix) - startMonth(row)) <= 1);
    return match ? [{ known: match, row }] : [];
  });
}
