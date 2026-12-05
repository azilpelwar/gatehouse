// CSV export encoding (D-038, D-078). Every cell is double-quoted with `"` doubled, and records end with CRLF
// (RFC 4180), so commas, quotes and embedded newlines round-trip.
//
// Formula injection (OWASP "CSV Injection"): a cell a spreadsheet could evaluate gets a leading `'`, which Excel and
// Google Sheets treat as "this is text". A cell is guarded when
//   - its first character is a control or invisible format character (TAB, CR, LF and every other C0/C1 control,
//     zero-width and bidi marks, word joiner, BOM): spreadsheets may drop or skip it; or
//   - after its WHOLE leading run of whitespace (ASCII or Unicode, e.g. NBSP, U+3000), controls and invisible format
//     characters, in any mix and order, the first character is a formula trigger: `=` `+` `-` `@`, their full-width
//     forms `＝` `＋` `－` `＠` (U+FF1D, U+FF0B, U+FF0D, U+FF20; East Asian input methods produce these and spreadsheets
//     normalise them to formulas) or their small forms `﹦` `﹢` `﹣` `﹫` (U+FE66, U+FE62, U+FE63, U+FE6B) (D-078).
// The cell text is otherwise unchanged: the `'` is the only addition, then the usual quoting.

const FORMULA_TRIGGER = /^[=+\-@\uFF1D\uFF0B\uFF0D\uFF20\uFE66\uFE62\uFE63\uFE6B]/u;
const LEADING_CONTROL = /^[\p{Cc}\p{Cf}]/u;
/** Everything a spreadsheet may skip before reading a formula: whitespace, controls, invisible format characters. */
const LEADING_INERT = /^[\s\p{Zs}\p{Cc}\p{Cf}]+/u;

/** True if a spreadsheet could treat this cell as a formula (see above). */
export function needsFormulaGuard(value: string): boolean {
  if (LEADING_CONTROL.test(value)) return true;
  return FORMULA_TRIGGER.test(value.replace(LEADING_INERT, ''));
}

export function csvCell(value: string): string {
  const safe = needsFormulaGuard(value) ? `'${value}` : value;
  return `"${safe.replace(/"/g, '""')}"`;
}

export function csvRecord(cells: string[]): string {
  return `${cells.map(csvCell).join(',')}\r\n`;
}

export const ATTENDEES_CSV_HEADER = ['ticket_id', 'email', 'name', 'ticket_type', 'status', 'checked_in_at'];
