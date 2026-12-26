/**
 * bin/gstack-instructions rewrites files that belong to the user. It may replace
 * only text gstack wrote; every other line has to come out byte for byte.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DESIGN_SECTION, GBRAIN_LINE } from '../lib/instruction-sections';

const ROOT = path.resolve(import.meta.dir, '..');
const TOOL = path.join(ROOT, 'bin/gstack-instructions');
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-instr-')));
afterAll(() => fs.rmSync(temp, { recursive: true, force: true }));

let count = 0;
function project(files: Record<string, string>): string {
  const dir = path.join(temp, `p${count++}`);
  fs.mkdirSync(dir);
  spawnSync('git', ['init', '-q'], { cwd: dir, timeout: 10_000 });
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
  return dir;
}
function run(dir: string, ...args: string[]) {
  const r = spawnSync(TOOL, args, { cwd: dir, encoding: 'utf8', timeout: 30_000 });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout;
}
const text = (dir: string, name = 'CLAUDE.md') => fs.readFileSync(path.join(dir, name), 'utf8');
const team = (mode: string) => spawnSync('bash', [path.join(ROOT, 'bin/gstack-team-init'), 'section', mode], { encoding: 'utf8', timeout: 10_000 }).stdout;

const TOP = '# My app\n\nMy rule:   keep  these   spaces.\n\n';
const REST = '\n## Mine\n\n- never deploy on Friday\n';

/** Sections as older versions wrote them, word for word. */
const OLD: Record<string, string> = {
  'routing': `## Skill routing

When the user's request matches an available skill, invoke it via the Skill tool. Route only to skills in the session's available-skills list; answer directly for quick questions or small scoped edits.

Key routing rules:
- Product ideas/brainstorming → invoke /office-hours
- Strategy/scope → invoke /plan-ceo-review
- Architecture → invoke /plan-eng-review
- Design system/plan review → invoke /design-consultation or /plan-design-review
- Full review pipeline → invoke /autoplan
- Bugs/errors → fix them directly: one read-only check of the cause, or a focused failing test first when the cause is unclear; then fix it and run that test
- QA/testing site behavior → invoke /qa or /qa-only
- Code review/diff check → invoke /review
- Visual polish → invoke /design-review
- Building UI → once it renders, invoke /design-review --build <preview url> (opt-in)
- Ship/deploy/PR → invoke /ship (merge + deploy: the user types /land-and-deploy)
- Save progress → invoke /context-save
- Resume context → invoke /context-restore
- Author a backlog-ready spec/issue → invoke /spec
`,
  'gbrain-search': `## GBrain Search Guidance (configured by /sync-gbrain)
<!-- gstack-gbrain-search-guidance:start -->

This worktree's pinned code source answered a source-scoped page read. This
does not verify semantic search or write availability. Prefer gbrain over Grep
when the question is semantic or when you don't know the exact identifier yet;
if a query fails, report that failure rather than assuming the index is healthy.

**This worktree is pinned to a worktree-scoped code source** via the
\`.gbrain-source\` file in the repo root (kubectl-style context).
\`gbrain code-def\`, \`code-refs\`, \`code-callers\`, \`code-callees\`, \`search\`, and
\`query\` from anywhere under this worktree route to that source by default —
no \`--source\` flag needed (gbrain >= 0.41.38.0; on older gbrain the call-graph
commands need \`--source "$(cat .gbrain-source)"\`). Conductor sibling worktrees
of the same repo each have their own pin and their own indexed pages, so
semantic results match the code on disk here.

Call-graph queries (\`code-callers\`/\`code-callees\`) also need the graph to be
built first. A \`count: 0\` has several causes, and only one is fixed by
\`/sync-gbrain --dream\` (or \`--full\`): the graph was never built. Check the others
first: the source may hold no code at all (\`gbrain code-def <any-symbol>
--source <id>\` answers \`status: out_of_scope\`), the symbol may be dotted (these
verbs take a bare name), or \`--all-sources\` was used. \`--dream\` also needs a
schema pack that extracts code symbols; on another pack it completes, the graph
stays empty and it reports a WARN. \`code-def\`/\`code-refs\` need the same
extraction.

Two indexed corpora available via the \`gbrain\` CLI:
- This worktree's code (auto-pinned via \`.gbrain-source\`).
- \`~/.gstack/\` curated memory: the \`gstack-artifacts-<user>\` source, named after
  the repo \`gstack-artifacts-init\` creates (lowercased and cut to 32 characters;
  \`gbrain sources list\` shows the exact id).

Prefer gbrain when:
- "Where is X handled?" / semantic intent, no exact string yet:
    \`gbrain search "<terms>"\` or \`gbrain query "<question>"\`
- "Where is symbol Y defined?" / symbol-based code questions:
    \`gbrain code-def <symbol>\` or \`gbrain code-refs <symbol>\`
- "What calls Y?" / "What does Y depend on?":
    \`gbrain code-callers <symbol>\` / \`gbrain code-callees <symbol>\`
- "What did we decide last time?" / past plans, retros, learnings:
    \`gbrain search "<terms>" --source gstack-artifacts-<user>\`

Grep is still right for known exact strings, regex, multiline patterns, and
file globs. Run \`/sync-gbrain\` after meaningful code changes. For ongoing
auto-sync across all worktrees, gbrain can add a background job once per
machine. Before you add it, tell the user this one line: "Adding a background
job called com.gbrain.autopilot that keeps gbrain's index of your repos fresh
on a schedule. You'll see it under System Settings → General → Login Items on
a Mac, or as gbrain-autopilot.service in \`systemctl --user\` on Linux. Remove it
with: gbrain autopilot --uninstall". Then run \`gbrain autopilot --install\`.

Safety: don't run \`/sync-gbrain\` while \`gbrain autopilot\` is active — the
orchestrator refuses destructive source ops when it detects a running autopilot
to avoid racing it. Prefer registering user repos with \`gbrain sources
add --path <dir>\` (no \`--url\`): URL-managed sources can auto-reclone, and the
sync code walk for them requires an explicit \`--allow-reclone\` opt-in.

<!-- gstack-gbrain-search-guidance:end -->
`,
  'design': `## Design System
Always read DESIGN.md before making any visual or UI decisions.
All font choices, colors, spacing, and aesthetic direction are defined there.
Do not deviate without explicit user approval.
In QA mode, flag any code that doesn't match DESIGN.md.
`,
  'team-recommended': `## gstack (recommended)

This project uses [gstack](https://github.com/garrytan/gstack) for AI-assisted workflows.
Install it for the best experience:

\`\`\`bash
git clone --depth 1 https://github.com/garrytan/gstack.git ~/.claude/skills/gstack
cd ~/.claude/skills/gstack && ./setup --team
\`\`\`

Default install includes the core skills (such as /review and /gstack-ship); your AI coding tool lists installed skills automatically.
If the optional browser pack is installed (\`./setup --pack browser\`), use /browse for web browsing (Aside first, the bundled gstack browser as fallback). Use ~/.claude/skills/gstack/... for gstack file paths.
`,
  'team-required': `## gstack (REQUIRED — global install)

**Before doing ANY work, verify gstack is installed:**

\`\`\`bash
_GS=""
for _D in "\${GSTACK_ROOT:-}" "$HOME/.claude/skills/gstack" "$HOME/.codex/skills/gstack" "$HOME/.factory/skills/gstack" "$HOME/.kiro/skills/gstack" "$HOME/.config/opencode/skills/gstack" "$HOME/.slate/skills/gstack" "$HOME/.cursor/skills/gstack" "$HOME/.openclaw/skills/gstack" "$HOME/.hermes/skills/gstack" "$HOME/.gbrain/skills/gstack" "$HOME/.copilot/skills/gstack" "$HOME/.gemini/antigravity-cli/skills/gstack" "$HOME/.gemini/skills/gstack" "$HOME/.gstack/repos/gstack"; do
  [ -z "$_GS" ] && [ -n "$_D" ] && [ -d "$_D/bin" ] && _GS="$_D"
done
[ -n "$_GS" ] && echo "GSTACK_OK: $_GS" || echo "GSTACK_MISSING"
\`\`\`

If GSTACK_MISSING: STOP. Do not proceed. Tell the user:

> gstack is required for all AI-assisted work in this repo.
> Install it:
> \`\`\`bash
> git clone --depth 1 https://github.com/garrytan/gstack.git ~/.claude/skills/gstack
> cd ~/.claude/skills/gstack && ./setup --team
> \`\`\`
> Then restart your AI coding tool.

Do not skip skills, ignore gstack errors, or work around missing gstack.

Using gstack skills: Default install includes the core skills (such as
/review and /gstack-ship); your AI coding tool lists installed skills
automatically. If the optional browser pack is installed
(\`./setup --pack browser\`), use /browse for web browsing (Aside first, the
bundled gstack browser as fallback).
Use the resolved install path above for gstack file paths
(default: ~/.claude/skills/gstack).

The Skill gate in .claude/settings.json runs .claude/hooks/check-gstack.cjs with
Node.js and blocks when it cannot run. If a skill is blocked with "node: not
found", tell the user to install Node.js (https://nodejs.org); if it is blocked
with "Cannot find module ... check-gstack.cjs", the hook file is missing from
this checkout. Do not work around either block.
`,
};
const old = (name: string) => OLD[name]!;

describe('gstack-instructions refresh', () => {
  // Value: protects=an upgrade shortens gstack's own old sections and returns every line around them unchanged;
  //   fails_when=a written version is no longer recognised or a neighbouring line changes;
  //   why_new=the command is new; seam=real binary on real files; no_claim=versions other than the saved ones
  test('replaces each old section and keeps the lines around it byte for byte', () => {
    for (const [name, short] of [
      ['gbrain-search', GBRAIN_LINE + '\n'],
      ['routing', ''],
      ['design', DESIGN_SECTION + '\n'],
      ['team-required', team('required')],
      ['team-recommended', team('optional')],
    ] as const) {
      const dir = project({ 'CLAUDE.md': TOP + old(name) + REST });
      run(dir, 'refresh');
      expect(text(dir), name).toBe(TOP + short + (short ? REST : REST.trimStart()));
      const once = text(dir);
      expect(run(dir, 'refresh'), name).not.toMatch(/SHORTENED|REMOVED|KEPT/);
      expect(text(dir), name).toBe(once);
    }
  });

  test('removes the filled-in GBrain Configuration, and keeps one with a line of its own', () => {
    const config = `## GBrain Configuration (configured by /setup-gbrain)
- Mode: remote-http
- MCP URL: https://brain.example/mcp
- Server version: gbrain v0.42.1  (from Step 4c verify)
- Setup date: 2026-09-01
- MCP registered: Claude Code and Codex (user scope)
- Token: Claude Code keeps it in ~/.claude.json; Codex reads GBRAIN_MCP_TOKEN at launch (do not commit; never written to CLAUDE.md or AGENTS.md)
- Artifacts repo: none
- Artifacts sync: off
- Current repo policy: read-only
`;
    const dir = project({ 'CLAUDE.md': TOP + config + REST });
    run(dir, 'refresh');
    expect(text(dir)).toBe(TOP + REST.trimStart());

    const own = TOP + config.replace('- Artifacts sync', '- Ask Kim for access\n- Artifacts sync') + REST;
    const kept = project({ 'CLAUDE.md': own });
    expect(run(kept, 'refresh')).toContain('KEPT:');
    expect(text(kept)).toBe(own);
  });

  test('leaves an edited section as it is and says so', () => {
    const search = old('gbrain-search');
    for (const [name, section] of [
      ['a changed word', search.replace('pinned', 'chosen')],
      ['a line added inside', search.replace('<!-- gstack-gbrain-search-guidance:end -->', '- ask Kim first\n<!-- gstack-gbrain-search-guidance:end -->')],
      ['a line added at the end of the list', old('routing').trimEnd() + '\n- Billing → ask Kim\n'],
    ] as const) {
      const before = TOP + section + REST;
      const dir = project({ 'CLAUDE.md': before });
      expect(run(dir, 'refresh'), name).toContain('KEPT: CLAUDE.md:5');
      expect(text(dir), name).toBe(before);
    }
  });

  test('without the end marker it takes only the lines gstack wrote', () => {
    const noEnd = old('gbrain-search').replace('<!-- gstack-gbrain-search-guidance:end -->\n', '').trimEnd() + '\n';
    const dir = project({ 'CLAUDE.md': TOP + noEnd + '\nMy own paragraph right after it.\n' + REST });
    run(dir, 'refresh');
    expect(text(dir)).toBe(TOP + GBRAIN_LINE + '\n\nMy own paragraph right after it.\n' + REST);
  });

  test('keeps CRLF, a quoted section in a code block, and the file mode', () => {
    const crlf = (s: string) => s.replace(/\n/g, '\r\n');
    const quoted = '```md\n' + old('routing') + '```\n\n';
    const dir = project({ 'CLAUDE.md': crlf(TOP + quoted + old('gbrain-search') + REST) });
    fs.chmodSync(path.join(dir, 'CLAUDE.md'), 0o600);
    run(dir, 'refresh');
    expect(text(dir)).toBe(crlf(TOP + quoted + GBRAIN_LINE + '\n' + REST));
    expect(fs.statSync(path.join(dir, 'CLAUDE.md')).mode & 0o777).toBe(0o600);
  });

  test('a link stays a link, and a file outside the repository is never written', () => {
    const linked = project({ 'AGENTS.md': TOP + old('routing') + REST });
    fs.symlinkSync('AGENTS.md', path.join(linked, 'CLAUDE.md'));
    run(linked, 'refresh');
    expect(fs.lstatSync(path.join(linked, 'CLAUDE.md')).isSymbolicLink()).toBe(true);
    expect(text(linked, 'AGENTS.md')).toBe(TOP + REST.trimStart());

    const outside = path.join(temp, 'shared.md');
    fs.writeFileSync(outside, old('routing'));
    const dir = project({});
    fs.symlinkSync(outside, path.join(dir, 'CLAUDE.md'));
    expect(run(dir, 'refresh')).toContain('SKIPPED: CLAUDE.md is a link to a file outside this repository');
    expect(fs.readFileSync(outside, 'utf8')).toBe(old('routing'));
  });

  test('--check writes nothing', () => {
    const dir = project({ 'AGENTS.md': old('routing') });
    expect(run(dir, 'refresh', '--check')).toContain('CAN_SHORTEN: AGENTS.md:1');
    expect(text(dir, 'AGENTS.md')).toBe(old('routing'));
  });
});

describe('gstack-instructions gbrain', () => {
  test('adds the line once, and not where the file already explains gbrain search', () => {
    const dir = project({ 'CLAUDE.md': TOP, 'AGENTS.md': 'Use `gbrain search` first.\n' });
    run(dir, 'gbrain');
    run(dir, 'gbrain');
    expect(text(dir)).toBe(TOP + '\n' + GBRAIN_LINE + '\n');
    expect(text(dir, 'AGENTS.md')).toBe('Use `gbrain search` first.\n');
  });
});

describe('the upgrade', () => {
  test('its migration shortens the project it runs in, and skill start names the command elsewhere without editing', () => {
    const home = path.join(temp, 'home');
    fs.mkdirSync(path.join(home, '.claude/skills'), { recursive: true });
    fs.symlinkSync(ROOT, path.join(home, '.claude/skills/gstack'));
    const env = { PATH: process.env.PATH!, HOME: home, GSTACK_HOME: path.join(home, '.gstack'), GSTACK_LEASE_DIR: path.join(home, '.gstack/leases') };
    const dir = project({ 'CLAUDE.md': TOP + old('routing') + REST });
    const start = () => spawnSync(path.join(ROOT, 'bin/gstack-skill-start'), ['--skill', 'testskill'], { cwd: dir, env, encoding: 'utf8', timeout: 30_000 })
      .stdout.split('\n').filter(l => l.startsWith('OLD_SECTIONS:'));

    expect(start()).toEqual([expect.stringContaining('gstack-instructions refresh')]);
    expect(text(dir)).toBe(TOP + old('routing') + REST);

    const migration = fs.readdirSync(path.join(ROOT, 'gstack-upgrade/migrations')).find(f => fs.readFileSync(path.join(ROOT, 'gstack-upgrade/migrations', f), 'utf8').includes('gstack-instructions" refresh'))!;
    const r = spawnSync('bash', [path.join(ROOT, 'gstack-upgrade/migrations', migration)], { cwd: dir, env, encoding: 'utf8', timeout: 30_000 });
    expect(r.status, r.stderr).toBe(0);
    expect(text(dir)).toBe(TOP + REST.trimStart());
    expect(start()).toEqual([]);
  }, 60_000);
});
