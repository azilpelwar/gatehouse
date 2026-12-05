import type { ReactNode } from 'react';

type Tone = 'accent' | 'muted' | 'success' | 'danger';

const tones: Record<Tone, string> = {
  accent: 'bg-ds-accent-soft border-ds-accent-border text-ds-accent-text',
  muted: 'bg-ds-canvas border-ds-border text-ds-muted',
  success: 'bg-ds-success-soft border-ds-success-border text-ds-success',
  danger: 'bg-ds-danger-soft border-ds-danger-border text-ds-danger',
};

const sizes = { sm: 'h-8 w-8 rounded-[8px]', md: 'h-9 w-9 rounded-[9px]', lg: 'h-14 w-14 rounded-ds-md' } as const;

/**
 * Tinted square that holds a feature icon. Feature icons never sit naked on the page.
 * One tone family per screen (usually accent); success/danger only when the meaning is success/error.
 */
export function IconWell({
  tone = 'accent',
  size = 'md',
  children,
}: {
  tone?: Tone;
  size?: keyof typeof sizes;
  children: ReactNode;
}) {
  return (
    <div className={`flex shrink-0 items-center justify-center border ${tones[tone]} ${sizes[size]}`}>
      {children}
    </div>
  );
}
