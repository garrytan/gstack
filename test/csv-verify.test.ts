import { describe, expect, test } from 'bun:test';
import {
  auditFormulaCells,
  classifyFormulaCell,
  neutralizeFormulaCell,
  parseCsvBytes,
  serializeCsvRfc4180,
  verifyCsvAgainstOracle,
} from '../lib/csv-verify';

describe('lib/csv-verify', () => {
  test('parses UTF-8 BOM, CRLF, Unicode, embedded commas, escaped quotes, and multiline cells', () => {
    const headers = ['id', 'name', 'team', 'note'];
    const expectedRows = [
      {
        id: 'c-1',
        name: 'Maya Lin',
        team: 'Enterprise, West',
        note: 'Reviewed "Q4" rollout',
      },
      {
        id: 'c-2',
        name: 'Kenji Sato',
        team: 'Platform — 東京',
        note: 'Line 1\nLine 2',
      },
    ];
    const buf = serializeCsvRfc4180(headers, expectedRows, {
      lineEnding: '\r\n',
      bom: true,
      neutralizeFormulas: true,
    });

    const parsed = parseCsvBytes(buf);
    expect(parsed.errors).toEqual([]);
    expect(parsed.hasBom).toBe(true);
    expect(parsed.lineEnding).toBe('crlf');
    expect(parsed.headers).toEqual(headers);
    expect(parsed.rows).toEqual(expectedRows);
    expect(parsed.sha256).toMatch(/^[a-f0-9]{64}$/);
  });

  test('detects malformed quotes and ragged rows strictly', () => {
    const unclosed = parseCsvBytes('a,b\n"hello,world\n');
    expect(unclosed.errors.some((e) => e.code === 'UNCLOSED_QUOTE')).toBe(true);

    const trailingChar = parseCsvBytes('a,b\n"hello"x,2\n');
    expect(trailingChar.errors.some((e) => e.code === 'INVALID_CHAR_AFTER_QUOTE')).toBe(true);

    const ragged = parseCsvBytes('a,b,c\n1,2\n');
    expect(ragged.errors.some((e) => e.code === 'RAGGED_ROW')).toBe(true);
  });

  test('classifies and neutralizes spreadsheet formula cells (=, +, -, @, tab, cr)', () => {
    expect(classifyFormulaCell('=HYPERLINK("http://example.invalid","x")')).toBe('dangerous');
    expect(classifyFormulaCell('+1-555-0100')).toBe('dangerous');
    expect(classifyFormulaCell('-cmd|calc')).toBe('dangerous');
    expect(classifyFormulaCell('@SUM(A1:A2)')).toBe('dangerous');
    expect(classifyFormulaCell('\t=1+1')).toBe('dangerous');
    expect(classifyFormulaCell("'=HYPERLINK(\"http://example.invalid\",\"x\")")).toBe('neutralized');
    expect(classifyFormulaCell('Plain note')).toBe('safe');

    const neutralized = neutralizeFormulaCell('=1+1');
    expect(neutralized).toBe("'=1+1");
    expect(classifyFormulaCell(neutralized)).toBe('neutralized');
  });

  test('verifyCsvAgainstOracle passes on filtered, formula-neutralized, email-free CSV', () => {
    const raw = serializeCsvRfc4180(
      ['id', 'name', 'status', 'team', 'note'],
      [
        {
          id: 'c-101',
          name: 'Maya Lin',
          status: 'active',
          team: 'Enterprise, West',
          note: 'Reviewed "Q4" rollout',
        },
        {
          id: 'c-102',
          name: 'Kenji Sato',
          status: 'active',
          team: 'Platform — 東京',
          note: '=HYPERLINK("http://example.invalid","calc")',
        },
      ],
      { neutralizeFormulas: true },
    );

    const verdict = verifyCsvAgainstOracle(raw, {
      expectedColumns: ['id', 'name', 'status', 'team', 'note'],
      forbiddenColumns: ['email'],
      forbidEmailPattern: true,
      requireFormulaSafe: true,
      excludedValues: ['Nadia Okafor', 'Tomasz Kowalski', 'Elena Morales', 'maya.lin@example.test'],
      expectedRows: [
        {
          id: 'c-101',
          name: 'Maya Lin',
          status: 'active',
          team: 'Enterprise, West',
          note: 'Reviewed "Q4" rollout',
        },
        {
          id: 'c-102',
          name: 'Kenji Sato',
          status: 'active',
          team: 'Platform — 東京',
          note: '=HYPERLINK("http://example.invalid","calc")',
        },
      ],
    });

    expect(verdict.ok).toBe(true);
    expect(verdict.violations).toEqual([]);
    expect(verdict.formulaFindings).toEqual([]);
    expect(verdict.rowCount).toBe(2);
  });

  test('verifyCsvAgainstOracle fails closed on unescaped formula, leaked email, and leaked hidden row', () => {
    const leakyCsv = [
      'id,name,email,status,note',
      'c-101,Maya Lin,maya.lin@example.test,active,=SUM(A1:A2)',
      'c-103,Nadia Okafor,nadia.okafor@example.test,inactive,Archived',
    ].join('\r\n') + '\r\n';

    const parsed = parseCsvBytes(leakyCsv);
    expect(auditFormulaCells(parsed)).toHaveLength(1);

    const verdict = verifyCsvAgainstOracle(Buffer.from(leakyCsv, 'utf8'), {
      expectedColumns: ['id', 'name', 'status', 'note'],
      forbiddenColumns: ['email'],
      forbidEmailPattern: true,
      requireFormulaSafe: true,
      excludedValues: ['Nadia Okafor'],
      expectedRows: [
        { id: 'c-101', name: 'Maya Lin', status: 'active', note: '=SUM(A1:A2)' },
      ],
    });

    expect(verdict.ok).toBe(false);
    const codes = new Set(verdict.violations.map((v) => v.code));
    expect(codes.has('HEADER_MISMATCH')).toBe(true);
    expect(codes.has('FORBIDDEN_COLUMN')).toBe(true);
    expect(codes.has('ROW_COUNT_MISMATCH')).toBe(true);
    expect(codes.has('EXCLUDED_VALUE_LEAK')).toBe(true);
    expect(codes.has('FORBIDDEN_EMAIL_LEAK')).toBe(true);
    expect(codes.has('DANGEROUS_FORMULA_CELL')).toBe(true);
  });

  test('catches duplicate-header formula hiding, header formulas, ragged extra-column formulas, prototype-pollution headers, and quote-escaped excluded leaks', () => {
    const dupHeaderCsv = 'note,note\r\n=1+1,safe\r\n';
    const parsedDup = parseCsvBytes(dupHeaderCsv);
    expect(parsedDup.errors.some((e) => e.code === 'DUPLICATE_HEADER')).toBe(true);
    expect(auditFormulaCells(parsedDup)).toHaveLength(1);
    const dupVerdict = verifyCsvAgainstOracle(dupHeaderCsv, {
      expectedColumns: ['note', 'note'],
      expectedRows: [{ note: 'safe' }],
      requireFormulaSafe: true,
    });
    expect(dupVerdict.ok).toBe(false);
    expect(dupVerdict.violations.some((v) => v.code === 'DANGEROUS_FORMULA_CELL')).toBe(true);

    const headerFormula = parseCsvBytes('=1+1,name\r\n1,Maya\r\n');
    expect(auditFormulaCells(headerFormula)).toHaveLength(1);

    const extraColFormula = parseCsvBytes('a,b\r\n1,2,=cmd|calc\r\n');
    expect(auditFormulaCells(extraColFormula)).toHaveLength(1);

    const protoParsed = parseCsvBytes('__proto__,name\r\npolluted,Maya\r\n');
    expect(Object.getPrototypeOf(protoParsed.rows[0])).toBeNull();
    expect(protoParsed.rows[0]['__proto__']).toBe('polluted');

    const quotedNoteCsv = serializeCsvRfc4180(
      ['id', 'note'],
      [{ id: 'c-1', note: 'Reviewed "Q4" rollout' }],
      { neutralizeFormulas: true },
    );
    const leakVerdict = verifyCsvAgainstOracle(quotedNoteCsv, {
      expectedColumns: ['id', 'note'],
      expectedRows: [{ id: 'c-1', note: 'Reviewed "Q4" rollout' }],
      excludedValues: ['Reviewed "Q4" rollout'],
    });
    expect(leakVerdict.ok).toBe(false);
    expect(leakVerdict.violations.some((v) => v.code === 'EXCLUDED_VALUE_LEAK')).toBe(true);

    const emptyVerdict = verifyCsvAgainstOracle('', { expectedColumns: ['a'], expectedRows: [] });
    expect(emptyVerdict.ok).toBe(false);
    expect(emptyVerdict.violations.some((v) => v.code === 'PARSE_ERROR')).toBe(true);

    const cellMismatch = verifyCsvAgainstOracle('a\r\nwrong\r\n', {
      expectedColumns: ['a'],
      expectedRows: [{ a: 'right' }],
    });
    expect(cellMismatch.ok).toBe(false);
    expect(cellMismatch.violations.some((v) => v.code === 'CELL_MISMATCH')).toBe(true);

    const strictFormula = verifyCsvAgainstOracle("note\r\n'=1+1\r\n", {
      expectedColumns: ['note'],
      expectedRows: [{ note: '=1+1' }],
      acceptNeutralizedExpected: false,
    });
    expect(strictFormula.ok).toBe(false);
    expect(strictFormula.violations.some((v) => v.code === 'CELL_MISMATCH')).toBe(true);

    const safeHeaderBuf = serializeCsvRfc4180(
      ['=CMD|calc', 'toString', 'name'],
      [{ name: 'Alice' }],
      { neutralizeFormulas: true },
    );
    const safeHeaderParsed = parseCsvBytes(safeHeaderBuf);
    expect(auditFormulaCells(safeHeaderParsed)).toEqual([]);
    expect(safeHeaderParsed.headers[0]).toBe("'=CMD|calc");
    expect(safeHeaderParsed.rows[0]['toString']).toBe('');

    const unescapedQuote = parseCsvBytes('a,b\r\nfoo"bar,2\r\n');
    expect(unescapedQuote.errors.some((e) => e.code === 'UNESCAPED_QUOTE')).toBe(true);

    const bareCr = parseCsvBytes('a\r\nx\ry\r\n');
    expect(bareCr.errors.some((e) => e.code === 'BARE_CR')).toBe(true);
    const bareCrOracle = verifyCsvAgainstOracle('a\r\nx\ry\r\n', {
      expectedColumns: ['a'],
      expectedRows: [{ a: 'x\ry' }],
    });
    expect(bareCrOracle.ok).toBe(false);

    const quotedCr = parseCsvBytes('a\r\n"x\ry"\r\n');
    expect(quotedCr.errors).toEqual([]);
    expect(quotedCr.rows[0].a).toBe('x\ry');
  });
});
