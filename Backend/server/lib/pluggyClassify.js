// O que é cada lançamento vindo da Pluggy: PIX, compra no débito, compra no crédito (à vista ou parcelada) ou
// PIX no crédito. Antes, tudo o que saía da conta era gravado como débito e tudo o que saía do cartão, como crédito.
import { foldText } from './categorization.js';

/**
 * Versão da classificação. Aumente ao mudar uma regra que valha para o que já foi importado: a próxima
 * sincronização de cada conexão relê tudo desde a transação mais antiga, uma vez.
 */
export const SYNC_VERSION = 1;

const DAY_MS = 86_400_000;
const BRAZIL_OFFSET_MS = 3 * 3_600_000;

/**
 * Dia (YYYY-MM-DD) do lançamento no Brasil. A Pluggy manda a hora em UTC: uma compra das 22h vinha com a
 * data do dia seguinte — no fim do mês, no mês seguinte. Meia-noite UTC exata é só a data, sem hora: fica como está.
 */
export function pluggyLocalDate(value) {
  const time = new Date(value).getTime();
  return new Date(time % DAY_MS === 0 ? time : time - BRAZIL_OFFSET_MS).toISOString().slice(0, 10);
}

const NO_INSTALLMENT = { installmentNumber: null, totalInstallments: null };
// Mesmo sufixo "n/N" de `parseInstallment` em Frontend/src/utils/installments.ts.
const INSTALLMENT_SUFFIX = /(?:\s+|[\s\-–]*parc(?:ela)?\.?\s*)(\d{1,2})\s*\/\s*(\d{1,2})\s*$/i;

function validInstallment(number, total) {
  return Number.isInteger(number) && Number.isInteger(total) && total >= 2 && total <= 999 && number >= 1 && number <= total
    ? { installmentNumber: number, totalInstallments: total }
    : null;
}

/** Parcela de uma compra no cartão: a que o banco informa ou, sem ela, o sufixo "n/N" da descrição. */
export function cardInstallment(tx) {
  const meta = tx.creditCardMetadata ?? {};
  const suffix = INSTALLMENT_SUFFIX.exec(tx.description ?? '');
  return validInstallment(meta.installmentNumber, meta.totalInstallments)
    ?? (suffix && validInstallment(Number(suffix[1]), Number(suffix[2])))
    ?? NO_INSTALLMENT;
}

/**
 * Entrada na conta com que o banco passa o limite do cartão para pagar um PIX no crédito ("Valor adicionado
 * na conta por cartão de crédito", "Crédito liberado para Pix"). Não é receita: o PIX sai em seguida e o
 * gasto é a cobrança no cartão. Só textos já vistos em extratos reais.
 */
const PIX_CREDIT_FUNDING = /\bvalor adicionado\b.*\bcartao de credito\b|\bcredito liberado para pix\b/;
export function isPixCreditFunding({ amount, description }) {
  return amount > 0 && PIX_CREDIT_FUNDING.test(foldText(description));
}

// Operações que o banco declara e que não são PIX, mesmo com "pix" no texto: tarifa de PIX, compra numa loja com
// Pix no nome. "Transferência na mesma instituição" e "outros" ficam de fora: ali quem diz é o texto.
const OTHER_OPERATION = /^(CARTAO|BOLETO|TED|DOC|SAQUE|TARIFA|PACOTE_TARIFA|CONVENIO_ARRECADACAO)/;
const isDeclaredPix = tx => tx.operationType === 'PIX' || tx.paymentData?.paymentMethod?.toUpperCase() === 'PIX';
const looksLikePix = (tx, text) => ['Transfer - PIX', 'Transferência - PIX'].includes(tx.category) || /\bpix\b/.test(text);

/**
 * Forma de pagamento e parcela de um lançamento. `certain` diz se há evidência do banco: sem ela, o tipo é só
 * o padrão da conta e não passa por cima do que já estava gravado (ver `mergePaymentType`).
 */
export function classifyPluggyTransaction(tx, accountType) {
  const text = foldText(`${tx.description ?? ''} ${tx.descriptionRaw ?? ''}`);
  if (accountType === 'credit') {
    const pix = isDeclaredPix(tx) || looksLikePix(tx, text);
    return { paymentType: pix ? 'pix_credit' : 'credit', certain: pix, ...cardInstallment(tx) };
  }
  const isDebit = isPixCreditFunding(tx)
    || (!isDeclaredPix(tx) && (OTHER_OPERATION.test(tx.operationType ?? '') || /\bcompra\b.*\bdebito\b/.test(text)));
  const pix = !isDebit && (isDeclaredPix(tx) || looksLikePix(tx, text));
  return { paymentType: pix ? 'pix' : 'debit', certain: isDebit || pix, ...NO_INSTALLMENT };
}

/** Tipo de uma transação já gravada, depois de uma nova leitura: o do banco quando há evidência; senão, fica o que estava. */
export function mergePaymentType(stored, fresh, accountType) {
  const allowed = accountType === 'credit' ? ['credit', 'pix_credit'] : ['debit', 'pix', 'pix_installment'];
  if (!allowed.includes(stored)) return fresh.paymentType;
  if (!fresh.certain || (fresh.paymentType === 'pix' && stored === 'pix_installment')) return stored;
  return fresh.paymentType;
}
