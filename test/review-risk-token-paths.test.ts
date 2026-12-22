/**
 * GST-1350 (FOUN-32, FOUN-87): founderstar's scripts/ui/token.gd is a Godot UI design-token file, and the secret-path
 * rule matched its name alone, so a copy-only PR (founderstar#546) was gate class at full depth. A token-named file is a
 * secret path only when its changed lines hold a secret-shaped value; a secrets or credentials name, a key file or a
 * dotenv file stays a secret path by name.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { collectCommit, collectLive } from '../lib/review-collect';
import { reviewExclude } from '../lib/review-exclude';
import { REVIEW_EXCLUDE_KEY_VERSION } from '../lib/ship-policy';
import { createHash } from 'node:crypto';
import { depthOfCommitInput, isGatePath, nextStep, planReviewAt, ROLE_EFFORT, scanNumbers, type PlanInput } from '../lib/review-depth';
import { matchRisk, secretPath } from '../lib/review-risk';
import { targetedClasses } from '../lib/review-targeted';
import { asMainWhenAFixRaised } from './helpers/fixed-blocker-replay';
import { asMainBeforeGst3562 } from './helpers/gst3562-replay';
import { asMainBeforeGst4140 } from './helpers/gst4140-replay';
import { asMainBeforeHarn92 } from './helpers/harn92-replay';
import { asMainBeforeLightSplit } from './helpers/light-reliability-replay';

const GODOT_TOKENS = ['class_name UIToken', 'extends RefCounted', 'const COLOR_PRIMARY := Color("#ff6a00")', 'const SPACING_MD := 12', 'const LABEL_PLAY := "Play"'];
const BENIGN: Record<string, string[]> = {
  'scripts/ui/token.gd': GODOT_TOKENS,
  'design-tokens.json': ['{ "color": { "primary": "#ff6a00" }, "space": { "md": 12 } }'],
  'ui/tokens.css': [':root { --color-primary: #ff6a00; --space-md: 12px; }'],
};
/** Built at run time so the credential scan never reads a key-shaped literal in this file. */
const fakePat = () => ['ghp', '_', 'x7Qm2Lp9Vr4Tn8Kw3Hs6', 'Jd1Fz5Bc0YaUe4Gq'].join('');
const googleToken = () => JSON.stringify({ token: 'ya29.' + 'x'.repeat(60), refresh_token: '1//0' + 'y'.repeat(40) });
const NAMED: Record<string, string[]> = {
  'token.json': [googleToken()],
  'auth/token': ['z'.repeat(40)],
  'config/tokens.yaml': ['primary: ff6a00'],
  'cache/tokens.db': [],
  'theme/token.ts': ['export const token = { colorPrimary: "#ff6a00", spaceMd: 12 };'],
  'lib/token.ts': ['const API_TOKEN = "' + ['Zx9Qw8Er7Ty6Ui5Op4', 'As3Df2Gh1Jk0Lm'].join('') + '";'],
  '.env': ['LOG_LEVEL=debug'],
  'deploy/.env.production': ['LOG_LEVEL=info'],
  '.ssh/id_rsa': ['not shown'],
  'certs/server.pem': ['not shown'],
  'credentials.json': ['{ "type": "service_account" }'],
  'secrets/prod.yaml': ['region: us-east-1'],
};

const risk = (p: string, added: string[]) => matchRisk({ codePaths: [p], added: { [p]: added }, scopeAuth: false });
const depth = (p: string, added: string[]) => depthOfCommitInput({ paths: [p], added: { [p]: added }, removed: {}, gateTagged: 0, scope: {} });

describe('GST-1350: a token-named file is a secret path only on secret-shaped content', () => {
  // Value: protects=design-token files (token.gd, design-tokens.json, tokens.css) review at the depth their content earns;
  //   fails_when=the token name alone raises the secret class, the gate class or a kept gate path; seam=matchRisk + classifyDiff + isGatePath
  test.each(Object.entries(BENIGN))('%s with design tokens is not secret, not gate', (p, added) => {
    expect(risk(p, added).has('secret')).toBe(false);
    expect(isGatePath(p)).toBe(false);
    const d = depth(p, added);
    expect(d.class).not.toBe('gate');
    expect(d.risk).not.toContain('secret');
  });

  // Value: protects=a token file that carries a credential still gets the secret class and the gate class;
  //   fails_when=the content check misses a key-shaped value on an added or a removed line; seam=matchRisk + classifyDiff
  test.each(['scripts/ui/token.gd', 'ui/tokens.css'])('%s holding a secret-shaped value stays secret and gate', p => {
    const line = `const API_TOKEN := "${fakePat()}"`;
    expect(risk(p, [...BENIGN[p]!, line]).get('secret')).toBe('secret path: ' + p);
    expect(matchRisk({ codePaths: [p], added: {}, removed: { [p]: [line] }, scopeAuth: false }).has('secret')).toBe(true);
    const d = depth(p, [line]);
    expect(d.class).toBe('gate');
    expect(d.risk).toContain('secret');
  });

  // Value: protects=secret and credential names, private keys, dotenv files and token files that are not style or engine files
  //   (code such as token.ts, json, yaml, no extension, binary) stay secret by name, whatever they hold; fails_when=narrowing the token rule drops one of them, or a key file reads as anything below gate; seam=matchRisk + classifyDiff + isGatePath
  test.each(Object.entries(NAMED))('%s stays secret and gate by name alone', (p, added) => {
    expect(risk(p, added).get('secret')).toBe('secret path: ' + p);
    expect(isGatePath(p) || secretPath(p, added)).toBe(true);
    const d = depth(p, added);
    expect(d.class).toBe('gate');
    expect(d.risk).toContain('secret');
  });

  // Value: protects=a token-named style or engine file whose lines cannot be read (binary, no text) fails closed to a secret path;
  //   fails_when=an empty line set reads as benign; seam=matchRisk
  test('a token-named style or engine file with no readable lines stays secret', () => {
    expect(risk('scripts/ui/token.gd', []).has('secret')).toBe(true);
    expect(matchRisk({ codePaths: ['ui/tokens.css'], scopeAuth: false }).has('secret')).toBe(true);
  });

  // Value: protects=a dotenv template holds no secrets by convention; fails_when=.env.example raises the secret class on its name; seam=matchRisk
  test('.env.example is not a secret path by name', () => {
    expect(risk('.env.example', ['OPENAI_API_KEY=']).has('secret')).toBe(false);
  });
});

describe('#5018: static markup, vector and structured-doc files under tokens/ are judged by their changed lines', () => {
  const BENIGN_ASSETS: Record<string, string[]> = {
    'brand/tokens/swatches.html': ['<td>#ff6a00</td>'],
    'brand/tokens/swatches.htm': ['<td>#ff6a00</td>'],
    'brand/tokens/swatches.css': [':root { --accent: #ff6a00; }'],
    'design/tokens/palette.svg': ['<rect fill="#ff6a00" width="24" height="24"/>'],
    'docs/tokens/README.md': ['# Design Tokens', '| `--accent` | `#ff6a00` | Primary accent |'],
    'docs/tokens/guide.mdx': ['<Swatch color="#ff6a00" />'],
    'docs/tokens/notes.markdown': ['Primary accent is `#ff6a00`.'],
    'docs/tokens/spec.rst': ['Design tokens reference'],
    'docs/tokens/spec.adoc': ['= Design Tokens'],
    'docs/tokens.md': ['# Design Tokens'],
    'brand/tokens.html': ['<td>#ff6a00</td>'],
    'design/tokens.svg': ['<rect fill="#ff6a00" width="24" height="24"/>'],
  };

  // Value: protects=#5018: benign design-token markup, style, vector and structured-doc assets are not false-flagged as
  //   secret or gate paths; fails_when=brand/tokens/swatches.html, design/tokens/palette.svg or docs/tokens/README.md
  //   raises secret/gate on benign swatch content; seam=secretPath + matchRisk + depthOfCommitInput + targetedClasses
  test.each(Object.entries(BENIGN_ASSETS))('%s with benign content is not secret, not gate', (p, added) => {
    expect(secretPath(p, added)).toBe(false);
    expect(risk(p, added).has('secret')).toBe(false);
    const d = depth(p, added);
    expect(d.class).not.toBe('gate');
    expect(d.risk).not.toContain('secret');
    expect(targetedClasses({ paths: [p], added: { [p]: added }, removed: {}, scope: {}, gateTagged: 0, consumed: [] }).classes).toEqual([]);
  });

  test('docs/tokens/README.md edited alongside benign code does not promote the diff to gate', () => {
    const added = {
      'src/button.ts': ['export const label = "Save";'],
      'docs/tokens/README.md': ['| `--accent` | `#ff6a00` | Primary accent |'],
    };
    const d = depthOfCommitInput({ paths: Object.keys(added), added, removed: {}, gateTagged: 0, scope: {} });
    expect({ class: d.class, depth: d.depth, risk: d.risk }).toEqual({ class: 'code', depth: 'light', risk: [] });
  });

  // Value: protects=a credential-shaped line, unreadable lines, active SVG or secret-named parent directory still blocks
  //   on markup/vector/doc assets; fails_when=broadening TOKEN_SOURCE drops real secret or security signals; seam=secretPath + matchRisk + depthOfCommitInput
  test.each(['brand/tokens/swatches.html', 'design/tokens/palette.svg', 'docs/tokens/README.md'])('%s with a secret-shaped line or empty lines stays secret and gate', p => {
    const pat = `<p>${fakePat()}</p>`;
    const bearer = 'Authorization: Bearer tok_' + 'Ab3Cd4Ef5Gh6Ij7Kl8Mn9Op0Qr1St2Uv';
    const envKv = 'API_TOKEN=' + ['Zx9Qw8Er7Ty6Ui5Op4', 'As3Df2Gh1Jk0Lm'].join('');
    for (const line of [pat, bearer, envKv]) {
      expect(secretPath(p, [line])).toBe(true);
      expect(risk(p, [line]).get('secret')).toBe('secret path: ' + p);
      expect(matchRisk({ codePaths: [p], added: {}, removed: { [p]: [line] }, scopeAuth: false }).has('secret')).toBe(true);
    }
    expect(secretPath(p, [])).toBe(true);
    expect(secretPath(p)).toBe(true);
    const d = depthOfCommitInput({ paths: ['src/app.ts', p], added: { 'src/app.ts': ['export const x = 1;'], [p]: [pat] }, removed: {}, gateTagged: 0, scope: {} });
    expect(d.class).toBe('gate');
    expect(d.depth).toBe('full');
  });

  test('OAuth payloads in HTML, $GH_TOKEN in token docs, active SVG, env-secret reads, and credential-printing commands remain caught', () => {
    // OAuth JSON payload pasted into an HTML page keeps secretPath, targeted secret reader, and gate/full depth.
    const oauthHtml = `<pre>${googleToken()}</pre>`;
    expect(secretPath('support/tokens/debug.html', [oauthHtml])).toBe(true);
    expect(targetedClasses({ paths: ['support/tokens/debug.html'], added: { 'support/tokens/debug.html': [oauthHtml] }, removed: {}, scope: {}, gateTagged: 0, consumed: [] }).classes).toContain('secret');
    const oauthDepth = depth('support/tokens/debug.html', [oauthHtml]);
    expect({ class: oauthDepth.class, depth: oauthDepth.depth }).toEqual({ class: 'gate', depth: 'full' });

    // HTML OAuth form-post responses (either attribute order, single-line or multi-line, added or removed) stay secret.
    const opaque = 'opaque'.repeat(4);
    const formPostCases = [
      [`<input type="hidden" name="access_token" value="${opaque}" />`],
      [`<input type="hidden" value="${opaque}" name="refresh_token" />`],
      [`<input name=id_token value=${opaque}>`],
      ['<input type="hidden"', '  name="access_token"', `  value="${opaque}" />`],
      [`<meta name="api_token" content="${opaque}">`],
    ];
    for (const lines of formPostCases) {
      expect(secretPath('support/tokens/response.html', lines)).toBe(true);
      expect(risk('support/tokens/response.html', lines).has('secret')).toBe(true);
      expect(matchRisk({ codePaths: ['support/tokens/response.html'], added: {}, removed: { 'support/tokens/response.html': lines }, scopeAuth: false }).has('secret')).toBe(true);
      expect(targetedClasses({ paths: ['support/tokens/response.html'], added: { 'support/tokens/response.html': lines }, removed: {}, scope: {}, gateTagged: 0, consumed: [] }).classes).toContain('secret');
    }

    // Unquoted OAuth callback URL query/fragment/form-urlencoded lines (added or removed) stay secret.
    const callbackCases = [
      `<a href="/callback#access_token=${opaque}&token_type=bearer">callback</a>`,
      `<a href="/cb?state=abc&amp;refresh_token=${opaque}">callback</a>`,
      `https://app.example/cb?id_token=${opaque}&state=1`,
      `grant_type=authorization_code&client_secret=${opaque}`,
    ];
    for (const line of callbackCases) {
      expect(secretPath('support/tokens/debug.html', [line])).toBe(true);
      expect(risk('support/tokens/debug.html', [line]).has('secret')).toBe(true);
      expect(matchRisk({ codePaths: ['support/tokens/debug.html'], added: {}, removed: { 'support/tokens/debug.html': [line] }, scopeAuth: false }).has('secret')).toBe(true);
      expect(targetedClasses({ paths: ['support/tokens/debug.html'], added: { 'support/tokens/debug.html': [line] }, removed: {}, scope: {}, gateTagged: 0, consumed: [] }).classes).toContain('secret');
    }

    // Benign UI text, placeholders, and non-credential design-token inputs/links are not false-flagged.
    expect(secretPath('brand/tokens/swatches.html', ['<button>Show design tokens</button>'])).toBe(false);
    expect(secretPath('brand/tokens/swatches.html', ['<input type="color" name="token_color" value="#2563eb">'])).toBe(false);
    expect(secretPath('brand/tokens/swatches.html', ['<input type="hidden" name="access_token" value="">'])).toBe(false);
    expect(secretPath('brand/tokens/swatches.html', ['<input name="access_token"><input value="submit_button_123456">'])).toBe(false);
    expect(secretPath('brand/tokens/swatches.html', ['<a href="/docs/tokens?section=colors#palette">Palette</a>'])).toBe(false);
    expect(secretPath('brand/tokens/swatches.html', ['<a href="/callback#access_token=<YOUR_TOKEN>">Docs</a>'])).toBe(false);

    // Mixed diff where docs/tokens/README.md echoes $GH_TOKEN raises gate/full via SECRET_LINE.
    const mixedEcho = depthOfCommitInput({
      paths: ['src/button.ts', 'docs/tokens/README.md'],
      added: { 'src/button.ts': ['export const label = "Save";'], 'docs/tokens/README.md': ['Run `echo $GH_TOKEN` to check auth.'] },
      removed: {},
      gateTagged: 0,
      scope: {},
    });
    expect({ class: mixedEcho.class, depth: mixedEcho.depth }).toEqual({ class: 'gate', depth: 'full' });

    const svg = depth('design/tokens/palette.svg', ['<svg><script>alert(1)</script></svg>']);
    expect(svg.risk).toContain('security');
    expect(svg.risk).toContain('secret');
    expect(svg.depth).toBe('full');

    // Active browser-executed HTML under tokens/ keeps secretPath and targeted secret review.
    const activeHtml = "<script>console.log(sessionStorage.getItem('access_token'))</script>";
    expect(secretPath('tokens/callback.html', [activeHtml])).toBe(true);
    expect(targetedClasses({ paths: ['tokens/callback.html'], added: { 'tokens/callback.html': [activeHtml] }, removed: {}, scope: {}, gateTagged: 0, consumed: [] }).classes).toContain('secret');
    expect(secretPath('public/tokens/callback.html', ['<body onload="navigator.credentials.get()">'])).toBe(true);

    const htmlEnv = depth('brand/tokens/swatches.html', ['<script>const t = process.env.API_TOKEN;</script>']);
    expect(htmlEnv.risk).toContain('secret');
    expect(htmlEnv.class).toBe('gate');
    expect(htmlEnv.depth).toBe('full');

    const docCmd = depth('docs/tokens/README.md', ['Run `mcp get gbrain` to inspect your stored token.']);
    expect(docCmd.risk).toContain('security');
    expect(docCmd.depth).toBe('full');
  });

  test('symlinks to token-named markup/doc files and removed PATs under review_exclude_paths stay protected', () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'token-edge-')));
    try {
      const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_GLOBAL: path.join(root, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
      fs.writeFileSync(path.join(root, 'gitconfig'), '[commit]\n\tgpgsign = false\n[init]\n\tdefaultBranch = main\n');
      const sh = (c: string) => { const r = spawnSync('bash', ['-c', c], { cwd: root, env, encoding: 'utf8', timeout: 60_000 }); if (r.status !== 0) throw new Error(`${c}: ${r.stderr}`); return r.stdout.trim(); };
      fs.mkdirSync(path.join(root, '.gstack'), { recursive: true });
      fs.mkdirSync(path.join(root, 'receipts/tokens'), { recursive: true });
      fs.writeFileSync(path.join(root, '.gstack/ship-policy.json'), JSON.stringify({ review_exclude_paths: ['receipts/**'], min_gstack_version: REVIEW_EXCLUDE_KEY_VERSION }) + '\n');
      fs.writeFileSync(path.join(root, 'receipts/tokens/note.md'), fakePat() + '\n');
      sh('git init -q && git add -A && git commit -qm base');
      const base = sh('git rev-parse HEAD');

      // Replacing a PAT in an excluded token doc with benign text must keep the file as gate-path via removed lines.
      fs.writeFileSync(path.join(root, 'receipts/tokens/note.md'), 'removed\n');
      sh('git commit -qam scrub');
      const scrubHead = sh('git rev-parse HEAD');
      const cScrub = collectCommit(root, base, scrubHead);
      const excl = reviewExclude({ root, baseSha: base, ref: 'main', mergeBase: cScrub.mergeBase!, head: scrubHead, perPath: cScrub.perPath, added: cScrub.added, removed: cScrub.removed, classRoot: cScrub.root ?? [], gateTagged: new Set(), context: 'test' });
      expect(excl.state).toBe('active');
      if (excl.state === 'active') expect(excl.kept).toContainEqual({ path: 'receipts/tokens/note.md', reason: 'gate-path' });
      // Also fails closed if a caller omits removed lines on a modified token doc.
      const exclNoRemoved = reviewExclude({ root, baseSha: base, ref: 'main', mergeBase: cScrub.mergeBase!, head: scrubHead, perPath: cScrub.perPath, added: cScrub.added, classRoot: cScrub.root ?? [], gateTagged: new Set(), context: 'test' });
      expect(exclNoRemoved.state).toBe('active');
      if (exclNoRemoved.state === 'active') expect(exclNoRemoved.kept).toContainEqual({ path: 'receipts/tokens/note.md', reason: 'gate-path' });

      // Symlinks under tokens/ never receive the static-file exemption (mode 120000 is flagged in executables).
      if (process.platform !== 'win32') {
        sh(`git checkout -q ${base} -b symlink-test`);
        fs.mkdirSync(path.join(root, 'public/tokens'), { recursive: true });
        fs.symlinkSync('../../deploy/.env', path.join(root, 'public/tokens/guide.md'));
        fs.symlinkSync('../../deploy/.env', path.join(root, 'public/tokens/swatches.html'));
        sh('git add -A && git commit -qm symlink');
        const symHead = sh('git rev-parse HEAD');
        const cSym = collectCommit(root, base, symHead);
        expect(cSym.executables).toContain('public/tokens/guide.md');
        expect(cSym.executables).toContain('public/tokens/swatches.html');
        const dSym = depthOfCommitInput({ ...cSym, scope: {}, gateTagged: 0 });
        expect({ class: dSym.class, depth: dSym.depth }).toEqual({ class: 'gate', depth: 'full' });
        expect(targetedClasses({ ...cSym, scope: {}, gateTagged: 0 }).classes).toContain('secret');

        // Replacing a base-side symlink with regular benign HTML (type-change 120000 -> 100644) retains secret review in collectCommit and collectLive.
        sh('git branch -f main HEAD');
        const symBase = sh('git rev-parse HEAD');
        fs.unlinkSync(path.join(root, 'public/tokens/swatches.html'));
        fs.writeFileSync(path.join(root, 'public/tokens/swatches.html'), '<div>#ff6a00</div>\n');
        const cLiveTypeChange = collectLive(root, 'main');
        expect(cLiveTypeChange.executables).toContain('public/tokens/swatches.html');
        expect(depthOfCommitInput({ ...cLiveTypeChange, scope: {}, gateTagged: 0 }).class).toBe('gate');
        expect(targetedClasses({ ...cLiveTypeChange, scope: {}, gateTagged: 0 }).classes).toContain('secret');
        sh('git add -A && git commit -qm replace-symlink-with-html');
        const typeChangeHead = sh('git rev-parse HEAD');
        const cCommitTypeChange = collectCommit(root, symBase, typeChangeHead);
        expect(cCommitTypeChange.executables).toContain('public/tokens/swatches.html');
        expect(depthOfCommitInput({ ...cCommitTypeChange, scope: {}, gateTagged: 0 }).class).toBe('gate');
        expect(targetedClasses({ ...cCommitTypeChange, scope: {}, gateTagged: 0 }).classes).toContain('secret');
      }

      // Rotating only the value line of a multiline HTML OAuth form (git diff -U0 omits unchanged name="access_token") retains secret review.
      sh(`git checkout -q ${base} -b multiline-form-test`);
      fs.mkdirSync(path.join(root, 'support/tokens'), { recursive: true });
      fs.writeFileSync(path.join(root, 'support/tokens/response.html'), '<form>\n  <input type="hidden"\n    name="refresh_token"\n    value="opaque_old_token_123456" />\n</form>\n');
      sh('git add -A && git commit -qm base-multiline-form');
      const formBase = sh('git rev-parse HEAD');
      sh('git branch -f main HEAD');
      fs.writeFileSync(path.join(root, 'support/tokens/response.html'), '<form>\n  <input type="hidden"\n    name="refresh_token"\n    value="opaque_new_token_654321" />\n</form>\n');
      const cFormLive = collectLive(root, 'main');
      expect(cFormLive.executables).toContain('support/tokens/response.html');
      expect(targetedClasses({ ...cFormLive, scope: {}, gateTagged: 0 }).classes).toContain('secret');
      sh('git commit -qam rotate-multiline-form-value');
      const formHead = sh('git rev-parse HEAD');
      const cFormCommit = collectCommit(root, formBase, formHead);
      expect(cFormCommit.executables).toContain('support/tokens/response.html');
      expect(targetedClasses({ ...cFormCommit, scope: {}, gateTagged: 0 }).classes).toContain('secret');
      expect(depthOfCommitInput({ ...cFormCommit, scope: {}, gateTagged: 0 }).class).toBe('gate');

      // Editing a benign line in an HTML file under tokens/ that already contains a <script> block retains secret review.
      sh(`git checkout -q ${base} -b active-html-test`);
      fs.mkdirSync(path.join(root, 'public/tokens'), { recursive: true });
      fs.writeFileSync(path.join(root, 'public/tokens/callback.html'), '<div>old</div>\n<script>navigator.credentials.get();</script>\n');
      sh('git add -A && git commit -qm base-active-html');
      const activeBase = sh('git rev-parse HEAD');
      fs.writeFileSync(path.join(root, 'public/tokens/callback.html'), '<div>new</div>\n<script>navigator.credentials.get();</script>\n');
      sh('git commit -qam edit-benign-line-in-active-html');
      const cActive = collectCommit(root, activeBase, sh('git rev-parse HEAD'));
      expect(cActive.executables).toContain('public/tokens/callback.html');
      expect(targetedClasses({ ...cActive, scope: {}, gateTagged: 0 }).classes).toContain('secret');

      // A mode-100644 shebang script under an excluded token-doc path stays kept as gate-path even when .gitattributes marks *.md binary.
      sh(`git checkout -q ${base} -b gitattr-binary-shebang-test`);
      fs.writeFileSync(path.join(root, '.gitattributes'), '*.md binary\n');
      sh('git add .gitattributes && git commit -qm attr-binary');
      const attrBase = sh('git rev-parse HEAD');
      fs.writeFileSync(path.join(root, 'receipts/tokens/run.md'), '#!/bin/sh\necho hi\n');
      sh('git add -A && git commit -qm add-binary-attr-shebang');
      const attrHead = sh('git rev-parse HEAD');
      const cAttr = collectCommit(root, attrBase, attrHead);
      expect(cAttr.executables).toContain('receipts/tokens/run.md');
      const exclAttr = reviewExclude({ root, baseSha: attrBase, ref: 'main', mergeBase: cAttr.mergeBase!, head: attrHead, perPath: cAttr.perPath, added: cAttr.added, removed: cAttr.removed, executables: cAttr.executables, classRoot: cAttr.root ?? [], gateTagged: new Set(), context: 'test' });
      expect(exclAttr.state).toBe('active');
      if (exclAttr.state === 'active') expect(exclAttr.kept).toContainEqual({ path: 'receipts/tokens/run.md', reason: 'gate-path' });

      // A mode-100644 shebang script under an excluded token-doc path stays kept as gate-path and requests targeted secret review.
      sh(`git checkout -q ${base} -b shebang-exclude-test`);
      fs.writeFileSync(path.join(root, 'receipts/tokens/report.md'), '#!/bin/sh\necho old\n');
      sh('git add -A && git commit -qm add-shebang-token-doc');
      const shebangBase = sh('git rev-parse HEAD');
      fs.writeFileSync(path.join(root, 'receipts/tokens/report.md'), '#!/bin/sh\necho new\n');
      sh('git add -A && git commit -qm edit-shebang-token-doc');
      const shebangHead = sh('git rev-parse HEAD');
      const cShebang = collectCommit(root, shebangBase, shebangHead);
      expect(cShebang.executables).toContain('receipts/tokens/report.md');
      for (const withExe of [true, false]) {
        const exclShebang = reviewExclude({
          root,
          baseSha: shebangBase,
          ref: 'main',
          mergeBase: cShebang.mergeBase!,
          head: shebangHead,
          perPath: cShebang.perPath,
          added: cShebang.added,
          removed: cShebang.removed,
          ...(withExe ? { executables: cShebang.executables } : {}),
          classRoot: cShebang.root ?? [],
          gateTagged: new Set(),
          context: 'test',
        });
        expect(exclShebang.state).toBe('active');
        if (exclShebang.state === 'active') {
          expect(exclShebang.excluded.has('receipts/tokens/report.md')).toBe(false);
          expect(exclShebang.kept).toContainEqual({ path: 'receipts/tokens/report.md', reason: 'gate-path' });
          expect(targetedClasses({ ...cShebang, excluded: exclShebang.excluded, scope: {}, gateTagged: 0 }).classes).toContain('secret');
        }
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  test.each([
    ['brand/tokens/list.txt', ['#ff6a00']],
    ['auth/tokens/bearer.txt', ['placeholder']],
    ['tokens/oauth.json', ['{ "accent": "#ff6a00" }']],
    ['tokens/config.yaml', ['accent: ff6a00']],
    ['tokens/.env', ['LOG_LEVEL=info']],
    ['tokens/server.pem', ['not shown']],
    ['tokens/api.key', ['not shown']],
    ['tokens/verify.ts', ['export const ok = true;']],
    ['tokens/refresh.py', ['ok = True']],
    ['auth/tokens/raw', ['plain']],
    ['tokens/store.db', []],
    ['secrets/swatches.html', ['<td>#ff6a00</td>']],
    ['credentials/README.md', ['# Docs']],
    ['keychain/palette.svg', ['<rect fill="#ff6a00"/>']],
  ] as const)('%s stays secret and gate by name alone', (p, added) => {
    expect(secretPath(p, added)).toBe(true);
    expect(risk(p, [...added]).get('secret')).toBe('secret path: ' + p);
    const d = depthOfCommitInput({ paths: ['src/app.ts', p], added: { 'src/app.ts': ['export const x = 1;'], [p]: [...added] }, removed: {}, gateTagged: 0, scope: {} });
    expect(d.class).toBe('gate');
    expect(d.depth).toBe('full');
  });
});

describe('GST-1350: founderstar#546 shape, a copy-only edit to a Godot token file', () => {
  const dirs: string[] = [];
  afterEach(() => { while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true }); });

  // Value: protects=the planner gives a copy-only token.gd change the light depth it earns (no 11-reader full panel);
  //   fails_when=collectCommit + targetedClasses + depthOfCommitInput read the token name as a secret or gate path; seam=gstack-diff-scope + collectCommit + targetedClasses + depthOfCommitInput
  test('the planner: no secret class, no gate class, light depth', () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'token-path-')));
    dirs.push(root);
    const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_GLOBAL: path.join(root, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
    fs.writeFileSync(path.join(root, 'gitconfig'), '[commit]\n\tgpgsign = false\n[init]\n\tdefaultBranch = main\n');
    const sh = (c: string) => { const r = spawnSync('bash', ['-c', c], { cwd: root, env, encoding: 'utf8', timeout: 60_000 }); if (r.status !== 0) throw new Error(`${c}: ${r.stderr}`); return r.stdout.trim(); };
    const file = path.join(root, 'scripts/ui/token.gd');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, GODOT_TOKENS.join('\n') + '\n');
    sh('git init -q && git add -A && git commit -qm base');
    const base = sh('git rev-parse HEAD');
    fs.writeFileSync(file, GODOT_TOKENS.join('\n').replace('"Play"', '"Start game"') + '\n');
    sh('git commit -qam copy');
    const c = collectCommit(root, base, sh('git rev-parse HEAD'));
    expect(targetedClasses({ ...c, scope: {}, gateTagged: 0 }).classes).toEqual([]);
    const d = depthOfCommitInput({ ...c, scope: {}, gateTagged: 0 });
    expect({ class: d.class, depth: d.depth, risk: d.risk }).toEqual({ class: 'code', depth: 'light', risk: [] });
  }, 60_000);
});

/**
 * The GST-1350 no-loss check (crew rule 2026-10-30; replay 'GST-1350' in test/fixtures/review-pins/replays/GST-1350.json).
 * On the GST-967 history grid (288 histories per case), each case runs on its real path and on a stand-in (a path main and the
 * branch both classify the way main classified the real one). Main's planReview at b244e6d (v1.95.5.0) on the real paths, with
 * targetedClasses as the planner computes them, hashes to MAIN_1350_PLANS, and so does the branch's on the stand-ins. On the
 * real paths the branch lowers exactly the two benign token-named style and engine cases (gate/full to code/light, the fix) and only raises
 * or keeps every other case, keeping every reader main dispatched there at the same effort or higher, with GST-972's one
 * exception: light's batched reader, which carries the Red Team prompt at full effort, becomes full depth's batched reader at
 * the specialist effort on the three key files that rise to full, while the Red Team keeps full effort as its own dispatch.
 */
const MAIN_1350_PLANS = 'bafc2b5329237dbb994ab85d5ee0a696e7bd479615f81206c9b4ce7507af108e';
// GST-3187: on the stand-ins, a full pass whose only fix flag is touchedGate now plans its review where main planned done; those
// cases are checked to be a review step and read back as main's plan (the same input with touchedGate unset).
/**
 * GST-3562 A (the Captain's rule-15 ruling of 2026-11-23, approval a-6ec01c09edf8: "Only B removes a reader that can block a
 * merge. A replaces narrow re-checks with full rounds…"): both grids, the real paths (0) and the stand-ins (1), go through
 * asMainBeforeGst3562 (test/helpers/gst3562-replay.ts) first, which checks each changed step is an allowed kind and plans it with
 * main's table at 0408128, so this check still compares only the GST-1350 class and depth moves. Per grid: (a) 44 fix-checks
 * become a full pass on the range, (d) 22 unread below-floor fixes get their review, (e) 132 cap stops become a full
 * pass on the range, (b) 624 stops keep their step and readers and change only the reason they print, (h) 1056 fix-check histories are retired inputs (GST-3562 part 4).
 */
const GST3562_1350_CASES = { '0:a': 44, '0:b': 320, '0:d': 22, '0:e': 132, '0:h': 1056, '1:a': 44, '1:b': 304, '1:d': 22, '1:e': 132, '1:h': 1056 };
const planTable = (i: PlanInput) => planReviewAt(i, (h, d) => nextStep(h, d));
describe('GST-1350 no-loss check', () => {
  // Value: protects=the no-loss rule for review-depth changes: narrowing the token name drops readers only on benign token files;
  //   fails_when=a stand-in stops matching main's plans, a token file with a secret or a secrets, credentials or key file loses a
  //   reader or a class, or another case moves down; why_new=GST-1350; seam=targetedClasses + planReview; no_claim=what the readers find
  test('only benign token files move down; every other case keeps or raises main\'s plan', () => {
    const sha = (x: unknown) => createHash('sha256').update(JSON.stringify(x)).digest('hex');
    const none = scanNumbers({});
    const gd = ['class_name UIToken', 'const LABEL_PLAY := "Start game"'];
    const cases: Record<string, [string, string, string[]]> = {
      'token-gd': ['scripts/ui/token.gd', 'scripts/ui/credentials.gd', gd],
      'tokens-css': ['ui/tokens.css', 'ui/secrets.css', [':root { --space-md: 12px; }']],
      'token-ts': ['theme/token.ts', 'theme/credentials.ts', ['export const token = { spaceMd: 12 };']],
      'token-secret': ['scripts/ui/token.gd', 'scripts/ui/credentials.gd', [...gd, `const API_TOKEN := "${fakePat()}"`]],
      pem: ['certs/server.pem', 'certs/server.crt', ['not shown']],
      dotenv: ['.env', '.envrc', ['LOG_LEVEL=debug']],
      'id-rsa': ['.ssh/id_rsa', '.ssh/id_rsa.pub', ['not shown']],
      'secrets-dir': ['secrets/prod.yaml', 'secrets/prod.yaml', ['region: us-east-1']],
      'credentials-json': ['credentials.json', 'credentials.json', ['{ "type": "service_account" }']],
      'token-json': ['token.json', 'token.json', [googleToken()]],
      'tokens-db': ['cache/tokens.db', 'cache/tokens.db', []],
    };
    const gst3562: Record<string, number> = {};
    const gst4140: Record<string, number> = {};
    const harn92: Record<string, number> = {};
    type Row = { name: string; fullPasses: number; last: string; bits: number; adversarialRan: boolean; targeted: string[]; class: string; depth: string; step: string; dispatches: { role: string; name: string; effort: string; checklists: string[] }[] };
    const grid = (pick: 0 | 1) => {
      const rows: Row[] = [];
      for (const [name, c] of Object.entries(cases)) {
        const paths = [c[pick]];
        const added = { [c[pick]]: c[2] };
        const t = targetedClasses({ paths, added, removed: {}, scope: {}, gateTagged: 0, consumed: [] }).classes;
        for (const fullPasses of [0, 1, 2]) for (const last of ['none', 'full', 'fix-check'] as const) for (let bits = 0; bits < 16; bits++) for (const adversarialRan of [false, true]) {
          const history = { fullPasses, last, fixedBlocking: !!(bits & 1), fixedBelow: !!(bits & 2), blockingOpen: !!(bits & 4), touchedGate: !!(bits & 8) };
          const input = asMainWhenAFixRaised({ paths, added, removed: {}, scope: {}, gateTagged: 0, diffLines: 40, consumed: [], numbers: none, history, adversarialRan, targeted: { classes: t } });
          const harn = asMainBeforeHarn92(input, planTable(input));
          if (harn.added) harn92[`${pick}:${name}`] = (harn92[`${pick}:${name}`] ?? 0) + 1;
          const replay = asMainBeforeGst3562(input, harn.plan);
          if (replay.kind) gst3562[`${pick}:${replay.kind}`] = (gst3562[`${pick}:${replay.kind}`] ?? 0) + 1;
          const back = asMainBeforeGst4140(input, replay.plan);
          if (back.kind) gst4140[`${pick}:${back.kind}`] = (gst4140[`${pick}:${back.kind}`] ?? 0) + 1;
          let p = asMainBeforeLightSplit(input, back.plan).plan;
          if (pick && last === 'full' && bits === 8) {
            expect(['full', 'stop', 'voices']).toContain(p.next.step);
            const mainInput = { ...input, history: { ...history, touchedGate: false } };
            p = asMainBeforeHarn92(mainInput, planTable(mainInput)).plan;
            expect(p.next).toEqual({ step: 'done', reason: 'the step applied no edits' });
          }
          rows.push({ name, fullPasses, last, bits, adversarialRan, targeted: t, class: p.class, depth: p.depth, step: p.next.step, dispatches: p.dispatches.map(d => ({ role: d.role, name: d.name, effort: d.effort, checklists: d.checklists ?? [] })) });
        }
      }
      return rows;
    };
    const main = grid(1);
    expect(sha(main)).toBe(MAIN_1350_PLANS);
    const rank: Record<string, number> = { docs: 0, tests: 1, code: 2, gate: 3, light: 0, standard: 1, full: 2 };
    const effort: Record<string, number> = { medium: 1, full: 2, host: 2 };
    const lowered = new Set(['token-gd', 'tokens-css']);
    const moves: Record<string, number> = {};
    let split = 0;
    grid(0).forEach((b, i) => {
      const m = main[i]!;
      const move = `${m.name}: ${m.class}/${m.depth} -> ${b.class}/${b.depth}`;
      moves[move] = (moves[move] ?? 0) + 1;
      if (lowered.has(m.name)) return;
      expect([move, rank[b.class]! >= rank[m.class]!, rank[b.depth]! >= rank[m.depth]!, m.targeted.every(c => b.targeted.includes(c))]).toEqual([move, true, true, true]);
      const readers = (r: Row) => new Map(r.dispatches.flatMap(d => d.role === 'specialist' ? d.checklists.map(c => [c === 'red-team' ? 'red-team' : `checklist:${c}`, d.effort] as const) : [[d.role, d.effort] as const]));
      const mr = readers(m), br = readers(b);
      for (const [reader, e] of mr) {
        expect([move, reader, br.has(reader)]).toEqual([move, reader, true]);
        if (effort[br.get(reader)!]! >= effort[e]!) continue;
        expect([reader.startsWith('checklist:'), m.depth, e, br.get(reader), mr.get('red-team'), br.get('red-team')]).toEqual([true, 'light', 'full', ROLE_EFFORT.specialist, 'full', 'full']);
        split++;
      }
    });
    expect([main.length, split, moves]).toEqual([3168, 252, {
      'token-gd: gate/full -> code/light': 288, 'tokens-css: gate/full -> code/light': 288, 'token-ts: gate/full -> gate/full': 288, 'token-secret: gate/full -> gate/full': 288,
      'pem: code/light -> gate/full': 288, 'dotenv: code/light -> gate/full': 288, 'id-rsa: code/light -> gate/full': 288, 'secrets-dir: gate/full -> gate/full': 288, 'credentials-json: gate/full -> gate/full': 288,
      'token-json: gate/full -> gate/full': 288, 'tokens-db: gate/full -> gate/full': 288,
    }]);
    expect(gst3562).toEqual(GST3562_1350_CASES);
    expect(gst4140).toEqual({ '0:outside': 398, '1:outside': 388 });
    expect(harn92).toEqual({ '0:credentials-json': 6, '0:dotenv': 6, '0:id-rsa': 6, '0:pem': 6, '0:secrets-dir': 6, '0:token-json': 6, '0:token-secret': 6, '0:token-ts': 6, '0:tokens-db': 6, '1:credentials-json': 6, '1:secrets-dir': 6, '1:token-gd': 6, '1:token-json': 6, '1:token-secret': 6, '1:token-ts': 6, '1:tokens-css': 6, '1:tokens-db': 6 });
  });
});
