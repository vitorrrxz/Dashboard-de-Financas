// FIN-094 — compras parceladas no cartão e visão mensal de vencimentos (aba Dívidas).
//
// Uma compra parcelada chega do cartão como N transações independentes, uma por parcela,
// cada uma com o sufixo "n/N" no nome ("Mercado*Mercadolivre 3/10"). Este módulo reconhece
// essas parcelas, reagrupa-as na compra de origem e monta o cronograma mês a mês, junto com
// as parcelas das dívidas cadastradas à mão.
//
// A parcela vem dos campos `installmentNumber`/`totalInstallments`, que a sincronização da Pluggy
// preenche com o que o banco informa — vários bancos não põem "n/N" na descrição. Sem eles (importação
// manual de OFX/CSV), vale o sufixo do nome. Todos os valores estão em REAIS.

import type { Debt, Transaction } from '../types';
import { dateInMonth, monthsDescending, shiftMonth } from './dates';
import { remainingDebtSchedule } from './debts';

/**
 * Sufixo de parcela no fim do nome: "Loja 3/10", "Loja 03/10", "Loja PARC 3/10",
 * "Loja - Parcela 3/10". Exige um espaço (ou a palavra "parc"/"parcela") antes do número,
 * para não ler como parcela um código colado ao nome.
 */
const INSTALLMENT_SUFFIX = /^(.*?)(?:\s+|[\s\-–]*parc(?:ela)?\.?\s*)(\d{1,2})\s*\/\s*(\d{1,2})\s*$/i;

/** Separadores soltos que sobram no fim do nome-base ("Loja -" → "Loja"). */
const TRAILING_SEPARATORS = /[\s\-–]+$/;

export interface InstallmentInfo {
  /** Nome da compra sem o sufixo de parcela (pode ser vazio: "PARC 03/10"). */
  baseName: string;
  /** Número desta parcela (1 = primeira). */
  number: number;
  /** Quantidade total de parcelas da compra. */
  total: number;
}

/**
 * Lê o sufixo de parcela do nome de uma transação. Devolve `null` quando não há sufixo ou
 * quando ele não descreve um parcelamento: "12/05" (parcela maior que o total — em geral
 * uma data no fim da descrição), "1/1" (à vista) e "0/3".
 */
export function parseInstallment(name: string): InstallmentInfo | null {
  const match = INSTALLMENT_SUFFIX.exec(name);
  if (!match) return null;
  const number = Number(match[2]);
  const total = Number(match[3]);
  if (total < 2 || number < 1 || number > total) return null;
  return { baseName: match[1].replace(TRAILING_SEPARATORS, '').trim(), number, total };
}

type InstallmentFields = Pick<Transaction, 'name' | 'amount' | 'paymentType' | 'installmentNumber' | 'totalInstallments'>;

/** Parcela de uma COMPRA NO CARTÃO (ou PIX no crédito); `null` para qualquer outra transação e para compra à vista. */
export function installmentOf(t: InstallmentFields): InstallmentInfo | null {
  if ((t.paymentType !== 'credit' && t.paymentType !== 'pix_credit') || t.amount >= 0) return null;
  const fromName = parseInstallment(t.name);
  const { installmentNumber: number, totalInstallments: total } = t;
  if (number && total && total >= 2 && number <= total) return { baseName: fromName?.baseName ?? t.name.trim(), number, total };
  return fromName;
}

/**
 * Se a transação é um lançamento parcelado — e, portanto, pertence à aba Dívidas, não à de
 * Transações:
 * - parcela de compra no cartão ou de PIX no crédito (ver `installmentOf`);
 * - lançamento importado como PIX parcelado, que a importação já converte em dívida (ver
 *   `handleImport` em App.tsx).
 *
 * Só saídas contam. Um estorno com sufixo de parcela é dinheiro voltando e continua sendo
 * uma transação comum — mesma regra da importação, que monta a dívida só com as despesas.
 * Numa conta corrente o sufixo sozinho não basta: ali "n/N" no fim do nome pode ser
 * qualquer coisa.
 */
export function isInstallmentTransaction(t: InstallmentFields): boolean {
  if (t.amount < 0 && t.paymentType === 'pix_installment') return true;
  return installmentOf(t) !== null;
}

/** Uma parcela de uma compra parcelada no cartão. */
export interface CardInstallment {
  number: number;
  /** Data da parcela (ISO YYYY-MM-DD). */
  date: string;
  /** Valor da parcela, positivo. */
  amount: number;
  /**
   * A parcela não veio nos dados e foi deduzida — tipicamente as anteriores à janela da
   * sincronização, ou uma lacuna. Data = mês de início + (n − 1), no mesmo dia da parcela
   * mais recente; valor = o da parcela mais recente.
   */
  estimated: boolean;
  /** Mês em que vence a fatura desta parcela, se o banco informa; na deduzida, contado a partir da mais recente. */
  billMonth?: string;
}

export interface InstallmentPurchase {
  /** Identificador estável do agrupamento, usado como `key` na lista. */
  key: string;
  name: string;
  category: string;
  accountId?: string;
  /** PIX no crédito parcelado, e não uma compra. */
  isPix: boolean;
  totalInstallments: number;
  /** Valor de referência da parcela: o da parcela mais recente. */
  installmentAmount: number;
  /** Soma de todas as parcelas, reais e estimadas. */
  totalAmount: number;
  /** Parcelas com data até hoje — já lançadas em alguma fatura. */
  chargedInstallments: number;
  chargedAmount: number;
  /** Soma das parcelas ainda por lançar. */
  remainingAmount: number;
  /** Data da próxima parcela a lançar; `null` quando todas já foram lançadas. */
  nextDate: string | null;
  /** Parcelas de 1 a N, em ordem. */
  installments: CardInstallment[];
}

interface ParsedRow {
  transaction: Transaction;
  info: InstallmentInfo;
}

/** Arredonda ao centavo — somar floats repetidamente acumula ruído (ver FIN-015). */
function roundCents(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Mês (YYYY-MM) da primeira parcela, deduzido de uma parcela qualquer da compra. */
function purchaseStartMonth(row: ParsedRow): string {
  return shiftMonth(row.transaction.date.slice(0, 7), -(row.info.number - 1));
}

/**
 * Separa compras distintas que caíram na mesma chave de agrupamento — mesma loja, mesmo
 * número de parcelas, mesmo mês de início (duas compras parceladas iguais no mesmo mês). O
 * sinal disso é um número de parcela repetido. Como as parcelas de uma compra têm valor
 * constante, ordenar as repetidas por valor mantém cada compra no mesmo "trilho" mês a mês.
 * É uma heurística: sem o metadado da operadora não há como distinguir duas compras de
 * valor idêntico — e, nesse caso, qualquer divisão resulta nos mesmos totais.
 */
function splitIdenticalPurchases(rows: ParsedRow[]): ParsedRow[][] {
  const byNumber = new Map<number, ParsedRow[]>();
  for (const row of rows) {
    const list = byNumber.get(row.info.number) ?? [];
    list.push(row);
    byNumber.set(row.info.number, list);
  }
  const copies = Math.max(...Array.from(byNumber.values(), list => list.length));
  if (copies === 1) return [rows];

  const purchases: ParsedRow[][] = Array.from({ length: copies }, () => []);
  for (const sameNumber of byNumber.values()) {
    // Valores são negativos: o mais negativo (a maior compra) fica sempre no primeiro trilho.
    [...sameNumber]
      .sort((a, b) => a.transaction.amount - b.transaction.amount)
      .forEach((row, i) => purchases[i].push(row));
  }
  return purchases;
}

/** Monta uma compra a partir das suas parcelas, deduzindo as que não vieram nos dados. */
function buildPurchase(key: string, rows: ParsedRow[], today: string): InstallmentPurchase {
  const byNumber = new Map(rows.map(row => [row.info.number, row]));
  const latest = rows.reduce((a, b) => (b.info.number > a.info.number ? b : a));
  const startMonth = purchaseStartMonth(latest);
  const referenceDay = Number(latest.transaction.date.slice(8, 10));
  const referenceAmount = Math.abs(latest.transaction.amount);

  const { billMonth } = latest.transaction;

  const installments: CardInstallment[] = [];
  for (let number = 1; number <= latest.info.total; number++) {
    const row = byNumber.get(number);
    installments.push(row
      ? { number, date: row.transaction.date, amount: Math.abs(row.transaction.amount), estimated: false, billMonth: row.transaction.billMonth ?? undefined }
      : {
        number, date: dateInMonth(shiftMonth(startMonth, number - 1), referenceDay), amount: referenceAmount, estimated: true,
        billMonth: billMonth ? shiftMonth(billMonth, number - latest.info.number) : undefined,
      });
  }

  const charged = installments.filter(i => i.date <= today);
  const totalAmount = roundCents(installments.reduce((s, i) => s + i.amount, 0));
  const chargedAmount = roundCents(charged.reduce((s, i) => s + i.amount, 0));

  return {
    key,
    name: latest.info.baseName || 'Compra parcelada',
    category: latest.transaction.category,
    accountId: latest.transaction.accountId,
    isPix: rows.some(row => row.transaction.paymentType === 'pix_credit'),
    totalInstallments: latest.info.total,
    installmentAmount: referenceAmount,
    totalAmount,
    chargedInstallments: charged.length,
    chargedAmount,
    remainingAmount: roundCents(totalAmount - chargedAmount),
    nextDate: installments.find(i => i.date > today)?.date ?? null,
    installments,
  };
}

/**
 * Começo do nome de uma compra, só letras e números. O banco às vezes manda a 1ª parcela com um nome e as
 * outras com ele cortado ("MERCADOLIVRE*MERCADOLIVRE" e depois "MERCADOLIVRE*MERC"): o começo é o que se repete.
 */
export const nameStart = (name: string) => name.normalize('NFD').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 6);

/** O mesmo valor de parcela, com 2% de folga: a 1ª costuma carregar o arredondamento da divisão. */
export const sameInstallmentAmount = (a: number, b: number) => Math.abs(Math.abs(a) - Math.abs(b)) <= Math.abs(b) * 0.02;

/**
 * Se dois grupos de parcelas são partes da mesma compra: mesmo cartão, total de parcelas, valor e começo de nome,
 * início com até um mês de diferença, e os números de um completando os do outro na ordem das datas. A mesma
 * compra feita em dois meses seguidos repete números, então continua separada.
 */
function isSamePurchase(a: ParsedRow[], b: ParsedRow[]): boolean {
  const [{ transaction: x, info: xInfo }, { transaction: y, info: yInfo }] = [a[0], b[0]];
  return (x.accountId ?? '') === (y.accountId ?? '') && xInfo.total === yInfo.total
    && nameStart(xInfo.baseName) === nameStart(yInfo.baseName) && sameInstallmentAmount(x.amount, y.amount)
    && [-1, 0, 1].some(months => shiftMonth(purchaseStartMonth(a[0]), months) === purchaseStartMonth(b[0]))
    && a.every(p => b.every(q => p.info.number !== q.info.number
      && (p.info.number < q.info.number) === (p.transaction.date < q.transaction.date)));
}

/**
 * Reagrupa as parcelas de cartão nas compras de origem.
 *
 * A chave de agrupamento é conta + nome-base + total de parcelas + mês da primeira parcela.
 * O mês de início (deduzido de cada parcela: mês dela − (n − 1)) é o que separa duas
 * compras na mesma loja com o mesmo número de parcelas feitas em meses diferentes. O valor
 * NÃO entra na chave, porque a primeira parcela costuma carregar o arredondamento da divisão
 * (R$ 147,93 contra R$ 147,89 nas demais, no extrato real que motivou FIN-094).
 *
 * Duas coisas separam parcelas da mesma compra, que depois são reunidas por `isSamePurchase` — senão ela apareceria
 * duas vezes, cada uma com parcelas estimadas no lugar das que estão na outra: o nome cortado em algumas delas, e
 * a compra feita com a fatura já fechada (a 1ª parcela tem a data da compra e a 2ª cai dois meses depois).
 *
 * `today` define o que já foi lançado: uma parcela com data até hoje já está em alguma
 * fatura. Compras em andamento vêm primeiro, pela próxima parcela; as concluídas, por último.
 */
export function groupInstallmentPurchases(transactions: Transaction[], today: string): InstallmentPurchase[] {
  const groups = new Map<string, ParsedRow[]>();
  for (const transaction of transactions) {
    const info = installmentOf(transaction);
    if (!info) continue;
    const row: ParsedRow = { transaction, info };
    const key = [
      transaction.accountId ?? '',
      info.baseName.toLowerCase().replace(/\s+/g, ' '),
      info.total,
      purchaseStartMonth(row),
    ].join('|');
    const list = groups.get(key) ?? [];
    list.push(row);
    groups.set(key, list);
  }

  const parts: { key: string; rows: ParsedRow[] }[] = [];
  for (const [key, rows] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    splitIdenticalPurchases(rows).forEach((subRows, i, split) => {
      const same = parts.find(part => isSamePurchase(part.rows, subRows));
      if (same) same.rows.push(...subRows);
      else parts.push({ key: split.length > 1 ? `${key}#${i}` : key, rows: [...subRows] });
    });
  }
  const purchases = parts.map(({ key, rows }) => buildPurchase(key, rows, today));

  return purchases.sort((a, b) => {
    if (a.nextDate && b.nextDate) return a.nextDate.localeCompare(b.nextDate) || a.name.localeCompare(b.name);
    if (a.nextDate) return -1;
    if (b.nextDate) return 1;
    const lastA = a.installments[a.installments.length - 1].date;
    const lastB = b.installments[b.installments.length - 1].date;
    return lastB.localeCompare(lastA) || a.name.localeCompare(b.name);
  });
}

/** Uma parcela que vence no mês de referência — de compra no cartão ou de dívida cadastrada. */
export interface DueItem {
  key: string;
  source: 'card' | 'debt';
  name: string;
  number: number;
  totalInstallments: number;
  /** Vencimento: na parcela de cartão, o da fatura dela (ver `DueDateOf`). */
  date: string;
  /** Data em que a parcela é lançada no cartão; na dívida, o próprio vencimento. */
  chargedOn: string;
  amount: number;
  /** Só parcelas de cartão podem ser estimadas (ver `CardInstallment.estimated`). */
  estimated: boolean;
}

/** Vencimento (YYYY-MM-DD) da fatura de uma parcela de cartão (ver `billDateOf`). Sem esta função, vale a data da parcela. */
type DueDateOf = (purchase: InstallmentPurchase, installment: CardInstallment) => string;
const chargeDate: DueDateOf = (_, installment) => installment.date;

/**
 * Parcelas que vencem no mês de referência (YYYY-MM): as das compras parceladas no cartão e as
 * das dívidas cadastradas. Das dívidas entram só as parcelas ainda não pagas — o cadastro
 * guarda o total pago, não o histórico de cada pagamento, então as parcelas já quitadas não
 * têm data para aparecer num mês passado.
 */
export function dueItemsInMonth(purchases: InstallmentPurchase[], debts: Debt[], month: string, dueDateOf = chargeDate): DueItem[] {
  const items: DueItem[] = [];
  for (const purchase of purchases) {
    for (const installment of purchase.installments) {
      const date = dueDateOf(purchase, installment);
      if (date.slice(0, 7) !== month) continue;
      items.push({
        key: `card:${purchase.key}:${installment.number}`,
        source: 'card',
        name: purchase.name,
        number: installment.number,
        totalInstallments: purchase.totalInstallments,
        date,
        chargedOn: installment.date,
        amount: installment.amount,
        estimated: installment.estimated,
      });
    }
  }
  for (const debt of debts) {
    for (const installment of remainingDebtSchedule(debt)) {
      if (installment.dueDate.slice(0, 7) !== month) continue;
      items.push({
        key: `debt:${debt.id}:${installment.number}`,
        source: 'debt',
        name: debt.name,
        number: installment.number,
        totalInstallments: debt.totalInstallments,
        date: installment.dueDate,
        chargedOn: installment.dueDate,
        amount: installment.amount,
        estimated: false,
      });
    }
  }
  return items.sort((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name));
}

export interface DueTotals {
  /** Soma das parcelas de cartão do mês. */
  card: number;
  /** Soma das parcelas de dívidas cadastradas do mês. */
  debt: number;
  /** `card + debt` — o valor total a pagar no mês de referência. */
  total: number;
  count: number;
}

/** Soma as parcelas do mês, separando cartão de dívida cadastrada. */
export function summarizeDueItems(items: DueItem[]): DueTotals {
  let card = 0;
  let debt = 0;
  for (const item of items) {
    if (item.source === 'card') card += item.amount;
    else debt += item.amount;
  }
  return { card: roundCents(card), debt: roundCents(debt), total: roundCents(card + debt), count: items.length };
}

/**
 * Meses com alguma parcela (de cartão ou de dívida), do mais recente para o mais antigo,
 * sempre incluindo `alwaysInclude` (o mês corrente).
 */
export function dueMonths(purchases: InstallmentPurchase[], debts: Debt[], alwaysInclude?: string, dueDateOf = chargeDate): string[] {
  const dates = [
    ...purchases.flatMap(p => p.installments.map(i => dueDateOf(p, i))),
    ...debts.flatMap(d => remainingDebtSchedule(d).map(i => i.dueDate)),
  ];
  return monthsDescending(dates, alwaysInclude);
}
