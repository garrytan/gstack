/** Shared fixtures for the review-pass tests: the manifest builder, a feature-branch repository, a fake Capy host whose shell is real, and the pass program runner. */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { buildManifest, markReader, type Manifest } from '../../lib/review-pass';
import type { Dispatch } from '../../lib/review-depth';

export const ROOT = path.resolve(import.meta.dir, '..', '..');
export const BIN = path.join(ROOT, 'bin');
export const SHA = 'a'.repeat(40);
export const spec = (name: string, exclude: string[] = []): Dispatch => ({ role: 'specialist', name, effort: 'full', exclude });

export function tmp(prefix: string) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }
export function manifest(dispatches: Dispatch[], o: Partial<Parameters<typeof buildManifest>[0]> = {}): Manifest {
  const out = tmp('rp-out-');
  const root = tmp('rp-root-');
  fs.writeFileSync(path.join(root, 'package.json'), '{}');
  return buildManifest({ pass: 'p1', out, ledger: path.join(out, 'ledger.jsonl'), base: 'main', diffBase: SHA, root, checklistRoot: ROOT, dispatches, next: 'full', planLines: [], ...o });
}
export const collectAll = (m: Manifest, stage: string) => { for (const r of m.readers.filter(x => x.stage === stage)) { markReader(m, r.reader, 'intent'); markReader(m, r.reader, 'created', { path: '9' }); markReader(m, r.reader, 'collected'); } };

export function writeManifestFile(m: Manifest): string {
  const f = path.join(m.out, 'pass-manifest.json');
  fs.writeFileSync(f, JSON.stringify(m));
  return f;
}

/** A repository on a feature branch with enough runtime lines for a full plan. */
/** A checkout whose history shares no commit with repo()'s, standing in for a project's default checkout of another repository. */
export function unrelated(env: NodeJS.ProcessEnv): string {
  const dir = fs.realpathSync(tmp('rp-other-'));
  const r = spawnSync('bash', ['-c', 'git init -q -b main && echo other > o.txt && git add -A && git commit -qm other'], { cwd: dir, env, encoding: 'utf8', timeout: 60_000 });
  if (r.status !== 0) throw new Error(r.stderr);
  return dir;
}

export function repo(): { dir: string; env: NodeJS.ProcessEnv } {
  const dir = tmp('rp-repo-');
  const env = { ...process.env, PATH: BIN + path.delimiter + process.env.PATH, GSTACK_STATE_ROOT: path.join(dir, '.state'), GSTACK_SWEEP_ROOTS: dir, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  const sh = (c: string) => { const r = spawnSync('bash', ['-c', c], { cwd: dir, env, encoding: 'utf8', timeout: 60_000 }); if (r.status !== 0) throw new Error(r.stderr); };
  sh("git init -q -b main && echo '{}' > package.json && mkdir -p src && echo 'export const a = 1;' > src/a.ts && echo .state > .gitignore && git add -A && git commit -qm base && git checkout -qb feat");
  sh('for i in $(seq 1 80); do echo "export const v$i = $i;" >> src/a.ts; done && git commit -qam feat');
  return { dir, env };
}
