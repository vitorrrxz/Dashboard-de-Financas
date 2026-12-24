// Formatos do Dashboard: valores, por cima do `formatBRL` (que segue o "esconder valores"), e o nome do mês.
import { formatMonthLabel } from './dates';
import { formatBRL } from './money';
import { HIDDEN_VALUE, valuesHidden } from './privacy';

/** "R$ 1.234,56" com espaço que não quebra: o valor nunca se separa do símbolo numa linha estreita. */
export const fmt = (v: number) => formatBRL(v).replace(' ', '\u00a0');
/** Valor com sinal: "−R$ 12,00" quando negativo — o sinal mora no texto, não só na cor. */
export const signed = (v: number) => `${v < 0 ? '−' : ''}${fmt(v)}`;
/** Eixo em milhares: "2 mil", "−1,5 mil". */
export const axisMoney = (v: number) => (v === 0 ? '0' : valuesHidden() ? HIDDEN_VALUE : `${(v / 1000).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} mil`);
/** O mesmo eixo sem o sinal, para o gráfico em que o lado de baixo já quer dizer "saiu". */
export const axisMoneyAbs = (v: number) => axisMoney(Math.abs(v));
/** Mês por extenso de uma data ou de um mês (YYYY-MM): "dezembro". */
export const monthNameOf = (iso: string) => formatMonthLabel(iso.slice(0, 7)).split('/')[0].toLowerCase();
