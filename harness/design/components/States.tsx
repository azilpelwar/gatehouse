import type { ReactNode } from 'react';
import { Icon, type IconName } from './Icon';
import { IconWell } from './IconWell';

/* ---------- Loading ---------- */

/** Placeholder bar. Size it like the content it replaces so nothing jumps when data arrives. */
export function Skeleton({ className = 'h-4 w-full' }: { className?: string }) {
  return <div className={`ds-shimmer rounded bg-ds-border ${className}`} aria-hidden="true" />;
}

/** Loading state for a card-shaped block. */
export function SkeletonCard({ label = 'Loading' }: { label?: string }) {
  return (
    <div role="status" aria-label={label} className="rounded-ds-md border border-ds-border bg-ds-card p-6">
      <div className="mb-4 flex items-center gap-4">
        <Skeleton className="h-9 w-9 rounded-[9px]" />
        <div className="flex-1 space-y-2">
          <Skeleton className="h-4 w-3/4" />
          <Skeleton className="h-3 w-1/2" />
        </div>
      </div>
      <Skeleton className="mb-2 h-8 w-1/2" />
      <Skeleton className="h-4 w-2/3" />
    </div>
  );
}

/** Loading state for a table or list. */
export function SkeletonRows({ rows = 5, label = 'Loading' }: { rows?: number; label?: string }) {
  return (
    <div role="status" aria-label={label} className="space-y-3 p-6">
      {Array.from({ length: rows }, (_, i) => (
        <Skeleton key={i} className="h-4 w-full" />
      ))}
    </div>
  );
}

export function Spinner({ label = 'Loading', className = '' }: { label?: string; className?: string }) {
  return (
    <span role="status" aria-label={label} className={`inline-flex ${className}`}>
      <span className="h-6 w-6 animate-spin rounded-full border-2 border-ds-border border-t-ds-accent" />
    </span>
  );
}

/* ---------- Empty ---------- */

/** One sentence + one action. Muted well, never an illustration or emoji. */
export function EmptyState({
  icon = 'empty',
  title,
  description,
  action,
}: {
  icon?: IconName;
  title: string;
  description?: string;
  action?: ReactNode;
}) {
  return (
    <div className="px-6 py-12 text-center">
      <div className="mb-4 inline-flex">
        <IconWell tone="muted" size="lg">
          <Icon name={icon} size={24} />
        </IconWell>
      </div>
      <h3 className="mb-2 text-lg font-medium tracking-tight text-ds-text">{title}</h3>
      {description && <p className="mx-auto mb-4 max-w-sm text-[15px] leading-relaxed text-ds-muted">{description}</p>}
      {action}
    </div>
  );
}

/* ---------- Error / notices ---------- */

type AlertTone = 'error' | 'success' | 'info';

const alertTones: Record<AlertTone, { box: string; text: string; icon: IconName }> = {
  error: { box: 'border-ds-danger-border bg-ds-danger-soft', text: 'text-ds-danger', icon: 'error' },
  success: { box: 'border-ds-success-border bg-ds-success-soft', text: 'text-ds-success', icon: 'check' },
  info: { box: 'border-ds-border bg-ds-canvas', text: 'text-ds-muted', icon: 'info' },
};

/**
 * Inline banner for API errors (show the API's `message`) and write confirmations.
 * Errors use role="alert"; success/info use role="status".
 */
export function Alert({
  tone = 'error',
  title,
  children,
  action,
}: {
  tone?: AlertTone;
  title?: string;
  children: ReactNode;
  action?: ReactNode;
}) {
  const t = alertTones[tone];
  return (
    <div
      role={tone === 'error' ? 'alert' : 'status'}
      className={`flex items-start gap-3 rounded-ds-md border p-4 ${t.box}`}
    >
      <Icon name={t.icon} size={18} className={`mt-0.5 shrink-0 ${t.text}`} />
      <div className="min-w-0 flex-1">
        {title && <p className={`font-medium ${t.text}`}>{title}</p>}
        <div className={`text-sm ${title ? 'text-ds-text' : `font-medium ${t.text}`}`}>{children}</div>
        {action && <div className="mt-3">{action}</div>}
      </div>
    </div>
  );
}

/* ---------- Status ---------- */

type StatusTone = 'success' | 'danger' | 'accent' | 'muted';

const dotTones: Record<StatusTone, string> = {
  success: 'bg-ds-success',
  danger: 'bg-ds-danger',
  accent: 'bg-ds-accent',
  muted: 'bg-ds-border-strong',
};

/** 6px dot + short uppercase label ("ACTIVE", "FAILED"). Preferred over coloured pill badges. */
export function StatusDot({ tone, label }: { tone: StatusTone; label: string }) {
  return (
    <span className="inline-flex items-center gap-2 text-[11px] font-medium uppercase tracking-[0.06em] text-ds-muted">
      <span className={`h-1.5 w-1.5 rounded-full ${dotTones[tone]}`} aria-hidden="true" />
      {label}
    </span>
  );
}

/** Small neutral chip for codes, categories, filters. Pill variant for filter/prompt chips. */
export function Chip({ children, pill = false }: { children: ReactNode; pill?: boolean }) {
  return (
    <span
      className={`inline-flex items-center border border-ds-border bg-ds-canvas px-2 py-0.5 text-[12px] font-medium text-ds-muted ${
        pill ? 'rounded-full px-3 py-1 text-[13px]' : 'rounded-ds-sm'
      }`}
    >
      {children}
    </span>
  );
}
