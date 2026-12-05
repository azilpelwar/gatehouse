import { errors } from '../../lib/errors.js';

/**
 * One CSV record: its fields, whether it is a fully blank line (ignored and not counted, D-040), and whether it broke
 * the syntax in a way that still left its end unambiguous (`malformed`: reported as a row error, D-080).
 */
export type CsvRecord = { fields: string[]; blank: boolean; malformed: boolean };

/**
 * Decodes the upload as strict UTF-8 (invalid bytes → 400) and drops one leading BOM (D-040). An empty file → 400.
 */
export function decodeUtf8(data: Buffer): string {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
  } catch {
    throw errors.validation('file: must be UTF-8 text');
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  if (text.length === 0) throw errors.validation('file: must not be empty');
  return text;
}

/**
 * RFC 4180 parser (D-040, D-080). Records end at `\n`, `\r\n` (or a lone `\r`); a quoted field may hold commas,
 * line ends and `""` for a quote, so a quoted multi-line record is one record. A quote inside an unquoted field is
 * kept as text. A line with nothing on it (or only spaces/tabs, unquoted) is `blank`. A final line end does not
 * start another record.
 *
 * Recovery (D-080): text other than spaces/tabs after a closing quote makes the record `malformed`. If the rest of
 * that physical line holds no `"`, the record plainly ends at the next line end: it is skipped to there and parsing
 * goes on. If it holds a `"`, where the record ends depends on how that quote is read, so the whole file is 400.
 * An unterminated quoted field is 400 too (everything after it would be one field).
 */
export function parseCsv(text: string): CsvRecord[] {
  const records: CsvRecord[] = [];
  let fields: string[] = [];
  let field = '';
  let quotedRecord = false; // any field of the current record was quoted
  let malformed = false;
  let i = 0;
  const n = text.length;

  const endField = () => {
    fields.push(field);
    field = '';
  };
  const endRecord = () => {
    endField();
    const blank = fields.length === 1 && !quotedRecord && fields[0]!.trim() === '';
    records.push({ fields, blank, malformed });
    fields = [];
    quotedRecord = false;
    malformed = false;
  };

  while (i < n) {
    const c = text[i]!;
    if (c === '"' && field.length === 0 && isFieldStart(text, i)) {
      // Quoted field: read to the closing quote.
      quotedRecord = true;
      i++;
      for (;;) {
        if (i >= n) throw errors.validation('file: unterminated quoted field');
        const q = text[i]!;
        if (q === '"') {
          if (text[i + 1] === '"') {
            field += '"';
            i += 2;
            continue;
          }
          i++;
          break;
        }
        field += q;
        i++;
      }
      // After the closing quote: optional spaces/tabs, then a comma, a line end or the end of the file.
      while (i < n && (text[i] === ' ' || text[i] === '\t')) i++;
      if (i < n && text[i] !== ',' && text[i] !== '\n' && text[i] !== '\r') {
        let eol = i;
        while (eol < n && text[eol] !== '\n' && text[eol] !== '\r') eol++;
        if (text.slice(i, eol).includes('"')) {
          throw errors.validation('file: malformed CSV (text after a closing quote, record end is ambiguous)');
        }
        malformed = true;
        i = eol; // the record ends at this line end; its fields are not used
      }
      continue;
    }
    if (c === ',') {
      endField();
      i++;
    } else if (c === '\n') {
      endRecord();
      i++;
    } else if (c === '\r') {
      endRecord();
      i += text[i + 1] === '\n' ? 2 : 1;
    } else {
      field += c;
      i++;
    }
  }
  // The last record when the file doesn't end with a line end.
  if (field.length > 0 || fields.length > 0 || quotedRecord) endRecord();
  return records;
}

/** A `"` opens a quoted field only as the field's first character. */
function isFieldStart(text: string, i: number): boolean {
  if (i === 0) return true;
  const prev = text[i - 1];
  return prev === ',' || prev === '\n' || prev === '\r';
}
