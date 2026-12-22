/**
 * R51: review scales to risk, not size (docs/review-policy.md#review-depth, #risk-classes). The risk classes
 * (lib/review-risk.ts), the follow-up pass at any round count, and the routing table: every gate,
 * security, user-data and money fixture still plans the full panel, and non-risky code is light at any size.
 */
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { classifyDiff, nextStep, planReview, scanNumbers, type PlanInput } from '../lib/review-depth';
import { matchRisk, RISK_RULES } from '../lib/review-risk';
import { targetedClasses } from '../lib/review-targeted';
import { parseReviewLoop, receiptSummaryLine } from '../lib/ship-receipt';

const ROOT = path.join(import.meta.dir, '..');
const risk = (codePaths: string[], added: Record<string, string[]> = {}, scopeAuth = false) => [...matchRisk({ codePaths, added, removed: {}, scopeAuth }).keys()];

describe('risk classes', () => {
  // Value: protects=security and user-data code reaches the full panel; fails_when=a trust-boundary or data-loss signal is missed,
  //   or an unrelated path or line raises a class; seam=matchRisk
  test('security and data: paths and lines, each with a negative', () => {
    expect(risk(['src/core/trust/owner-actions.ts'])).toEqual(['security']);
    expect(risk(['lib/redact-patterns.ts'])).toEqual(['security']);
    expect(risk(['src/run.ts'], { 'src/run.ts': ['const child = spawn(cmd, { shell: true });'] })).toEqual(['security']);
    expect(risk(['src/view.tsx'], { 'src/view.tsx': ['<div dangerouslySetInnerHTML={{ __html: body }} />'] })).toEqual(['security']);
    expect(risk(['bin/x.sh'], { 'bin/x.sh': ['eval "$CMD"'] })).toEqual(['security']);
    expect(risk(['src/run.ts'], { 'src/run.ts': ['const m = re.exec(line);', 'const s = trustee.name;'] })).toEqual([]);
    expect(risk(['src/core/persistence/git-door.ts'])).toEqual(['data']);
    expect(risk(['src/db/users.ts'], { 'src/db/users.ts': ['await sql`DELETE FROM users WHERE id = ${id}`;'] })).toEqual(['security', 'data']);
    expect(risk(['app/models/user.rb'], { 'app/models/user.rb': ['User.where(stale: true).destroy_all'] })).toEqual(['data']);
    expect(risk(['src/list.ts'], { 'src/list.ts': ['// delete from the list when done', 'arr.splice(i, 1);'] })).toEqual([]);
    for (const line of ['db.exec("delete from users");', 'await sql`delete from sessions where id = 1`;', 'DELETE FROM users;', 'drop database app;', 'DROP SCHEMA s;',
      'await sql`DELETE FROM ${table} WHERE id = ?`;', 'DELETE FROM users u WHERE u.stale', 'DELETE FROM sessions USING users WHERE x', 'DELETE FROM users RETURNING id', 'const q = "DELETE FROM " + table;'])
      expect(risk(['src/db.ts'], { 'src/db.ts': [line] })).toEqual(['security', 'data']);
    for (const line of ["const r = spawn('sh', ['-c', cmd], { timeout: 1 });", "Bun.spawn(['bash', '-lc', x]);", "fs.rmSync(t, { recursive: true, force: true });", 'rm -rf "$DIR"'])
      expect(risk(['src/run.ts'], { 'src/run.ts': [line] })).toEqual(['security']);
    expect(risk(['scripts/test-pr-profile.ts', 'lib/storyboard.ts'])).toEqual([]);
    expect(RISK_RULES).toMatch(/^[0-9a-f]{16}$/);
  });
  // Value: protects=the targeted pass keeps its exact classes now that its matchers live in lib/review-risk.ts; fails_when=the move
  //   changes a money, auth or secret verdict; seam=targetedClasses over matchRisk
  test('money, auth and secret come from the same matchers the targeted pass reads', () => {
    const lines = { 'src/run.ts': ['const spend_cap_usd = 5;', 'const k = process.env.OPENAI_API_KEY;'] };
    expect(risk(['src/run.ts', 'src/auth/session.ts'], lines, true)).toEqual(['money', 'auth', 'secret']);
    expect(targetedClasses({ paths: ['src/run.ts', 'src/auth/session.ts'], added: lines, removed: {}, scope: { SCOPE_AUTH: 'true' }, gateTagged: 0 }).classes).toEqual(['money', 'auth', 'secret']);
  });
  // Value: protects=a stop message that names a cost ceiling is not billing code, and code that spends still is; fails_when=quoted text
  //   counts as spending, or real spending beside, inside or under a string stops counting; seam=matchRisk
  test('a cost named in a message is not money, and spending code still is', () => {
    const money = (line: string) => risk(['src/run.ts'], { 'src/run.ts': [line] }).includes('money');
    for (const line of [
      'const STOP_CODE = `(?:stop_(?:hard_two_round_cap|objective_cost_ceiling|rollback_active)|${',
      "throw new Error('settle the cost question before the next round');",
      'const why = "the charge was already refunded";',
      "throw new Error('the cost in USD is over the ceiling');",
      "  'gate_reuse', 'gate', 'ci', 'ci_carried', 'spend_usd', 'calls',",
    ]) expect(money(line), line).toBe(false);
    for (const line of [
      'await bindCheck(ledger, spend);', "log('done'); reserveBudget(run, amount);", 'if (cost > cap) stop("over");', "customer.charge(card, amount);",
      'console.log(`total ${settle(budget)}`);', "db.run('UPDATE accounts SET credits = credits - 1');", "row['charged'] = true;", 'const spend_cap = "5";', "if (totals['spend_usd'] > limit) stop();", "caps = ['spend_usd', 'calls'].map(k => budget[k]);", "await fetch('https://api.openai.com/v1/responses');",
    ]) expect(money(line), line).toBe(true);
  });
});

describe('UI text and SVGs stay code (R51: the docs paths are deferred to an allowlist classifier)', () => {
  // Value: protects=a copy edit, a Vue binding or a namespaced SVG script never plans as docs; fails_when=any of them leaves the code
  //   class or its lines skip the risk scan; seam=classifyDiff
  test.each([
    ['a JSX copy edit', 'src/App.tsx', ['<h1>Old copy</h1>'], ['<h1>New copy</h1>']],
    ['a Vue binding', 'src/App.vue', ['<div :title="user.name">Profile</div>'], ['<div :title="leak(document.cookie)">Profile</div>']],
    ['a locale value', 'locales/en.yml', ['save: "Save"'], ['save: "<img src=x onerror=alert(1)>"']],
    ['a namespaced SVG script', 'docs/chart.svg', [], ['<svg xmlns:s="http://www.w3.org/2000/svg"><s:script>window.x=42</s:script></svg>']],
  ])('%s is code', (_n, p, removed, added) => {
    expect(classifyDiff({ paths: [p], gateTagged: 0, added: { [p]: added }, removed: { [p]: removed }, perPath: [{ path: p, lines: removed.length + added.length, binary: false }] }).class).toBe('code');
  });
});

describe('round 2 never ships an unread gate edit', () => {
  // Value: protects=a gate-class edit after round 1 is always read again, whatever the round count; fails_when=a later gate edit
  //   returns done; seam=nextStep
  test('a gate edit in any later round gets a full pass; a plain below-floor fix on a light no-runtime range finishes', () => {
    for (const fullPasses of [2, 3, 10]) expect(nextStep({ fullPasses, last: 'full', fixedBelow: true, touchedGate: true }).step).toBe('full');
    expect(nextStep({ fullPasses: 2, last: 'full', fixedBelow: true, rangeRuntimeLines: 0 }, 'light').step).toBe('done');
  });
});

const none = scanNumbers({});
const plan = (o: Partial<PlanInput>) => planReview({ paths: ['src/app.ts'], scope: { SCOPE_STATE_MACHINE: 'false' }, gateTagged: 0, diffLines: 10, numbers: none, history: { fullPasses: 0, last: 'none' }, ...o });
const roles = (p: ReturnType<typeof planReview>) => [...new Set(p.dispatches.map(d => d.role))];
const FULL_PANEL = ['specialist', 'red-team', 'adversarial-native', 'outside-voice'];
const captured = (name: string): Partial<PlanInput> => {
  const x = JSON.parse(fs.readFileSync(path.join(ROOT, 'test/fixtures/review-depth', name + '.json'), 'utf8'));
  return { paths: x.paths, deleted: x.deleted, stampOnly: x.stamp_only ?? [], scope: x.scope, gateTagged: x.gate_tagged, diffLines: x.diff_lines, numbers: x.numbers, perPath: x.per_path };
};
const one = (p: string, lines: string[] = ['export const a = 1;']) => ({ paths: [p], added: { [p]: lines }, removed: {}, perPath: [{ path: p, lines: lines.length, binary: false }] });

describe('routing: every gate, security, user-data and money fixture plans the full panel', () => {
  // Value: protects=R51 never lowers review on risky code; fails_when=a gate or risk fixture plans less than outside voice, Red Team,
  //   batched specialist and the native adversarial pass, or loses the targeted reader it had; seam=planReview
  test.each([
    ['captured gate fixture', captured('code'), []],
    ['gate path', one('.github/workflows/ci.yml', ['on: push']), []],
    ['gate tag', { ...one('src/a.ts'), gateTagged: 2 }, ['gate']],
    ['deleted test', { ...one('src/a.ts'), deleted: ['test/a.test.ts'] }, []],
    ['auth scope', { ...one('src/auth/session.ts'), scope: { SCOPE_AUTH: 'true' } }, ['auth']],
    ['migration scope', { ...one('db/migrate/001.sql', ['ALTER TABLE users ADD COLUMN email text;']), scope: { SCOPE_MIGRATIONS: 'true' } }, []],
    ['secret path', one('lib/credentials.ts'), ['secret']],
    ['secret line', one('src/client.ts', ['const k = process.env.OPENAI_API_KEY;']), ['secret']],
    ['money path', one('src/billing/invoice.ts'), ['money']],
    ['money line', one('src/charge.ts', ['export const spend_cap_usd = 5;']), ['money']],
    ['security path', one('lib/redact-patterns.ts'), []],
    ['security line', one('src/run.ts', ['const run = new Function(body);']), []],
    ['user-data path', one('src/core/persistence/store.ts'), []],
    ['user-data line', one('src/db/purge.ts', ['await db.users.deleteMany({ where: { stale: true } });']), []],
  ] as const)('%s', (_n, o, targeted) => {
    const p = plan({ ...(o as Partial<PlanInput>), targeted: { classes: [...targeted] } });
    expect(p.depth).toBe('full');
    expect(FULL_PANEL.filter(r => !roles(p).includes(r as never))).toEqual([]);
    expect(roles(p).includes('targeted')).toBe(targeted.length > 0);
  });
  test('non-risky code is light at any size: one batched reader with the Red Team prompt and the native adversarial', () => {
    const p = plan({ ...one('src/util.ts', Array.from({ length: 900 }, (_, n) => `export const v${n} = ${n};`)), diffLines: 900 });
    expect([p.depth, roles(p)]).toEqual(['light', ['specialist', 'adversarial-native']]);
    const docs = plan({ paths: ['docs/evals/run.md'], perPath: [{ path: 'docs/evals/run.md', lines: 400, binary: false }], numbers: scanNumbers({ 'docs/evals/run.md': ['recall 33/41'] }) });
    expect([docs.depth, roles(docs)]).toEqual(['light', ['outside-voice']]);
  });
});

describe('the receipt records the tier and the rounds', () => {
  // Value: protects=a receipt carries review_loop.rounds and the summary line prints depth and rounds; fails_when=the parser drops
  //   rounds or a legacy loop without it gains one; seam=parseReviewLoop and receiptSummaryLine
  test('rounds parse and print; a legacy loop prints no rounds', () => {
    expect(parseReviewLoop({ passes: 1, blocking_found: 0, deferred: 0, fix_checks: 1, rounds: 2 })).toMatchObject({ rounds: 2 });
    const r = { pr: 7, head: 'a'.repeat(40), base: 'main', review_depth: { depth: 'light' }, review_loop: { passes: 1, blocking_found: 0, deferred: 0, fix_checks: 1, rounds: 2 } } as never;
    expect(receiptSummaryLine(r)).toContain('depth=light passes=1 blocking_found=0 deferred=0 fix_checks=1 rounds=2');
    const legacy = { pr: 7, head: 'a'.repeat(40), base: 'main', review_loop: { passes: 2, blocking_found: 1, deferred: 0 } } as never;
    expect(receiptSummaryLine(legacy)).not.toContain('rounds=');
  });
});

const SVG_PATH = 'docs/evals/chart.svg';
const CHART = ['<?xml version="1.0" encoding="UTF-8"?>', '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100" role="img" aria-label="recall by arm">', '  <title>Recall by arm</title>',
  '  <defs><linearGradient id="g"><stop offset="0" stop-color="#4a90d9"/><stop offset="1" stop-color="#1c5fa8"/></linearGradient></defs>', '  <g font-family="sans-serif" font-size="10">',
  '    <rect x="10" y="20" width="40" height="70" fill="url(#g)" style="opacity: 0.9"/>', '    <path d="M10 90 H190" stroke="#333" stroke-width="1"/>', '    <text x="30" y="15" text-anchor="middle">33/41 &amp; up</text>', '    <use href="#g"/>', '  </g>', '</svg>', ''];
const classOf = (p: string, added: string[], removed: string[] = [], created: string[] = []) =>
  classifyDiff({ paths: [p], created, gateTagged: 0, added: { [p]: added }, removed: { [p]: removed }, perPath: [{ path: p, lines: added.length + removed.length, binary: false }] }).class;
const svgClass = (lines: string[]) => classOf(SVG_PATH, lines, [], [SVG_PATH]);
const swap = (from: string, to: string) => CHART.map(l => l.replace(from, to));

describe('GST-850 choice A: a clean chart SVG and a locale value edit stay code (light)', () => {
  // Value: protects=UI text and SVGs keep one batched reader plus the native adversarial pass (the allowlist docs paths were dropped
  //   for review cost); fails_when=a clean chart or a locale value edit plans as docs, or the batched specialist drops a write-up
  //   that publishes numbers; seam=classifyDiff and planReview
  test('a new clean chart SVG is code, and a write-up with it plans light with the batched reader', () => {
    expect(svgClass(CHART)).toBe('code');
    const md = 'docs/evals/run.md';
    const added = { [md]: ['Recall rose to 33/41.'], [SVG_PATH]: CHART };
    const p = plan({ paths: [md, SVG_PATH], created: [SVG_PATH], added, removed: {}, perPath: [{ path: md, lines: 1, binary: false }, { path: SVG_PATH, lines: CHART.length, binary: false }], numbers: scanNumbers(added) });
    expect([p.depth, roles(p)]).toEqual(['light', ['specialist', 'adversarial-native', 'outside-voice']]);
  });
  test('the batched specialist reads a write-up that publishes numbers, and leaves docs out when nothing is published', () => {
    const md = 'docs/evals/run.md', code = 'scripts/score.ts';
    const base = { paths: [code, md], added: { [code]: ['export const k = 1;'], [md]: ['Recall rose to 33/41.'] }, removed: {}, perPath: [{ path: code, lines: 1, binary: false }, { path: md, lines: 1, binary: false }] };
    const batched = (numbers: ReturnType<typeof scanNumbers>) => plan({ ...base, numbers }).dispatches.find(d => d.name === 'batched')!.exclude.join(' ');
    expect(batched(scanNumbers(base.added))).not.toContain(md);
    expect(batched(none)).toContain(md);
  });
  test.each([
    ['json', 'locales/en.json', '  "save": "Save",', '  "save": "Save now",'],
    ['arb', 'lib/l10n/app_en.arb', '  "greeting": "Hello {name}",', '  "greeting": "Hi there {name}",'],
    ['yaml quoted', 'app/i18n/en.yml', '  save: "Save"', '  save: "Save now"'],
    ['yaml plain', 'locales/en.yaml', '    cancel: Cancel', '    cancel: Cancel it'],
    ['po', 'locale/fr/LC_MESSAGES/app.po', 'msgstr "Enregistrer %s"', 'msgstr "Sauvegarder %s"'],
    ['strings', 'Resources/lang/en.lproj/Localizable.strings', '"save" = "Save";', '"save" = "Save now";'],
    ['xliff', 'translations/messages.fr.xlf', '        <target>Enregistrer</target>', '        <target>Sauvegarder</target>'],
    ['ftl', 'locales/en-US/main.ftl', 'welcome = Welcome, { $user }!', 'welcome = Hello, { $user }!'],
    ['properties', 'src/main/resources/i18n/messages_en.properties', 'button.save=Save', 'button.save=Save now'],
  ])('a %s value edit under a locale directory is code', (_n, p, before, after) => {
    expect(classOf(p, [after], [before])).toBe('code');
  });
});

describe('GST-850: every bypass of the line-pattern docs paths stays code', () => {
  // Value: protects=active or bound content never plans as docs; fails_when=any bypass from GST-850 or a sibling spelling classes docs;
  //   seam=classifyDiff
  test.each([
    ['namespaced <s:script>', ['<svg xmlns:s="http://www.w3.org/2000/svg"><s:script>window.x=42</s:script></svg>']],
    ['a <script> element', swap('<title>', '<script>alert(1)</script><title>')],
    ['an uppercase SCRIPT', swap('<title>', '<SCRIPT>alert(1)</SCRIPT><title>')],
    ['a multi-line onload attribute', ['<svg xmlns="http://www.w3.org/2000/svg"', '  onload', '  ="alert(1)">', '</svg>']],
    ['an onclick handler', swap('<rect ', '<rect onclick="alert(1)" ')],
    ['a Vue :fill binding', swap('<rect ', '<rect :fill="leak(document.cookie)" ')],
    ['a v-bind: binding', swap('<rect ', '<rect v-bind:fill="x" ')],
    ['an Alpine x-bind: binding', swap('<rect ', '<rect x-bind:fill="x" ')],
    ['an @click binding', swap('<rect ', '<rect @click="x()" ')],
    ['mustache text', swap('33/41 &amp; up', '{{ constructor.constructor("alert(1)")() }}')],
    ['a foreignObject', swap('<title>', '<foreignObject><div>x</div></foreignObject><title>')],
    ['an animate on href', swap('<use href="#g"/>', '<use href="#g"><animate attributeName="href" to="javascript:alert(1)"/></use>')],
    ['a set element', swap('<use href="#g"/>', '<set attributeName="fill" to="red"/>')],
    ['a doctype with an entity', ['<!DOCTYPE svg [<!ENTITY x "y">]>', ...CHART.slice(1)]],
    ['an xlink:href', swap('<use href="#g"/>', '<use xlink:href="#g"/>')],
    ['an outside use href', swap('<use href="#g"/>', '<use href="https://evil.example/x.svg#a"/>')],
    ['an href off use', swap('<text x="30"', '<text href="#g" x="30"')],
    ['a style url(', swap('style="opacity: 0.9"', 'style="fill: url(#g)"')],
    ['a style @import', swap('style="opacity: 0.9"', 'style="@import url(x.css)"')],
    ['an outside fill url', swap('fill="url(#g)"', 'fill="url(https://evil.example/x)"')],
    ['a CSS-escaped url', swap('fill="url(#g)"', 'fill="\\75rl(https://evil.example/x)"')],
    ['an xml-stylesheet instruction', ['<?xml-stylesheet href="https://evil.example/x.css"?>', ...CHART.slice(1)]],
    ['a CDATA section', swap('33/41 &amp; up', '<![CDATA[<script>x</script>]]>')],
    ['an image element', swap('<title>', '<image href="https://evil.example/x.png"/><title>')],
    ['a style element', swap('<title>', '<style>@import url(x.css);</style><title>')],
    ['another namespace', swap('xmlns="http://www.w3.org/2000/svg"', 'xmlns="http://www.w3.org/1999/xhtml"')],
    ['a numeric entity in an attribute', swap('fill="url(#g)"', 'fill="&#117;rl(https://evil.example/x)"')],
    ['an unclosed root', CHART.slice(0, -2)],
    ['two roots', [...CHART, '<svg xmlns="http://www.w3.org/2000/svg"></svg>']],
    ['text after the root', [...CHART, 'trailing']],
    ['an HTML-closed empty comment <!-->', swap('<title>', '<!--><image width="1" height="1"/>--><title>')],
    ['an HTML-closed empty comment <!--->', swap('<title>', '<!---><foreignObject/>--><title>')],
    ['numeric references spelling an interpolation', swap('33/41 &amp; up', '&#123;&#123;run()&#125;&#125;')],
    ['an attribute interpolation', swap('<text x="30"', '<text class="{{run()}}" x="30"')],
  ])('a new SVG with %s is code', (_n, lines) => {
    expect(svgClass(lines as string[])).toBe('code');
  });
  test('an edited SVG is code even when both sides are clean', () => {
    expect(classOf(SVG_PATH, CHART, swap('33/41', '30/41'))).toBe('code');
    expect(classOf(SVG_PATH, CHART)).toBe('code');
  });
  test.each([
    ['i18n .ts', 'src/i18n/en.ts', "  save: 'Save',", "  save: 'Save now',"],
    ['string-concat HTML', 'src/App.tsx', "const html = '<h1>' + title + '</h1>';", "const html = '<h1>' + leak() + '</h1>';"],
    ['an edit inside an existing <script>', 'src/App.vue', '  const label = "Save";', '  const label = "Save now";'],
    ['a Vue :title binding', 'src/App.vue', '<div :title="user.name">Profile</div>', '<div :title="leak(document.cookie)">Profile</div>'],
    ['a markup value', 'locales/en.json', '  "save": "Save",', '  "save": "<img src=x onerror=alert(1)>",'],
    ['a changed placeholder', 'locales/en.json', '  "hi": "Hi {name}",', '  "hi": "Hi {user.password}",'],
    ['a new mustache expression', 'locales/en.json', '  "hi": "Hi",', '  "hi": "Hi {{constructor.constructor(1)()}}",'],
    ['a vue-i18n linked message', 'locales/en.json', '  "hi": "Hi",', '  "hi": "Hi @:secret.key",'],
    ['an i18next nesting', 'locales/en.json', '  "hi": "Hi",', '  "hi": "Hi $t(secret)",'],
    ['a renamed key', 'locales/en.json', '  "save": "Save",', '  "store": "Save",'],
    ['an escaped character', 'locales/en.json', '  "save": "Save",', '  "save": "\\u003cscript\\u003e",'],
    ['a script URL', 'locales/en.yml', '  link: "https://example.com"', '  link: "javascript:alert(1)"'],
    ['a locale file outside a locale directory', 'src/en.json', '  "save": "Save",', '  "save": "Save now",'],
    ['a locale file under config/', 'config/locales/en.yml', '  save: "Save"', '  save: "Save now"'],
    ['an escaped script scheme', 'locales/en.json', '  "go": "Continue",', '  "go": "java\\nscript:alert(1)",'],
    ['a protocol-relative link', 'locales/en.json', '  "help": "[docs](/help)",', '  "help": "[docs](//evil.example/help)",'],
    ['a YAML null', 'locales/en.yml', '  label: Save', '  label: null'],
    ['a YAML boolean', 'locales/en.yml', '  label: Save', '  label: false'],
    ['a renamed gettext placeholder', 'locale/fr/LC_MESSAGES/app.po', 'msgstr "Bonjour %(name)s"', 'msgstr "Bonjour %(password)s"'],
    ['an Ansible task under a locale role', 'roles/locale/tasks/main.yml', '    command: a-tool one', '    command: b-tool two'],
    ['a non-message .properties under lang/', 'src/main/resources/lang/app.properties', 'db.url=host-a', 'db.url=host-b'],
    ['a non-locale JSON under lang/', 'tools/lang/rules.json', '  "pattern": "^[a-z]+$",', '  "pattern": ".*",'],
    ['a locale value carrying a risk line', 'src/i18n/en.yml', '  command: echo ok', '  command: rm -rf /tmp/x'],
  ])('%s is code', (_n, p, before, after) => {
    expect(classOf(p, [after], [before])).toBe('code');
  });
  test('an added key and the backtracking input are code, and the input finishes fast', () => {
    expect(classOf('locales/en.json', ['  "extra": "Extra",'])).toBe('code');
    expect(classOf('src/i18n/en.yml', ['  title: Hello', '  sub: World'], ['  title: Hello', '  sub: World'])).toBe('code');
    const t = performance.now();
    expect(classOf('locales/en.yml', ['  save: "' + '\\'.repeat(10_000) + 'x'], ['  save: "Save"'])).toBe('code');
    expect(classOf('locales/en.yml', ['  save: "' + '\\'.repeat(9_999) + '"'], ['  save: "Save"'])).toBe('code');
    expect(performance.now() - t).toBeLessThan(100);
  });
});

describe('GST-850: security reaches outbound URLs, archives, path traversal and every child_process spelling', () => {
  // Value: protects=an SSRF, archive-extraction, traversal or shell-exec diff reaches the full panel; fails_when=a spelling of any of
  //   them reads light, or a literal URL, a spawnSync import or a tarball create raises a class; seam=matchRisk
  test.each([
    "import { exec } from 'node:child_process';", 'import { execSync as run } from "child_process";', "import { spawn, spawnSync } from 'node:child_process';",
    "import cp from 'node:child_process';", "import * as cp from 'child_process';", "import cp, { spawnSync } from 'child_process';",
    "const { exec } = require('child_process');", "const cp = require('node:child_process');", "const cp = await import('node:child_process');",
    'exec(cmd, cb);', 'cp.exec(cmd);', "import { spawnSync } from 'node:child_process';", "import type { ExecOptions } from 'node:child_process';",
    "const r = await fetch('https://api.github.com/repos');", 'r = requests.request("GET", user_url)', "http.get('http://x.example/', { hostname: req.query.t }, cb);", 'const res = await fetch(url);', "await fetch('https://' + host + '/v1');", 'https.get(target, cb);', 'await axios.get(req.query.u);', 'const body = await got(url).text();',
    'r = requests.get(url, timeout=5)', 'urllib.request.urlopen(target)', 'const next = new URL(req.query.next, base);', "import { request } from 'undici';",
    "const res = await fetch('https://x.example', { redirect: 'follow' });", 'maxRedirects: 10,', 'r = httpx.get("https://x.example", follow_redirects=True)', 'const p = process.env.HTTPS_PROXY;', 'const agent = new HttpsProxyAgent(p);',
    "const ALLOWED_HOSTS = ['api.example.com'];", 'hostAllowlist.push(h);',
    'await tar.x({ file, cwd: dest });', 'new AdmZip(buf).extractAllTo(dir, true);', "import yauzl from 'yauzl';", "import extract from 'extract-zip';", 'zipfile.ZipFile(p).extractall(d)',
    'tarfile.open(p).extractall(d)', 'tar -xzf "$TGZ" -C "$DIR"', 'unzip -o "$ZIP" -d "$DIR"', 'fs.writeFileSync(path.join(root, entry.path), data);', 'const dest = path.resolve(out, req.params.name);',
    "if (rel.startsWith('..')) throw new Error('escape');", "if (parts.includes('..')) return;",
  ])('%s is security', line => {
    expect(risk(['src/net.ts'], { 'src/net.ts': [line] })).toEqual(['security']);
  });
  test('a named import split over lines is security, from either side of the diff', () => {
    const split = ['import {', '  spawnSync,', '  exec,', "} from 'node:child_process';"];
    expect(risk(['src/run.ts'], { 'src/run.ts': split })).toEqual(['security']);
    expect([...matchRisk({ codePaths: ['src/run.ts'], added: {}, removed: { 'src/run.ts': split }, scopeAuth: false }).keys()]).toEqual(['security']);
    expect(risk(['src/run.ts'], { 'src/run.ts': ['import {', '  type ExecOptions,', '  exec as run,', "} from 'node:child_process';"] })).toEqual(['security']);
  });
  test('a literal new URL, tarball creation, parent-dir joins and look-alike names are not security', () => {
    for (const line of ["const u = new URL('https://example.com');", 'const here = new URL(import.meta.url);', 'tar -czf out.tgz dir', "const root = path.join(import.meta.dir, '..');",
      'const m = re.exec(line);', "ENV.fetch('HOME')", 'git fetch origin main'])
      expect(risk(['src/run.ts'], { 'src/run.ts': [line] })).toEqual([]);
  });
});

describe('GST-3041: Swift networking is security, SwiftUI is not', () => {
  // Value: protects=a Swift diff that adds an outbound HTTP client still reaches the full panel now that .swift no longer fails closed;
  //   fails_when=URLSession, URLRequest, NWConnection or Alamofire reads light, or an ordinary SwiftUI view raises a class; seam=matchRisk
  test.each([
    'let (data, _) = try await URLSession.shared.data(for: request)', 'let session = URLSession(configuration: .ephemeral)',
    'var request = URLRequest(url: endpoint)', 'let conn = NWConnection(host: host, port: 443, using: .tls)', 'import Alamofire', 'AF.request(url).responseDecodable(of: Item.self) { _ in }',
  ])('%s is security', line => {
    expect(risk(['App/Client.swift'], { 'App/Client.swift': [line] })).toEqual(['security']);
  });
  test('an ordinary SwiftUI view is not security', () => {
    for (const line of ['struct ReviewView: View {', '  var body: some View { Text("Saved") }', 'let url = URL(string: "https://example.com")!', '@State private var request = ""'])
      expect(risk(['App/ReviewView.swift'], { 'App/ReviewView.swift': [line] })).toEqual([]);
  });
});

describe('GST-3052: Swift user-data access, permission requests and on-device storage plan full; plain SwiftUI does not', () => {
  // Value: protects=an iOS diff that reads health or calendar data, asks for a privacy permission, or writes, deletes, protects
  //   or sets how long user files live on the device reaches the full panel now that .swift no longer fails closed;
  //   fails_when=any line below reads light, an ordinary SwiftUI or UserDefaults line raises a class, or a non-Swift path
  //   naming these APIs (this module's own patterns) raises one; why_new=GST-3052: ghome#10, #14 and #31 planned light;
  //   seam=matchRisk; no_claim=what the full panel finds
  test.each([
    'SFSpeechRecognizer.requestAuthorization { status in done(status == .authorized) }',
    'let granted = await AVAudioApplication.requestRecordPermission()',
    'AVAudioSession.sharedInstance().requestRecordPermission { ok in done(ok) }',
    'try await health.requestAuthorization(toShare: [], read: readTypes)',
    'let ok = try await events.requestFullAccessToEvents()',
    'events.requestAccess(to: .event) { ok, _ in done(ok) }',
    'locations.requestWhenInUseAuthorization()',
    'AVCaptureDevice.requestAccess(for: .audio) { _ in }',
    'PHPhotoLibrary.requestAuthorization(for: .readWrite) { _ in }',
  ])('%s is security', line => {
    expect(risk(['App/Talk/Dictation.swift'], { 'App/Talk/Dictation.swift': [line] })).toEqual(['security']);
  });
  test.each([
    'import HealthKit', 'private let health = HKHealthStore()',
    'let query = HKSampleQuery(sampleType: sleep, predicate: nil, limit: 50, sortDescriptors: nil) { _, _, _ in }',
    'let stats = HKStatisticsCollectionQuery(quantityType: steps, quantitySamplePredicate: nil, options: .cumulativeSum, anchorDate: start, intervalComponents: day)',
    'import EventKit', 'private let events = EKEventStore()', 'return events.calendars(for: .event).map(Self.summary)',
    'let found = events.events(matching: events.predicateForEvents(withStart: from, end: to, calendars: nil))',
    'try blob.write(to: notesURL, options: [.atomic, .completeFileProtection])', 'try text.write(to: fileURL, atomically: true, encoding: .utf8)',
    'try? FileManager.default.removeItem(at: draftFile)', 'try files.removeItem(atPath: path)', 'try FileManager.default.trashItem(at: old, resultingItemURL: nil)',
    'guard FileManager.default.createFile(atPath: spill.path, contents: Data(count: size)) else { throw SpillError.create }',
    'let handle = try FileHandle(forWritingTo: spill)', 'let handle = try FileHandle(forUpdating: spill)', 'try handle.write(contentsOf: page)',
    'try files.setAttributes([.protectionKey: FileProtectionType.complete], ofItemAtPath: path)', 'let mode = NSFileProtectionCompleteUntilFirstUserAuthentication',
    'let shared = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: "group.example.app")',
    'values.isExcludedFromBackup = true',
    'static let recordingRetentionDays = 7', 'let keepDays: Int = 30', 'try archive.prune(olderThan: cutoff)',
  ])('%s is data', line => {
    expect(risk(['Packages/Core/Sources/Core/Notes/Store.swift'], { 'Packages/Core/Sources/Core/Notes/Store.swift': [line] })).toEqual(['data']);
  });
  test('ordinary SwiftUI, UserDefaults, reads and type mentions raise no class', () => {
    for (const line of [
      'import SwiftUI', 'struct HealthCard: View {', '  var body: some View { Text(event.title) }', '@AppStorage("speaksAnswers") private var speaksAnswers = true',
      'let on = UserDefaults.standard.bool(forKey: "speaksAnswers")', 'defaults.set(encoded, forKey: Self.key)', 'didSet { defaults?.set(speaksAnswers, forKey: Self.speaksKey) }',
      'switch SFSpeechRecognizer.authorizationStatus() {', 'func tint(of calendar: EKCalendar) -> Color { Color(cgColor: calendar.cgColor) }',
      'let bytes = try Data(contentsOf: url)', 'let scratch = FileManager.default.temporaryDirectory', 'print(line, to: &log)', 'stream.write(to: &output)',
      'let expiresAt = token.expiresAt', 'let settled = true', 'let subtitle = "Today"', 'func requestAccessToken() async throws -> String',
    ]) expect(risk(['App/Home/HealthCard.swift'], { 'App/Home/HealthCard.swift': [line] })).toEqual([]);
  });
  test('a product file named *Test.swift is still read, and a call split across lines still matches', () => {
    expect(risk(['App/Hearing/HearingTest.swift'], { 'App/Hearing/HearingTest.swift': ['guard await AVAudioApplication.requestRecordPermission() else { return }'] })).toEqual(['security']);
    for (const lines of [['try FileManager.default.removeItem(', '  at: draftFile', ')'], ['try blob.write(', '  to: notesURL,', '  options: .atomic', ')'], ['let handle = try FileHandle(', '  forWritingTo: spill', ')']])
      expect(risk(['App/Notes/Store.swift'], { 'App/Notes/Store.swift': lines })).toEqual(['data']);
  });
  test('the Swift rules read only .swift paths outside XCTest targets', () => {
    for (const p of ['lib/review-risk.ts', 'docs/ios.md', 'Sources/Bridge.m', 'Tests/AppTests/StoreTests.swift', 'Packages/Core/Tests/CoreTests/Support.swift', 'App/StoreTests.swift'])
      expect(risk([p], { [p]: ['const r = /\\bHKHealthStore\\b/;', 'SFSpeechRecognizer.requestAuthorization { _ in }', 'try FileManager.default.removeItem(at: url)'] })).toEqual([]);
  });
});

describe('GST-850: money reaches metering, charge and credit code', () => {
  // Value: protects=a billing-client or metering diff gets the money reader; fails_when=gbrain-evals #289 reads required=none again,
  //   or costume, a CLI usage line or a proxy with no billing names money; seam=matchRisk and targetedClasses
  test('gbrain-evals #289 (metering proxy and particle billing clients) reads money, each code path on its own', () => {
    const x = JSON.parse(fs.readFileSync(path.join(ROOT, 'test/fixtures/review-risk/gbrain-evals-289.json'), 'utf8'));
    expect(targetedClasses({ paths: x.paths, added: x.added, removed: x.removed, scope: { SCOPE_AUTH: 'false' }, gateTagged: 0 }).classes).toEqual(['money']);
    expect(classifyDiff({ paths: x.paths, added: x.added, removed: x.removed, gateTagged: 0 }).risk).toContain('money');
    const code = Object.keys({ ...x.added, ...x.removed });
    expect(code.length).toBe(7);
    for (const p of code) expect(matchRisk({ codePaths: [p], added: { [p]: x.added[p] ?? [] }, removed: { [p]: x.removed[p] ?? [] }, scopeAuth: false }).has('money')).toBe(true);
  });
  test('metering, charge and credit words and pairs name money; costume, CLI usage and a plain proxy do not', () => {
    expect(risk(['eval/runner/harness-metering-proxy.ts'])).toEqual(['money']);
    expect(risk(['lib/usage-tokens.ts'])).toEqual(['money']);
    for (const line of ['if (compatMayHaveBilled(e)) break;', 'const left = credits - spent;', 'await meter.record(n);', 'const usd = res.usage.output_tokens * rate;',
      'const billingProxy = startProxy();', 'export class CostClient {', 'const billable = true;'])
      expect(risk(['src/run.ts'], { 'src/run.ts': [line] })).toEqual(['money']);
    expect(risk(['src/costume.ts'])).toEqual([]);
    expect(risk(['src/cli/usage.ts'], { 'src/cli/usage.ts': ['export function printUsage() { console.log(USAGE); }'] })).toEqual([]);
    expect(risk(['src/proxy.ts'], { 'src/proxy.ts': ['const target = proxyTarget(host);'] })).toEqual([]);
    expect(risk(['src/geometry.ts'], { 'src/geometry.ts': ['const diameter = 2 * r; // a parameter'] })).toEqual([]);
    expect(classifyDiff({ paths: ['docs/usage.md'], gateTagged: 0, added: { 'docs/usage.md': ['Usage: gstack run'] }, removed: {} }).risk).toEqual([]);
  });
});
