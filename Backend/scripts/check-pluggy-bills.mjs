#!/usr/bin/env node
/**
 * Confere na API da Pluggy o mês de fatura (`billMonth`) que a sincronização grava em cada lançamento de cartão.
 *
 * Só lê: não cria, altera nem apaga nada, na Pluggy ou no banco do app. Não mostra nome de loja nem de pessoa.
 *
 * Para cada cartão conectado:
 *   - a previsão do banco (`billForecastDate`) contra o vencimento da fatura fechada (`billId`), nos lançamentos que
 *     trazem os dois: diz se a previsão é o mês do vencimento ou o do fechamento;
 *   - cada fatura fechada: o total que a Pluggy informa e a soma dos lançamentos daquele `billMonth`;
 *   - a fatura aberta: a que o app mostra e a soma por `billMonth`;
 *   - os lançamentos que estão no app e a Pluggy não devolve mais: se houver com data futura, uma parcela pode estar repetida.
 *
 * Uso, na raiz do projeto: node Backend/scripts/check-pluggy-bills.mjs
 */
import { prisma } from '../server/lib/prisma.js';
import { toCents } from '../server/lib/money.js';
import {
  getPluggyClient, isCreditCardBillPayment, pluggyAmountToCents, pluggyBillMonthReader, pluggyClosingDay, pluggyPendingBillCents,
} from '../server/lib/pluggyHelpers.js';
import { shiftMonthKey } from '../server/lib/dates.js';

const money = cents => (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const day = date => (date ? new Date(date).toISOString().slice(0, 10) : 'não informado');
let card = 0;

async function checkCard(account) {
  const client = getPluggyClient();
  const bills = [...(await client.fetchCreditCardBills(account.id)).results].sort((a, b) => new Date(a.dueDate) - new Date(b.dueDate));
  const transactions = await client.fetchAllTransactions(account.id);
  const billMonth = pluggyBillMonthReader(transactions, bills);
  const inMonth = month => {
    const rows = transactions.filter(tx => billMonth(tx) === month);
    const sum = isPayment => -rows.filter(tx => isCreditCardBillPayment(tx, 'credit') === isPayment)
      .reduce((total, tx) => total + pluggyAmountToCents(tx, 'credit'), 0);
    return { count: rows.length, total: sum(false), paid: -sum(true) };
  };
  const line = (label, informed, { count, total, paid }) => console.log(
    `  ${label}: ${money(informed)} | soma por billMonth ${money(total)} | diferença ${money(informed - total)}`
    + ` (${count} lançamentos${paid ? `, fora ${money(paid)} de pagamentos` : ''})`);

  console.log(`\nCartão ${++card}: ${transactions.length} lançamentos, ${bills.length} faturas fechadas, fechamento no dia ${pluggyClosingDay(bills.at(-1), account.creditData) ?? 'não informado'}`);
  const dueMonths = new Map(bills.map(bill => [bill.id, day(bill.dueDate).slice(0, 7)]));
  const both = transactions.map(tx => tx.creditCardMetadata ?? {}).filter(meta => dueMonths.has(meta.billId) && meta.billForecastDate);
  const forecastIs = delta => both.filter(meta => shiftMonthKey(meta.billForecastDate, delta) === dueMonths.get(meta.billId)).length;
  console.log(`  previsão x vencimento: ${both.length} com os dois dados; ${forecastIs(0)} no mês do vencimento, ${forecastIs(1)} no mês anterior a ele`);
  console.log(`  sem mês de fatura: ${transactions.filter(tx => !billMonth(tx)).length}`);
  const returned = new Set(transactions.map(tx => tx.id));
  const oldest = transactions.map(tx => day(tx.date)).sort()[0] ?? '9999-12-31';
  const gone = (await prisma.transaction.findMany({
    where: { account: { pluggyId: account.id }, pluggyId: { not: null }, date: { gt: oldest } }, select: { pluggyId: true, date: true, amount: true },
  })).filter(row => !returned.has(row.pluggyId));
  const future = gone.filter(row => row.date > day(new Date()));
  const total = rows => money(-rows.reduce((sum, row) => sum + row.amount, 0));
  console.log(`  no app, mas não mais na Pluggy: ${gone.length} (${total(gone)}), sendo ${future.length} com data futura (${total(future)})`);
  for (const bill of bills) {
    line(`fatura de ${day(bill.dueDate)} (fechou em ${day(bill.billClosingDate)})`, toCents(bill.totalAmount), inMonth(day(bill.dueDate).slice(0, 7)));
  }
  if (bills.length) {
    const openMonth = shiftMonthKey(day(bills.at(-1).dueDate).slice(0, 7), 1);
    // '9999-12-31' = depois do vencimento da última fechada, quando o app passa a mostrar a aberta.
    line(`fatura aberta, ${openMonth}, no app`, pluggyPendingBillCents(bills.at(-1), transactions, '9999-12-31'), inMonth(openMonth));
  }
}

for (const { pluggyId } of await prisma.pluggyItem.findMany({ select: { pluggyId: true } })) {
  try {
    const accounts = (await getPluggyClient().fetchAccounts(pluggyId)).results;
    for (const account of accounts.filter(a => a.type === 'CREDIT')) await checkCard(account);
  } catch (error) {
    console.error(`Conexão não lida: ${error.message ?? error.codeDescription ?? 'a Pluggy recusou o pedido'} (confira PLUGGY_CLIENT_ID e PLUGGY_CLIENT_SECRET).`);
    process.exitCode = 1;
  }
}
await prisma.$disconnect();
