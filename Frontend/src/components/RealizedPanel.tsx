import type { ReactNode } from 'react';
import { ArrowDown, ArrowUp } from 'lucide-react';
import { AmountLines } from './AmountLines';
import type { RealizedMonth } from '../utils/realized';
import { foldCategories } from '../utils/realized';
import { fmt, monthNameOf, signed } from '../utils/dashboardFormat';
import { formatDateBR } from '../utils/dates';
import { balanceTone } from '../utils/money';

// Fundo próprio (a linha entre as células é o fundo do grid) e foco por dentro, porque o painel corta o que sai dele.
const CELL_BUTTON = 'bg-card p-5 md:px-6 text-left flex flex-col items-stretch justify-start transition-colors focus-visible:-outline-offset-2 '
  + 'hover:bg-[color-mix(in_srgb,var(--color-white)_2%,var(--color-card))]';

/** Diferença para o mês anterior. A direção vai na seta e nas palavras; a cor só diz se é bom ou ruim. */
function Delta({ now, before, upIsGood, words }: { now: number; before: number; upIsGood: boolean; words: [up: string, down: string] }) {
  const diff = Math.round((now - before) * 100) / 100;
  if (diff === 0) return <p className="text-[13px] text-textMuted mt-1">Igual ao período comparado</p>;
  const up = diff > 0;
  const Icon = up ? ArrowUp : ArrowDown;
  // Percentual só entre valores positivos: sobre zero ou saldo negativo ele não quer dizer nada.
  const share = before > 0 && now >= 0 ? Math.round(Math.abs(diff / before) * 100) : 0;
  const percent = share > 0 ? ` (${up ? '+' : '−'}${share.toLocaleString('pt-BR')}%)` : '';
  return (
    <p className={`text-[13px] mt-1 flex items-center gap-1 ${up === upIsGood ? 'text-teal-400' : 'text-red-400'}`}>
      <Icon size={13} aria-hidden="true" className="shrink-0"/>
      <span>{fmt(diff)} {words[up ? 0 : 1]}{percent}</span>
    </p>
  );
}

function Figure({ label, value, tone, children }: { label: string; value: string; tone: string; children: ReactNode }) {
  return (
    <>
      <p className="text-sm text-textMuted">{label}</p>
      <p className={`text-[28px] leading-9 font-bold tracking-tight ${tone}`}>{value}</p>
      {children}
    </>
  );
}

/**
 * O realizado do mês: entrou − saiu = resultado, cada um com a diferença para o mês anterior. Só
 * transações com data até hoje; o previsto fica em outro painel, para os dois nunca se misturarem.
 */
export function RealizedPanel({ realized, monthName, onShowIncome, onShowExpenses }: {
  realized: RealizedMonth; monthName: string; onShowIncome: () => void; onShowExpenses: () => void;
}) {
  const { previous, until, partial, historyStartsAt, expenseByKind: kinds } = realized;
  const income = foldCategories(realized.incomeByCategory, 3);
  const incomeRows = [
    ...income.top.map(c => ({ label: c.name, value: c.amount })),
    ...(income.rest ? [{ label: `Outras ${income.rest.count} categorias`, value: income.rest.amount }] : []),
  ];
  const kindRows = [
    { label: 'PIX', value: kinds.pix },
    { label: 'Débito e outros da conta', value: kinds.debit },
    { label: 'PIX no crédito', value: kinds.pixCredit },
    { label: 'Crédito à vista', value: kinds.credit },
    { label: 'Crédito parcelado', value: kinds.installment },
  ].filter(k => k.value !== 0);
  const onCard = kinds.pixCredit + kinds.credit + kinds.installment;

  const comparison = previous
    ? partial
      ? `Comparado com 1 a ${Number(previous.until.slice(8, 10))} de ${monthNameOf(previous.until)}, os mesmos dias do mês`
      : `Comparado com ${monthNameOf(previous.until)} inteiro`
    : historyStartsAt
      ? `Sem comparação: os lançamentos de ${monthNameOf(historyStartsAt)} só começam no dia ${formatDateBR(historyStartsAt, { day: '2-digit', month: '2-digit' })}`
      : 'Sem lançamentos do mês anterior para comparar';

  return (
    <section aria-labelledby="realized-title" className="panel rounded-2xl overflow-hidden @container">
      <div className="px-5 md:px-6 pt-5 pb-4 flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
        <h2 id="realized-title" className="text-base font-medium text-white">
          {partial && until ? `O que já aconteceu em ${monthName}, até o dia ${Number(until.slice(8, 10))}` : `O que aconteceu em ${monthName}`}
        </h2>
        <p className="text-xs text-textMuted">{comparison}</p>
      </div>
      {/* As colunas seguem a largura do painel, e não a da tela: com a lateral aberta, três valores não cabem num tablet.
          O fundo do grid aparece no vão de 1px e vira a linha entre as células. */}
      <div className="grid gap-px pt-px bg-[var(--line)] @xl:grid-cols-2 @3xl:grid-cols-3">
        <button type="button" onClick={onShowIncome} className={CELL_BUTTON}>
          <Figure label="Entrou" value={fmt(realized.income)} tone={realized.income === 0 ? 'text-textMuted' : 'text-white'}>
            {previous && <Delta now={realized.income} before={previous.income} upIsGood words={['a mais', 'a menos']}/>}
            <AmountLines rows={incomeRows}/>
          </Figure>
        </button>
        <button type="button" onClick={onShowExpenses} className={CELL_BUTTON}>
          <Figure label="Saiu" value={signed(realized.expense)} tone={realized.expense === 0 ? 'text-textMuted' : 'text-white'}>
            {previous && <Delta now={realized.expense} before={previous.expense} upIsGood={false} words={['a mais', 'a menos']}/>}
            <AmountLines rows={kindRows}/>
          </Figure>
        </button>
        <div className="bg-card p-5 md:px-6 @xl:col-span-2 @3xl:col-span-1">
          <Figure label={realized.balance < 0 ? 'Faltou' : 'Sobrou'} value={fmt(realized.balance)} tone={balanceTone(realized.balance)}>
            {previous && <Delta now={realized.balance} before={previous.balance} upIsGood words={['melhor', 'pior']}/>}
            <p className="text-[13px] text-textMuted mt-3">
              Entrou menos saiu.
              {onCard > 0 && <> Do que saiu, {fmt(onCard)} foi no cartão: entra aqui no dia da compra, mas só sai do seu saldo quando você paga a fatura.</>}
            </p>
          </Figure>
        </div>
      </div>
    </section>
  );
}
