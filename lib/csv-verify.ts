import { createHash } from 'node:crypto';

export type CsvLineEnding = 'crlf' | 'lf' | 'mixed' | 'none';
export type FormulaSafety = 'safe' | 'neutralized' | 'dangerous';

export interface CsvParseError {
  code:
    | 'UNCLOSED_QUOTE'
    | 'INVALID_CHAR_AFTER_QUOTE'
    | 'UNESCAPED_QUOTE'
    | 'BARE_CR'
    | 'RAGGED_ROW'
    | 'EMPTY_CSV'
    | 'DUPLICATE_HEADER';
  row: number;
  column: number;
  message: string;
}

export interface ParsedCsv {
  sha256: string;
  byteLength: number;
  hasBom: boolean;
  lineEnding: CsvLineEnding;
  headers: string[];
  rows: Array<Record<string, string>>;
  rawRows: string[][];
  errors: CsvParseError[];
}

export interface FormulaFinding {
  row: number;
  column: string;
  value: string;
  safety: 'dangerous';
}

export interface CsvOracleSpec {
  expectedColumns: string[];
  expectedRows: Array<Record<string, string>>;
  forbiddenColumns?: string[];
  excludedValues?: string[];
  requireFormulaSafe?: boolean;
  forbidEmailPattern?: boolean;
  /** When true, expected row values may be un-neutralized formulas while actual cells must be neutralized with leading "'". */
  acceptNeutralizedExpected?: boolean;
}

export interface CsvViolation {
  code:
    | 'PARSE_ERROR'
    | 'HEADER_MISMATCH'
    | 'FORBIDDEN_COLUMN'
    | 'ROW_COUNT_MISMATCH'
    | 'CELL_MISMATCH'
    | 'EXCLUDED_VALUE_LEAK'
    | 'FORBIDDEN_EMAIL_LEAK'
    | 'DANGEROUS_FORMULA_CELL';
  message: string;
  row?: number;
  column?: string;
}

export interface CsvVerificationResult {
  ok: boolean;
  sha256: string;
  byteLength: number;
  hasBom: boolean;
  lineEnding: CsvLineEnding;
  headers: string[];
  rowCount: number;
  rows: Array<Record<string, string>>;
  formulaFindings: FormulaFinding[];
  violations: CsvViolation[];
}

const FORMULA_TRIGGER_RE = /^[=+\-@\t\r]/;
const NEUTRALIZED_FORMULA_RE = /^'[=+\-@\t\r]/;
const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;

export function classifyFormulaCell(value: string): FormulaSafety {
  if (NEUTRALIZED_FORMULA_RE.test(value)) return 'neutralized';
  if (FORMULA_TRIGGER_RE.test(value)) return 'dangerous';
  return 'safe';
}

export function neutralizeFormulaCell(value: string): string {
  return classifyFormulaCell(value) === 'dangerous' ? `'${value}` : value;
}

export function escapeCsvField(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

export function serializeCsvRfc4180(
  headers: string[],
  rows: Array<Record<string, string>>,
  opts: { lineEnding?: '\r\n' | '\n'; neutralizeFormulas?: boolean; bom?: boolean } = {},
): Buffer {
  const eol = opts.lineEnding ?? '\r\n';
  const neutralize = opts.neutralizeFormulas ?? true;
  const encodeCell = (v: string) => escapeCsvField(neutralize ? neutralizeFormulaCell(v) : v);
  const lines: string[] = [headers.map((h) => encodeCell(h)).join(',')];
  for (const row of rows) {
    lines.push(
      headers
        .map((h) => encodeCell(Object.prototype.hasOwnProperty.call(row, h) ? (row[h] ?? '') : ''))
        .join(','),
    );
  }
  const body = lines.join(eol) + eol;
  const buf = Buffer.from(body, 'utf8');
  return opts.bom ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), buf]) : buf;
}

function detectLineEndingOutsideQuotes(text: string): CsvLineEnding {
  let inQuotes = false;
  let crlf = 0;
  let lf = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') i++;
        else inQuotes = false;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === '\r' && text[i + 1] === '\n') {
      crlf++;
      i++;
    } else if (ch === '\n') {
      lf++;
    }
  }
  if (crlf > 0 && lf > 0) return 'mixed';
  if (crlf > 0) return 'crlf';
  if (lf > 0) return 'lf';
  return 'none';
}

function parseRawCsvGrid(text: string): { grid: string[][]; errors: CsvParseError[] } {
  const errors: CsvParseError[] = [];
  const grid: string[][] = [];
  if (text.length === 0) {
    errors.push({ code: 'EMPTY_CSV', row: 0, column: 0, message: 'CSV payload is empty' });
    return { grid, errors };
  }

  let row: string[] = [];
  let cell = '';
  let inQuotes = false;
  let fieldStart = true;
  let justClosedQuote = false;
  let rowIndex = 0;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
          justClosedQuote = true;
        }
      } else {
        cell += ch;
      }
      continue;
    }

    if (justClosedQuote) {
      if (ch === ',') {
        row.push(cell);
        cell = '';
        fieldStart = true;
        justClosedQuote = false;
        continue;
      }
      if (ch === '\r' && text[i + 1] === '\n') {
        i++;
        row.push(cell);
        grid.push(row);
        row = [];
        cell = '';
        rowIndex++;
        fieldStart = true;
        justClosedQuote = false;
        continue;
      }
      if (ch === '\n') {
        row.push(cell);
        grid.push(row);
        row = [];
        cell = '';
        rowIndex++;
        fieldStart = true;
        justClosedQuote = false;
        continue;
      }
      errors.push({
        code: 'INVALID_CHAR_AFTER_QUOTE',
        row: rowIndex,
        column: row.length,
        message: `Unexpected character ${JSON.stringify(ch)} after closing quote at row ${rowIndex} col ${row.length}`,
      });
      cell += ch;
      justClosedQuote = false;
      continue;
    }

    if (ch === '"') {
      if (fieldStart) {
        inQuotes = true;
        fieldStart = false;
        continue;
      }
      errors.push({
        code: 'UNESCAPED_QUOTE',
        row: rowIndex,
        column: row.length,
        message: `Unexpected quote inside unquoted field at row ${rowIndex} col ${row.length}`,
      });
    }

    if (ch === ',') {
      row.push(cell);
      cell = '';
      fieldStart = true;
      continue;
    }

    if (ch === '\r') {
      if (text[i + 1] === '\n') {
        i++;
        row.push(cell);
        grid.push(row);
        row = [];
        cell = '';
        rowIndex++;
        fieldStart = true;
        continue;
      }
      errors.push({
        code: 'BARE_CR',
        row: rowIndex,
        column: row.length,
        message: `Bare carriage return outside quoted field at row ${rowIndex} col ${row.length}`,
      });
      cell += ch;
      fieldStart = false;
      continue;
    }

    if (ch === '\n') {
      row.push(cell);
      grid.push(row);
      row = [];
      cell = '';
      rowIndex++;
      fieldStart = true;
      continue;
    }

    cell += ch;
    fieldStart = false;
  }

  if (inQuotes) {
    errors.push({
      code: 'UNCLOSED_QUOTE',
      row: rowIndex,
      column: row.length,
      message: `Unclosed quoted field starting at row ${rowIndex} col ${row.length}`,
    });
  }

  if (!fieldStart || row.length > 0 || justClosedQuote) {
    row.push(cell);
    grid.push(row);
  }

  return { grid, errors };
}

export function parseCsvBytes(input: Buffer | Uint8Array | string): ParsedCsv {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : Buffer.from(input);
  const sha256 = createHash('sha256').update(buf).digest('hex');
  const hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  const text = (hasBom ? buf.subarray(3) : buf).toString('utf8');
  const lineEnding = detectLineEndingOutsideQuotes(text);
  const { grid, errors } = parseRawCsvGrid(text);

  if (grid.length === 0) {
    return { sha256, byteLength: buf.length, hasBom, lineEnding, headers: [], rows: [], rawRows: [], errors };
  }

  const headers = grid[0];
  const seenHeaders = new Set<string>();
  for (let c = 0; c < headers.length; c++) {
    if (seenHeaders.has(headers[c])) {
      errors.push({
        code: 'DUPLICATE_HEADER',
        row: 0,
        column: c,
        message: `Duplicate header ${JSON.stringify(headers[c])} at column ${c}`,
      });
    }
    seenHeaders.add(headers[c]);
  }

  const rawRows = grid.slice(1);
  const rows: Array<Record<string, string>> = [];

  for (let r = 0; r < rawRows.length; r++) {
    const raw = rawRows[r];
    if (raw.length !== headers.length) {
      errors.push({
        code: 'RAGGED_ROW',
        row: r + 1,
        column: raw.length,
        message: `Row ${r + 1} has ${raw.length} columns; expected ${headers.length}`,
      });
    }
    const obj = Object.create(null) as Record<string, string>;
    for (let c = 0; c < headers.length; c++) {
      const key = headers[c];
      if (!Object.prototype.hasOwnProperty.call(obj, key)) {
        obj[key] = raw[c] ?? '';
      }
    }
    rows.push(obj);
  }

  return { sha256, byteLength: buf.length, hasBom, lineEnding, headers, rows, rawRows, errors };
}

export function auditFormulaCells(parsed: ParsedCsv): FormulaFinding[] {
  const findings: FormulaFinding[] = [];
  for (let c = 0; c < parsed.headers.length; c++) {
    const value = parsed.headers[c] ?? '';
    if (classifyFormulaCell(value) === 'dangerous') {
      findings.push({ row: 0, column: `header[${c}]`, value, safety: 'dangerous' });
    }
  }
  for (let r = 0; r < parsed.rawRows.length; r++) {
    const rawRow = parsed.rawRows[r];
    for (let c = 0; c < rawRow.length; c++) {
      const value = rawRow[c] ?? '';
      if (classifyFormulaCell(value) === 'dangerous') {
        const colName = c < parsed.headers.length ? `${parsed.headers[c]}[${c}]` : `extra_col[${c}]`;
        findings.push({ row: r + 1, column: colName, value, safety: 'dangerous' });
      }
    }
  }
  return findings;
}

function collectAllParsedCells(parsed: ParsedCsv): string[] {
  const cells: string[] = [...parsed.headers];
  for (const rawRow of parsed.rawRows) {
    for (const cell of rawRow) {
      cells.push(cell);
    }
  }
  return cells;
}

export function verifyCsvAgainstOracle(
  rawBytes: Buffer | Uint8Array | string,
  oracle: CsvOracleSpec,
): CsvVerificationResult {
  const buf = typeof rawBytes === 'string' ? Buffer.from(rawBytes, 'utf8') : Buffer.from(rawBytes);
  const rawText = buf.toString('utf8');
  const parsed = parseCsvBytes(buf);
  const formulaFindings = auditFormulaCells(parsed);
  const allParsedCells = collectAllParsedCells(parsed);
  const violations: CsvViolation[] = [];

  for (const err of parsed.errors) {
    violations.push({ code: 'PARSE_ERROR', row: err.row, message: err.message });
  }

  if (JSON.stringify(parsed.headers) !== JSON.stringify(oracle.expectedColumns)) {
    violations.push({
      code: 'HEADER_MISMATCH',
      message: `Headers ${JSON.stringify(parsed.headers)} !== expected ${JSON.stringify(oracle.expectedColumns)}`,
    });
  }

  if (oracle.forbiddenColumns?.length) {
    const forbiddenLower = new Set(oracle.forbiddenColumns.map((c) => c.toLowerCase()));
    for (const header of parsed.headers) {
      if (forbiddenLower.has(header.toLowerCase())) {
        violations.push({
          code: 'FORBIDDEN_COLUMN',
          column: header,
          message: `Forbidden column ${JSON.stringify(header)} present in CSV headers`,
        });
      }
    }
  }

  if (parsed.rows.length !== oracle.expectedRows.length) {
    violations.push({
      code: 'ROW_COUNT_MISMATCH',
      message: `Row count ${parsed.rows.length} !== expected ${oracle.expectedRows.length}`,
    });
  }

  const compareCount = Math.min(parsed.rows.length, oracle.expectedRows.length);
  const acceptNeutralized = oracle.acceptNeutralizedExpected ?? true;
  for (let r = 0; r < compareCount; r++) {
    const actualRow = parsed.rows[r];
    const expectedRow = oracle.expectedRows[r];
    for (const col of oracle.expectedColumns) {
      const actualVal = Object.prototype.hasOwnProperty.call(actualRow, col) ? actualRow[col] : '';
      const expectedVal = Object.prototype.hasOwnProperty.call(expectedRow, col) ? expectedRow[col] : '';
      const matches =
        actualVal === expectedVal ||
        (acceptNeutralized &&
          classifyFormulaCell(expectedVal) === 'dangerous' &&
          actualVal === neutralizeFormulaCell(expectedVal));
      if (!matches) {
        violations.push({
          code: 'CELL_MISMATCH',
          row: r,
          column: col,
          message: `Row ${r} col ${JSON.stringify(col)}: actual ${JSON.stringify(actualVal)} !== expected ${JSON.stringify(expectedVal)}`,
        });
      }
    }
  }

  if (oracle.excludedValues?.length) {
    for (const excluded of oracle.excludedValues) {
      if (!excluded) continue;
      const inRaw = rawText.includes(excluded);
      const inParsed = allParsedCells.some((cell) => cell.includes(excluded));
      if (inRaw || inParsed) {
        violations.push({
          code: 'EXCLUDED_VALUE_LEAK',
          message: `Excluded/filtered-out value ${JSON.stringify(excluded)} leaked into CSV output`,
        });
      }
    }
  }

  if (oracle.forbidEmailPattern) {
    const rawMatch = rawText.match(EMAIL_RE);
    const parsedMatch = rawMatch ?? allParsedCells.map((c) => c.match(EMAIL_RE)).find(Boolean) ?? null;
    if (parsedMatch) {
      violations.push({
        code: 'FORBIDDEN_EMAIL_LEAK',
        message: `Email pattern matched in CSV output: ${JSON.stringify(parsedMatch[0])}`,
      });
    }
  }

  if (oracle.requireFormulaSafe ?? true) {
    for (const finding of formulaFindings) {
      violations.push({
        code: 'DANGEROUS_FORMULA_CELL',
        row: finding.row,
        column: finding.column,
        message: `Unescaped formula cell at row ${finding.row} col ${JSON.stringify(finding.column)}: ${JSON.stringify(finding.value)}`,
      });
    }
  }

  return {
    ok: violations.length === 0,
    sha256: parsed.sha256,
    byteLength: parsed.byteLength,
    hasBom: parsed.hasBom,
    lineEnding: parsed.lineEnding,
    headers: parsed.headers,
    rowCount: parsed.rows.length,
    rows: parsed.rows,
    formulaFindings,
    violations,
  };
}
