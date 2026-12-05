import type { ReactNode } from 'react';

export interface Column<T> {
  key: string;
  header: string;
  cell: (row: T) => ReactNode;
  /** Numbers, money, dates: right-aligned, tabular. */
  numeric?: boolean;
  /** Hide below the `md` breakpoint. */
  hideOnMobile?: boolean;
}

/**
 * Table inside a flush Card: canvas header row with 12px uppercase muted labels, hairline rows,
 * tabular numbers right-aligned, horizontal scroll on small screens. Put loading/empty states
 * in place of the table, inside the same card, so the layout does not jump.
 */
export function DataTable<T>({
  caption,
  columns,
  rows,
  rowKey,
}: {
  caption: string;
  columns: Column<T>[];
  rows: T[];
  rowKey: (row: T) => string;
}) {
  const align = (c: Column<T>) => (c.numeric ? 'text-right tabular-nums' : 'text-left');
  const hide = (c: Column<T>) => (c.hideOnMobile ? 'hidden md:table-cell' : '');
  return (
    <div className="overflow-x-auto">
      <table className="w-full divide-y divide-ds-border">
        <caption className="sr-only">{caption}</caption>
        <thead className="bg-ds-canvas">
          <tr>
            {columns.map((c) => (
              <th
                key={c.key}
                scope="col"
                className={`px-4 py-3 text-xs font-medium uppercase tracking-wider text-ds-muted ${align(c)} ${hide(c)}`}
              >
                {c.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-ds-border">
          {rows.map((row) => (
            <tr key={rowKey(row)} className="transition-colors hover:bg-ds-canvas">
              {columns.map((c) => (
                <td key={c.key} className={`px-4 py-3 text-[14px] text-ds-text ${align(c)} ${hide(c)}`}>
                  {c.cell(row)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
