import { signed } from '../utils/dashboardFormat';

/** De que é feito um total: rótulo à esquerda, valor à direita. Zero fica apagado. */
export function AmountLines({ rows, className = 'mt-3' }: { rows: { label: string; value: number }[]; className?: string }) {
  if (rows.length === 0) return null;
  return (
    <dl className={`space-y-0.5 text-[13px] ${className}`}>
      {rows.map(({ label, value }, i) => (
        <div key={`${label}-${i}`} className="flex justify-between gap-3">
          <dt className="text-textMuted min-w-0">{label}</dt>
          <dd className={`whitespace-nowrap ${value === 0 ? 'text-textMuted' : 'text-white'}`}>{signed(value)}</dd>
        </div>
      ))}
    </dl>
  );
}
