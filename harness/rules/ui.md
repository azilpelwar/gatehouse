---
description: UI rules — screens, API client, states, accessibility, UI tests. Only applies when docs/SCREENS.md exists.
globs: web/**,docs/SCREENS.md
alwaysApply: false
---

# UI

**This rule applies only when `docs/SCREENS.md` exists.** That file is created by `/spec-to-plan` when SPEC.md asks
for a user interface, and it is what switches the UI layer on everywhere else (scaffold, checks, hooks).
API-only projects ignore this file. How screens look (tokens, layout, components, state patterns) is in
`harness/rules/design-system.md`.

## Source of truth
- SPEC.md says what users can do. `docs/SCREENS.md` lists the screens, their routes, the API calls each one makes,
  and their states. `docs/API.md` is the only contract the UI talks to: the UI never invents fields or endpoints.
- If a screen needs data the API does not return, change the API first (with tests), then the UI.

## Structure (inside `web/`)
- `src/api/client.ts`: one typed `fetch` wrapper. Base path `/api` (proxied to the API in dev and in Docker).
  Parses the API's error shape into a typed `ApiError`. Attaches the auth token. No other file calls `fetch`.
- `src/api/types.ts`: request and response types copied exactly from `docs/API.md` (same field names).
- `src/pages/<Screen>.tsx` one per screen in SCREENS.md; `src/components/ui/` is the design-system kit,
  `src/components/` for other shared pieces;
  `src/hooks/` for TanStack Query hooks (`useEvents()`, `useCreateHold()`), one per API call.
- Routes in one place (`src/router.tsx`), matching the routes in SCREENS.md.

## Every screen handles
1. Loading: skeleton or spinner, no layout jump.
2. Empty: a clear message and the next action ("No events yet. Create one").
3. Error: the API's `message` shown to the user; 401 sends to login; 404 shows a not-found view; never a blank page.
4. Success: the data, and for writes a visible confirmation. Disable submit buttons while a request is in flight
   (no double submits).

## Forms
- Validate on the client with the same limits as the API (length, range, required) using zod, and still show
  the API's validation errors next to the right field if the server rejects it.
- Never trust the client: the API validates everything again.

## Security
- No secrets in the browser bundle. Only `VITE_*` variables reach the client, and none of them are secret.
- Render user content as text. No `dangerouslySetInnerHTML`. No building URLs from unescaped input.
- Store the auth token in memory (plus `sessionStorage` if a reload must keep the session); log out on 401.

## Accessibility (checked by axe in e2e)
- Every input has a `<label>`. Buttons are `<button>`, links are `<a>`. Icon-only buttons have `aria-label`.
- Everything works with the keyboard; focus is visible; dialogs trap and return focus.
- Colour contrast meets WCAG AA. Errors are announced (`role="alert"`), not shown by colour alone.

## Tests
- Component tests (Vitest + Testing Library, `web/src/**/*.test.tsx`): each screen's loading, empty, error and
  success states with the API client mocked at the `client.ts` boundary. Query by role and label, not by class.
- End-to-end tests (Playwright, `web/e2e/<screen>.spec.ts`) against the real API and database: the main user flow
  of each screen, one failure path, and an axe scan (`@axe-core/playwright`) with no serious or critical violations.
- Each e2e spec saves a screenshot of the screen's main state to `.harness/screenshots/<screen>.png`
  (gitignored) so the human can see it without opening the app.
- Use `getByRole` / `getByLabel` locators; no fixed `waitForTimeout`.
