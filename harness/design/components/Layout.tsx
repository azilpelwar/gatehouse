import { useState, type ReactNode } from 'react';
import { Icon, type IconName } from './Icon';
import { applyTheme, getAppliedTheme, type ThemeName } from '../../design/tokens';

/* ---------- Brand mark ---------- */

/** Solid accent square with a white glyph: the only solid-accent icon in the product. */
export function BrandMark({ size = 32, icon = 'home' }: { size?: number; icon?: IconName }) {
  return (
    <span
      className="inline-flex shrink-0 items-center justify-center bg-ds-accent text-white"
      style={{ width: size, height: size, borderRadius: Math.max(6, Math.round(size / 4)) }}
      aria-hidden="true"
    >
      <Icon name={icon} size={Math.round(size * 0.56)} />
    </span>
  );
}

/* ---------- Theme toggle ---------- */

export function ThemeToggle() {
  const [theme, setTheme] = useState<ThemeName>(() => getAppliedTheme());
  const next: ThemeName = theme === 'dark' ? 'light' : 'dark';
  return (
    <button
      type="button"
      onClick={() => {
        applyTheme(next);
        setTheme(next);
      }}
      aria-label={`Switch to ${next} theme`}
      className="rounded-ds p-2 text-ds-muted transition-colors hover:bg-ds-canvas hover:text-ds-text"
    >
      <Icon name={theme === 'dark' ? 'sun' : 'moon'} size={18} />
    </button>
  );
}

/* ---------- App shell ---------- */

export interface NavItem {
  to: string;
  label: string;
  icon: IconName;
}

/**
 * Sticky top bar on the card surface: brand left, nav centre-right, theme toggle + account at the end.
 * On small screens the nav moves to a fixed bottom bar. Pass your router's link component through
 * `renderLink` so navigation stays client-side (e.g. React Router's NavLink).
 */
export function AppShell({
  appName,
  nav,
  activePath,
  renderLink,
  account,
  children,
}: {
  appName: string;
  nav: NavItem[];
  activePath: string;
  renderLink: (item: NavItem, className: string, content: ReactNode) => ReactNode;
  account?: ReactNode;
  children: ReactNode;
}) {
  const isActive = (to: string) => activePath === to || activePath.startsWith(`${to}/`);
  const linkClass = (to: string) =>
    `flex items-center gap-2 rounded-ds px-3 py-2 text-sm font-medium transition-colors duration-200 ${
      isActive(to) ? 'bg-ds-accent-soft text-ds-accent-text' : 'text-ds-muted hover:bg-ds-canvas hover:text-ds-text'
    }`;

  return (
    <div className="min-h-screen bg-ds-canvas">
      <header className="sticky top-0 z-40 border-b border-ds-border bg-ds-card">
        <div className="mx-auto flex h-16 max-w-ds items-center justify-between px-6">
          <div className="flex items-center gap-2.5">
            <BrandMark />
            <span className="text-[19px] font-medium tracking-tight text-ds-text">{appName}</span>
          </div>
          <nav aria-label="Main" className="hidden items-center gap-1 md:flex">
            {nav.map((item) => (
              <span key={item.to}>
                {renderLink(
                  item,
                  linkClass(item.to),
                  <>
                    <Icon name={item.icon} size={18} />
                    <span>{item.label}</span>
                  </>,
                )}
              </span>
            ))}
            <div className="ml-4 flex items-center gap-3 border-l border-ds-border pl-4">
              <ThemeToggle />
              {account}
            </div>
          </nav>
          <div className="flex items-center gap-3 md:hidden">
            <ThemeToggle />
            {account}
          </div>
        </div>
      </header>

      <nav
        aria-label="Main mobile"
        className="fixed inset-x-0 bottom-0 z-40 grid gap-0.5 border-t border-ds-border bg-ds-card px-1 py-1.5 md:hidden"
        style={{ gridTemplateColumns: `repeat(${nav.length}, minmax(0, 1fr))` }}
      >
        {nav.map((item) => (
          <span key={item.to}>
            {renderLink(
              item,
              `${linkClass(item.to)} flex-col !gap-1 !px-1 text-[11px]`,
              <>
                <Icon name={item.icon} size={18} />
                <span>{item.label}</span>
              </>,
            )}
          </span>
        ))}
      </nav>

      <main className="pb-20 md:pb-0">{children}</main>
    </div>
  );
}

/* ---------- Page ---------- */

/** Every screen: header band (title 28–30px / 500, muted description, actions right), then content at max width. */
export function PageShell({
  title,
  description,
  actions,
  children,
}: {
  title: ReactNode;
  description?: ReactNode;
  /** At most one primary Button here; the rest secondary/ghost. */
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="animate-fade-in">
      <div className="border-b border-ds-border bg-ds-card">
        <div className="mx-auto flex max-w-ds flex-wrap items-start justify-between gap-4 px-6 py-6">
          <div className="min-w-0">
            <h1 className="text-[28px] font-medium tracking-tight text-ds-text sm:text-[30px]">{title}</h1>
            {description && <p className="mt-1.5 max-w-2xl text-[15px] leading-relaxed text-ds-muted">{description}</p>}
          </div>
          {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
        </div>
      </div>
      <div className="mx-auto max-w-ds space-y-6 px-6 py-8">{children}</div>
    </div>
  );
}

/** Narrow centred column for auth, settings and single forms: one card, one primary button. */
export function NarrowShell({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-screen items-center justify-center bg-ds-canvas px-4 py-12">
      <div className="w-full max-w-[480px] animate-fade-in">{children}</div>
    </div>
  );
}
