import { describe, it, expect } from 'bun:test';
import {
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

// Value: `browse js` / `eval` must return the expression's value even when a
// string literal holds a JS keyword, a `;` or a newline. Those are data, not
// statements; reading them as statements picked the block wrapper and the
// result came back undefined (an empty file with --out).
describe('string literals do not force the block wrapper', () => {
  const run = (code: string) => new Function('return ' + wrapForEvaluate(code))();

  it('returns the value when a string holds a keyword', async () => {
    expect(await run("await Promise.resolve('/api/for-you')")).toBe('/api/for-you');
    expect(await run('await Promise.resolve(".try-again").then(s => s.slice(1))')).toBe('try-again');
  });

  it('returns the value when a string holds a semicolon', async () => {
    expect(await run("await Promise.resolve('a; b')")).toBe('a; b');
  });

  it('returns the value when a template literal spans lines', async () => {
    expect(await run('await Promise.resolve(`line one\nif two`)')).toBe('line one\nif two');
  });

  it('handles escaped quotes and apostrophes inside strings', async () => {
    expect(await run(String.raw`await Promise.resolve('it\'s; for')`)).toBe("it's; for");
    expect(await run('await Promise.resolve("don\'t return")')).toBe("don't return");
  });

  it('still uses the block wrapper for a real statement outside a string', async () => {
    expect(needsBlockWrapper("await Promise.resolve('x'); return 'y'")).toBe(true);
    expect(await run("await Promise.resolve('x'); return 'y'")).toBe('y');
    expect(needsBlockWrapper("const v = await Promise.resolve('for'); return v")).toBe(true);
  });
});
