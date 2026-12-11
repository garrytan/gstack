import { describe, it, expect } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { BrowserManager } from '../src/browser-manager';
import type { TabSession } from '../src/tab-session';
import {
  handleReadCommand,
  hasAwait,
  isSingleParenOrIifeExpression,
  needsBlockWrapper,
  wrapForEvaluate,
} from '../src/read-commands';

// Regression: a chained IIFE followed by a SECOND statement was classified as
// a single expression, and the expression wrapper emitted a SyntaxError. The
// tail after the initial group must be a continuous member/call/index chain
// to END of input.
describe('chained IIFE followed by a second statement', () => {
  it('is NOT a single expression and wraps to syntactically valid code', () => {
    const code = "(async()=>{await 1})().then(x=>x); console.log('done')";
    expect(isSingleParenOrIifeExpression(code)).toBe(false);
    const wrapped = wrapForEvaluate(code);
    expect(() => new Function('return ' + wrapped)).not.toThrow();
  });

  it('still accepts a pure chained IIFE (with optional chaining and index access)', () => {
    expect(isSingleParenOrIifeExpression('(async()=>{await 1})().then(x=>x)')).toBe(true);
    expect(isSingleParenOrIifeExpression('(getObj())?.items[0].run()')).toBe(true);
  });

  it('rejects an operator tail', () => {
    expect(isSingleParenOrIifeExpression('(a)() + 1')).toBe(false);
  });
});

describe('browse js / eval wrapping (#2727)', () => {
  it('detects presence of await keyword', () => {
    expect(hasAwait('await Promise.resolve(1)')).toBe(true);
    expect(hasAwait('(async()=>{ await 1; return 2; })()')).toBe(true);
    expect(hasAwait('Promise.resolve(1)')).toBe(false);
    expect(hasAwait('// await inside comment\nreturn 123')).toBe(false);
  });

  it('detects single paren and IIFE expressions containing statements', () => {
    expect(isSingleParenOrIifeExpression("(async()=>{ return 'x'; })()")).toBe(true);
    expect(isSingleParenOrIifeExpression("(async()=>{await 1; return 'y';})()")).toBe(true);
    expect(
      isSingleParenOrIifeExpression(
        "(async()=>{await new Promise(r=>setTimeout(r,50)); return 'done';})()"
      )
    ).toBe(true);
    expect(isSingleParenOrIifeExpression("((async () => { await 1; return 'z'; })())")).toBe(true);
    expect(isSingleParenOrIifeExpression("await (async () => { return 'ok'; })()")).toBe(true);
    expect(
      isSingleParenOrIifeExpression(`(async () => {
  const a = await Promise.resolve(10);
  return a * 2;
})()`)
    ).toBe(true);

    expect(isSingleParenOrIifeExpression('const a = 1; return a;')).toBe(false);
    expect(isSingleParenOrIifeExpression("await Promise.resolve(1); return 'ok';")).toBe(false);
  });

  it('correctly decides block vs expression wrapper', () => {
    expect(needsBlockWrapper("(async()=>{await 1; return 'y';})()")).toBe(false);
    expect(needsBlockWrapper('await Promise.resolve(7)')).toBe(false);
    expect(needsBlockWrapper('await Promise.resolve(7);')).toBe(false);
    expect(needsBlockWrapper("await Promise.resolve(1); return 'ok';")).toBe(true);
    expect(needsBlockWrapper('const x = await 1;\nreturn x + 1;')).toBe(true);
  });

  it('wraps code for evaluate properly preserving return values', () => {
    // Non-await expressions remain unwrapped
    expect(wrapForEvaluate("Promise.resolve('x')")).toBe("Promise.resolve('x')");
    expect(wrapForEvaluate("(async()=>{ return 'x'; })()")).toBe("(async()=>{ return 'x'; })()");

    // Simple await expression gets expression wrapper
    expect(wrapForEvaluate('await Promise.resolve(7)')).toBe('(async()=>(await Promise.resolve(7)))()');

    // Async IIFE with internal statements gets expression wrapper preserving return value
    expect(wrapForEvaluate("(async()=>{await 1; return 'y';})()")).toBe(
      "(async()=>((async()=>{await 1; return 'y';})()))()"
    );

    // Multi-statement sequence gets block wrapper
    expect(wrapForEvaluate("await Promise.resolve(1); return 'ok';")).toBe(
      "(async()=>{\nawait Promise.resolve(1); return 'ok';\n})()"
    );
  });
});

describe('browse js / eval wrapping with strings, templates, regexes, and comments', () => {
  async function evalWrapped(code: string): Promise<unknown> {
    const wrapped = wrapForEvaluate(code);
    return await (new Function('return ' + wrapped)());
  }

  it('keeps expression wrapper when keywords appear inside string literals', async () => {
    const cases = [
      "await Promise.resolve('/api/for-you')",
      'await Promise.resolve("/api/if/try/switch")',
      "await Promise.resolve('const let var return throw while class function')",
    ];
    for (const code of cases) {
      expect(needsBlockWrapper(code)).toBe(false);
    }
    expect(await evalWrapped(cases[0])).toBe('/api/for-you');
    expect(await evalWrapped(cases[1])).toBe('/api/if/try/switch');
  });

  it('keeps expression wrapper when semicolons appear inside string literals', async () => {
    const code = "await Promise.resolve('/api/a;b');";
    expect(needsBlockWrapper(code)).toBe(false);
    expect(await evalWrapped(code)).toBe('/api/a;b');
  });

  it('keeps expression wrapper for multiline template literals and interpolations', async () => {
    const multiline = 'await Promise.resolve(`line1\nfor;if\nline2`)';
    expect(needsBlockWrapper(multiline)).toBe(false);
    expect(await evalWrapped(multiline)).toBe('line1\nfor;if\nline2');

    const interpolated = "await Promise.resolve(`a ${'for' === '}' ? 'if' : `nested ${'try;1'}`} b`)";
    expect(needsBlockWrapper(interpolated)).toBe(false);
    expect(await evalWrapped(interpolated)).toBe('a nested try;1 b');
  });

  it('handles escaped quotes and escaped trailing backslashes correctly', async () => {
    const escapedQuote = "await Promise.resolve('it\\'s for you; try')";
    expect(needsBlockWrapper(escapedQuote)).toBe(false);
    expect(await evalWrapped(escapedQuote)).toBe("it's for you; try");

    const trailingBackslash = "await Promise.resolve('ends-with-slash\\\\')";
    expect(needsBlockWrapper(trailingBackslash)).toBe(false);
    expect(await evalWrapped(trailingBackslash)).toBe('ends-with-slash\\');

    // Negative control: escaped backslash before closing quote ends the string,
    // so the following statement still triggers block wrapping.
    const stmtAfterSlash = "await Promise.resolve('ends\\\\'); return 'y'";
    expect(needsBlockWrapper(stmtAfterSlash)).toBe(true);
    expect(await evalWrapped(stmtAfterSlash)).toBe('y');
  });

  it('handles regex literals vs division operators and comments accurately', async () => {
    const regexWithSemicolon = "await Promise.resolve(/for|if|;/.test('for'))";
    expect(needsBlockWrapper(regexWithSemicolon)).toBe(false);
    expect(await evalWrapped(regexWithSemicolon)).toBe(true);

    // Regex holding a lone quote must not swallow the following statement.
    const regexWithQuoteThenStmt = "await Promise.resolve(/'/.test(\"'\")); return 'after'";
    expect(needsBlockWrapper(regexWithQuoteThenStmt)).toBe(true);
    expect(await evalWrapped(regexWithQuoteThenStmt)).toBe('after');

    // Division after identifiers/expressions must not be misread as a regex literal.
    const divisionThenStmt = "await Promise.resolve(10) / 2; return 99 / 3";
    expect(needsBlockWrapper(divisionThenStmt)).toBe(true);
    expect(await evalWrapped(divisionThenStmt)).toBe(33);

    const propInDivision = "const obj = { in: 10, of: 6 }; await Promise.resolve(obj.in / 2); return obj.of / 3";
    expect(needsBlockWrapper(propInDivision)).toBe(true);
    expect(await evalWrapped(propInDivision)).toBe(2);

    // Division immediately before a regex literal holding a quote must still recognize the regex.
    const divisionThenRegexQuote = "await Promise.resolve(10) / /'/.source.length; return 7";
    expect(needsBlockWrapper(divisionThenRegexQuote)).toBe(true);
    expect(await evalWrapped(divisionThenRegexQuote)).toBe(7);

    const divisionThenRegexExpr = "await Promise.resolve(12) / /for|if/.source.length";
    expect(needsBlockWrapper(divisionThenRegexExpr)).toBe(false);
    expect(await evalWrapped(divisionThenRegexExpr)).toBe(2);

    // Contextual identifiers like `of` followed by division must not swallow the rest of the line.
    const ofDivisionStmt = "const of = 10; await Promise.resolve(of / 2); return of / 2 / 5";
    expect(needsBlockWrapper(ofDivisionStmt)).toBe(true);
    expect(await evalWrapped(ofDivisionStmt)).toBe(1);

    const unclosedSlashStmt = "await Promise.resolve(1) + (of / 2); return 'kept'";
    expect(needsBlockWrapper(unclosedSlashStmt)).toBe(true);

    // Block comment holding an apostrophe/keyword must not break wrapping.
    const blockCommentExpr = "/* don't; return */ await Promise.resolve('ok')";
    expect(needsBlockWrapper(blockCommentExpr)).toBe(false);
    expect(await evalWrapped(blockCommentExpr)).toBe('ok');

    const blockCommentThenStmt = "/* don't */ await Promise.resolve(1); return 'y'";
    expect(needsBlockWrapper(blockCommentThenStmt)).toBe(true);
    expect(await evalWrapped(blockCommentThenStmt)).toBe('y');

    // Trailing // comment on a single-line expression must keep expression wrapper
    // (closing on a fresh line) and return its value instead of silently returning "".
    const lineComment = "await Promise.resolve(42) // note";
    expect(needsBlockWrapper(lineComment)).toBe(false);
    expect(await evalWrapped(lineComment)).toBe(42);

    // Object literal division followed by a second statement must block-wrap and return 2.
    const objDivisionStmt = "await {} / 2; return 6 / 3";
    expect(needsBlockWrapper(objDivisionStmt)).toBe(true);
    expect(await evalWrapped(objDivisionStmt)).toBe(2);

    // Regex holding a quote after `of` must still block-wrap and return 1.
    const forOfRegexQuote = "for (const m of /'/.exec(\"'\")) { await Promise.resolve(m); } return 1";
    expect(needsBlockWrapper(forOfRegexQuote)).toBe(true);
    expect(await evalWrapped(forOfRegexQuote)).toBe(1);

    // Delimiter-breakout inputs must not pass as single expressions.
    expect(needsBlockWrapper("await 1); console.log(2); (3")).toBe(true);
    expect(needsBlockWrapper("await 1)); console.log(2); ((3")).toBe(true);
    expect(needsBlockWrapper("await 1]; console.log(2); [3")).toBe(true);
    expect(needsBlockWrapper("await 1)); } alert(1); function x() { ((2")).toBe(true);
  });

  it('still block-wraps genuine statements (negative controls)', async () => {
    const stmtCases = [
      "const x = await Promise.resolve(1); return x",
      "if (await Promise.resolve(true)) return 'y'",
      "await Promise.resolve(1)\nawait Promise.resolve(2)",
      "await Promise.resolve(1); return'ok'",
      'await Promise.resolve(1); throw"err"',
    ];
    for (const code of stmtCases) {
      expect(needsBlockWrapper(code)).toBe(true);
    }
    expect(await evalWrapped(stmtCases[0])).toBe(1);
    expect(await evalWrapped(stmtCases[1])).toBe('y');
    expect(await evalWrapped(stmtCases[3])).toBe('ok');
  });

  it('handleReadCommand("js", ...) returns value and writes non-empty --out file', async () => {
    const fakeSession = {
      getPage: () => ({ url: () => 'http://127.0.0.1/' }),
      getActiveFrameOrPage: () => ({
        evaluate: async (wrapped: string) => await (new Function('return ' + wrapped)()),
      }),
    } as unknown as TabSession;
    const fakeBm = {
      hasCookieImports: () => false,
    } as unknown as BrowserManager;

    const expr = "await Promise.resolve('/api/for-you;try')";
    expect(await handleReadCommand('js', [expr], fakeSession, fakeBm)).toBe('/api/for-you;try');

    const commentExpr = 'await Promise.resolve(42) // note';
    expect(await handleReadCommand('js', [commentExpr], fakeSession, fakeBm)).toBe('42');

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-eval-wrap-'));
    try {
      const outPath = path.join(tmp, 'out.txt');
      const status = await handleReadCommand('js', [expr, '--out', outPath], fakeSession, fakeBm);
      expect(status).toContain(outPath);
      expect(fs.readFileSync(outPath, 'utf-8')).toBe('/api/for-you;try');

      const commentOut = path.join(tmp, 'comment.txt');
      await handleReadCommand('js', [commentExpr, '--out', commentOut], fakeSession, fakeBm);
      expect(fs.readFileSync(commentOut, 'utf-8')).toBe('42');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
