import type { HTMLAttributes, ReactNode } from 'react';

interface CardProps extends HTMLAttributes<HTMLDivElement> {
  /** Clickable cards: border shifts toward the accent on hover. No shadow, no lift. */
  interactive?: boolean;
  /** Remove the default padding (e.g. a card that holds a table). */
  flush?: boolean;
}

/** Surface: card fill, 1px hairline, radius 12. Never nest a Card inside a Card. */
export function Card({ interactive = false, flush = false, className = '', children, ...props }: CardProps) {
  return (
    <div
      className={`rounded-ds-md border border-ds-border bg-ds-card ${flush ? '' : 'p-6'} ${
        interactive ? 'cursor-pointer transition-colors duration-200 hover:border-ds-accent-border' : ''
      } ${className}`}
      {...props}
    >
      {children}
    </div>
  );
}

/** Card header row: title (16–18px / 500) + optional muted description + optional actions on the right. */
export function CardHeader({
  title,
  description,
  actions,
}: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className="flex items-start justify-between gap-4 border-b border-ds-border px-6 py-4">
      <div className="min-w-0">
        <h2 className="text-lg font-medium tracking-tight text-ds-text">{title}</h2>
        {description && <p className="mt-1 text-sm text-ds-muted">{description}</p>}
      </div>
      {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
    </div>
  );
}

/**
 * The hero number a summary screen opens with. Label muted 13px, value 30–40px / 500 tabular,
 * optional change line in success/danger (with a +/− sign so meaning is not colour-only).
 */
export function StatCard({
  label,
  value,
  change,
  trend,
  icon,
}: {
  label: ReactNode;
  value: ReactNode;
  change?: ReactNode;
  trend?: 'up' | 'down';
  icon?: ReactNode;
}) {
  return (
    <Card>
      <div className="mb-4 flex items-center justify-between">
        <div className="text-[13px] font-medium text-ds-muted">{label}</div>
        {icon}
      </div>
      <div className="text-3xl font-medium tracking-tight text-ds-text tabular-nums">{value}</div>
      {change && (
        <div
          className={`mt-1 text-sm font-medium tabular-nums ${
            trend === 'down' ? 'text-ds-danger' : trend === 'up' ? 'text-ds-success' : 'text-ds-muted'
          }`}
        >
          {change}
        </div>
      )}
    </Card>
  );
}
