---
description: Visual design system — tokens, type, layout, components and states so every generated UI looks like one product. Only applies when docs/SCREENS.md exists.
globs: web/**,docs/SCREENS.md
alwaysApply: false
---

# Design system

**Applies only when `docs/SCREENS.md` exists** (same switch as `harness/rules/ui.md`). `ui.md` says what each screen
must do; this file says how it must look.

**Direction:** quiet surfaces, one accent colour, monochrome everywhere else. Hierarchy comes from hairline
borders and a canvas → card surface step, never from shadows, gradients or extra colours. Light and dark themes
share the same structure. When in doubt, remove decoration.

## Source files (do not invent your own)

`/scaffold` copies these from `harness/design/` into `web/`. Build with them; do not restyle them per screen.

| From `harness/design/` | To `web/` | What |
|---|---|---|
| `tokens.css` | `src/styles/tokens.css` | CSS variables (light + dark), base styles, focus ring, skeleton shimmer |
| `tailwind.preset.cjs` | `tailwind.preset.cjs` | `ds-*` colours, radii, max width, no shadows, motion |
| `tokens.ts` | `src/design/tokens.ts` | Palette for charts/SVG, `withAlpha`, `SERIES_COLORS`, theme helpers |
| `components/*` | `src/components/ui/*` | Kit: `Button`, `Card`/`CardHeader`/`StatCard`, `Input`/`Select`/`Toggle`, `DataTable`, `Dialog`, `Alert`, `EmptyState`, `Skeleton*`, `Spinner`, `StatusDot`, `Chip`, `Icon`, `IconWell`, `AppShell`, `PageShell`, `NarrowShell`, `BrandMark`, `ThemeToggle` |

Import from `@/components/ui` (or the relative path). If a screen needs a piece the kit lacks, add it to
`src/components/ui/` using the same tokens and class patterns, not inline in the page.

## Colour

Use only the `ds-*` Tailwind colours (`bg-ds-card`, `text-ds-muted`, `border-ds-border`, ...). Tailwind's default
palette (`blue-500`, `gray-100`, `emerald-*`, ...) and raw hex values in components are off-system.

| Role | Class | Use for |
|---|---|---|
| Canvas | `bg-ds-canvas` | Page background, table header row, input fill, hover on ghost items |
| Card | `bg-ds-card` | Cards, panels, top bar, page header band, dialogs |
| Border | `border-ds-border` | Every hairline: card edges, dividers, inputs, table rows |
| Border strong | `border-ds-border-strong` | Input hover, toggle track off |
| Text | `text-ds-text` | Headings, values, body |
| Muted | `text-ds-muted` | Labels, descriptions, meta, table headers, inactive nav |
| Accent | `bg-ds-accent` / `text-ds-accent-text` | Primary button, active nav, links, brand mark, focus ring |
| Accent soft | `bg-ds-accent-soft` + `border-ds-accent-border` | Active nav fill, accent icon wells |
| Success | `text-ds-success` (+ `-soft`, `-border`) | Positive change, "done/active" status, success banner |
| Danger | `text-ds-danger` (+ `-soft`, `-border`) | Errors, negative change, destructive actions |

1. **One accent action per screen.** The accent is for the main call to action, the active nav item, links and
   the brand mark. Do not colour icons, badges, charts and headings blue as decoration.
2. **Success and danger are the only other saturated colours**, and only when they carry that meaning. Pair them
   with text or a sign (`+3.1%`, `FAILED`): meaning is never colour alone.
3. **No purple, teal, orange, gradients, glow, neon, or gradient text.** No per-feature colour coding.
4. Accent as text uses `text-ds-accent-text` (lighter in dark mode so it passes contrast).
5. Every pair in `tokens.css` passes WCAG AA in both themes. If you change a value, re-check contrast; axe runs in e2e.

## Typography

Inter (`@fontsource/inter`, weights 400 and 500 only), imported once in `main.tsx`. Weight 500 for titles; avoid
600–800 in UI chrome.

| Role | Classes |
|---|---|
| Page title (h1) | `text-[28px] sm:text-[30px] font-medium tracking-tight` |
| Card / section title (h2) | `text-lg font-medium tracking-tight` (16–20px) |
| Body | `text-[15px] leading-relaxed` |
| Secondary body | `text-sm text-ds-muted` |
| Label / meta | `text-[13px] font-medium text-ds-muted` |
| Eyebrow / table header / status | `text-xs` or `text-[11px] font-medium uppercase tracking-wider text-ds-muted` |
| Hero number | `text-3xl`–`text-5xl font-medium tracking-tight tabular-nums` |

- Every number that can change (money, counts, %, dates in tables) uses `tabular-nums` (the body sets it by default).
- One `h1` per screen (from `PageShell`). Headings go in order; do not skip levels for size.
- Copy is plain and factual: no hype words, no emoji as UI. Status labels are short: `ACTIVE`, `PENDING`, `FAILED`.

## Layout and spacing

- Content max width `max-w-ds` (1180px), centred, `px-6`. Narrow forms (login, settings, single-form screens)
  use `NarrowShell` (max 480px).
- Spacing steps: 8 / 12 / 16 / 20 / 24 / 32 / 48 / 56px (`gap-2`, `gap-3`, `gap-4`, `gap-5`, `gap-6`, `gap-8`,
  `py-12`, `py-14`). Section rhythm: `space-y-6` between cards on a page.
- Card padding: `p-6` (24px). Table cells: `px-4 py-3`.
- **Lead with one thing.** A summary or dashboard screen opens with one hero figure (`StatCard`) or the single most
  important list, then secondary cards. One job per section: a title, one muted sentence, then content.
- Grids: `grid gap-6 md:grid-cols-2 lg:grid-cols-3` for cards. Mobile first; every screen works at 375px wide.

## Shape and elevation

| Element | Radius | Border | Shadow |
|---|---|---|---|
| Chips, badges, small wells | `rounded-ds-sm` (6px) | 1px | none |
| Buttons, inputs, nav items | `rounded-ds` (10px) | secondary: 1px | none |
| Cards, panels, tables, alerts | `rounded-ds-md` (12px) | 1px `ds-border` | none |
| Dialogs, large CTA cards | `rounded-ds-lg` (16px) | 1px | none |
| Filter / prompt chips, toggles | `rounded-full` | 1px | none |

Shadow utilities are set to `none` in the preset on purpose. Never nest a card inside a card; use a hairline
divider or a canvas-filled row instead.

## App shell and navigation

- `AppShell`: sticky top bar on `bg-ds-card` with a bottom hairline, height 64px. Brand (`BrandMark` + app name,
  19px / 500) on the left, nav on the right, then a divider, `ThemeToggle` and the account/logout control.
- Nav items: icon (18px) + label, `rounded-ds px-3 py-2 text-sm font-medium`. Active: `bg-ds-accent-soft
  text-ds-accent-text`. Inactive: `text-ds-muted`, hover `bg-ds-canvas`.
- Below `md` the nav moves to a fixed bottom bar; page content gets `pb-20` so nothing hides behind it.
- Every screen renders inside `PageShell`: a card-coloured header band (h1, muted description, actions on the
  right) and content at max width below it.
- Theme: follows the OS until the user picks one; the choice is saved in `localStorage` (`theme`). Add this
  script to `web/index.html` `<head>` so there is no light/dark flash on load:

  ```html
  <script>
    (function () {
      var t = null;
      try { t = localStorage.getItem('theme'); } catch (e) {}
      if (t !== 'light' && t !== 'dark') {
        t = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
      }
      document.documentElement.setAttribute('data-theme', t);
    })();
  </script>
  ```

## Components

**Buttons** (`Button`): `primary` (accent fill, white text) for the one main action; `secondary` (1px border,
transparent) for everything else beside it; `ghost` for toolbar and low-emphasis actions; `danger` (outlined,
danger-soft fill) for destructive actions, always behind a confirm `Dialog`. Sizes `sm` / `md` / `lg`. Pass
`loading` while a request is in flight (disables and shows a spinner). In a button group: secondary first, primary
last. No gradients, shine, scale-on-hover or icon-only primaries.

**Cards** (`Card`, `CardHeader`, `StatCard`): card fill, 1px border, radius 12, `p-6`. A card holding a table or
list uses `flush` plus `CardHeader` (title, muted description, actions). Clickable cards use `interactive`
(border shifts toward accent; no shadow, no lift).

**Forms** (`Input`, `Select`, `Toggle`): visible label above every control (13px / 500 muted), canvas fill, 1px
border, radius 10, `px-3.5 py-3`, focus turns the border accent. Hints are muted 13px below. Errors (zod or the
API's field errors) show below the field in `text-ds-danger` with `role="alert"` and set `aria-invalid`. One column
on mobile; related short fields may share a row on `md+`. Form actions bottom-right: Cancel (secondary), Submit (primary).

**Tables** (`DataTable` inside `<Card flush>`): canvas header row with 12px uppercase muted headers, hairline row
dividers, `text-[14px]` cells, numbers right-aligned and tabular, row hover `bg-ds-canvas`, horizontal scroll on
small screens, low-priority columns `hideOnMobile`. Every table has a caption (visually hidden is fine). Over ~20
rows, paginate with the API's `limit`/`offset` and secondary `sm` buttons.

**Lists / key-value rows:** `divide-y divide-ds-border`; label muted on the left, value `font-medium` on the right.

**Status** (`StatusDot`): 6px dot + 11px uppercase label. Prefer it over coloured pill badges. Tones: success
(active, done), danger (failed), accent (in progress), muted (inactive, draft).

**Chips** (`Chip`): neutral (canvas fill, border, muted text) for codes, tags and categories; `pill` for filters.

**Icons** (`Icon`, `IconWell`): one set only, Line Awesome via `react-icons/lia`, registered by semantic name in
`Icon.tsx`. 16–20px in chrome, 18px in wells. Feature and section icons sit in an `IconWell` (tinted square,
accent tone by default, one tone family per screen). Decorative icons are `aria-hidden`; icon-only buttons have
`aria-label`. No emoji as icons, no second icon library, no multi-colour icon grids.

**Dialogs** (`Dialog`): native `<dialog>` (traps focus, Esc closes, focus returns). Card surface, radius 16,
header with title and close button, footer with actions. Use for confirms and short forms only; longer flows get
their own screen.

**Charts:** gridlines in `ds-border`, labels muted, one series in the accent; more series use `SERIES_COLORS`
(accent → blue steps → slate). Success/danger only for positive/negative meaning. No 3D, no gradient fills, no
rainbow legends. Read colours from `tokens.ts` (`getPalette(getAppliedTheme())`) and redraw on the `themechange` event.

## The four states (how they look)

`ui.md` requires every screen to handle these. Render each inside the same card or region the data will occupy,
so the layout does not jump.

| State | Pattern |
|---|---|
| Loading | `SkeletonCard` / `SkeletonRows` shaped like the content (`role="status"`). `Spinner` only inside buttons or tiny regions. Never a blank page or a full-page spinner after first load. |
| Empty | `EmptyState`: muted icon well, one-line title, one muted sentence, one primary or secondary action ("No events yet" + "Create event"). |
| Error | `Alert tone="error"` with the API's `message`, plus a secondary "Try again" button when a retry makes sense. 404 → an `EmptyState`-style not-found view with a link back. |
| Success | The data. After a write: `Alert tone="success"` (or an inline confirmation next to the action) that says what happened, and the list/detail updated. |

## Motion

At most 2–3 motions per screen: page `animate-fade-in` (from `PageShell`), `Dialog` scale-in, colour transitions
on hover (200ms) and theme switch (300ms). No bounce, float, pulse or continuous shimmer outside loading
skeletons. `prefers-reduced-motion` is respected by `tokens.css`.

## Checklist (each `/ui-slice`)

- [ ] Only `ds-*` colours; no Tailwind default palette, no raw hex in components.
- [ ] One primary (accent) action on the screen; everything else secondary/ghost.
- [ ] Inside `AppShell` + `PageShell` (or `NarrowShell` for auth/single forms); one `h1`.
- [ ] Inter 400/500; titles `font-medium`; numbers `tabular-nums`.
- [ ] Radius 10 controls, 12 cards, 16 dialogs; 1px hairlines; no shadows; no card inside a card.
- [ ] Loading / empty / error / success use the kit patterns above, in place, with no layout jump.
- [ ] Icons from `Icon` only, feature icons in an `IconWell`, one tone family.
- [ ] Looks right in light and dark (e2e screenshot in the default theme; spot-check the other) and at 375px wide.
- [ ] No purple/teal/gradients/glow/emoji, no decorative motion.
