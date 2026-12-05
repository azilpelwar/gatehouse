import { useEffect, useRef, type ReactNode } from 'react';
import { Icon } from './Icon';

/**
 * Modal dialog on the native <dialog> element: showModal() traps focus, Esc closes, and focus returns
 * to the opener. Card surface, radius 16, hairline border, no shadow.
 */
export function Dialog({
  open,
  onClose,
  title,
  children,
  footer,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  /** Buttons, right-aligned: secondary (Cancel) then primary. */
  footer?: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) el.showModal?.();
    if (!open && el.open) el.close?.();
  }, [open]);

  return (
    <dialog
      ref={ref}
      onClose={onClose}
      aria-labelledby="dialog-title"
      className="w-full max-w-lg rounded-ds-lg border border-ds-border bg-ds-card p-0 text-ds-text backdrop:bg-black/50 open:animate-scale-in"
    >
      <div className="flex items-center justify-between border-b border-ds-border px-6 py-4">
        <h2 id="dialog-title" className="text-lg font-medium tracking-tight">
          {title}
        </h2>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close"
          className="rounded-ds p-1.5 text-ds-muted hover:bg-ds-canvas hover:text-ds-text"
        >
          <Icon name="close" size={18} />
        </button>
      </div>
      <div className="px-6 py-5">{children}</div>
      {footer && <div className="flex justify-end gap-2 border-t border-ds-border px-6 py-4">{footer}</div>}
    </dialog>
  );
}
