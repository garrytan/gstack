/**
 * Strict offline fake `glab` binary + `gh`/`glab` call spies for GitLab host-routing tests.
 *
 * Delegates flag parsing and response generation to test/helpers/glab-dispatch.cjs,
 * pinned to real `gitlab-org/cli` (`glab`) flags and JSON output schemas.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveWindowsBash } from '../../lib/script-invocation';

const DISPATCH = path.join(import.meta.dir, 'glab-dispatch.cjs');

export interface GlabNoteFixture {
  readonly author?: { readonly username?: string; readonly name?: string };
  readonly body?: string;
  readonly system?: boolean;
}

export interface GlabIssueFixture {
  readonly iid?: number;
  readonly title?: string;
  readonly description?: string;
  readonly Notes?: readonly GlabNoteFixture[];
}

export interface GlabMrFixture {
  readonly iid?: number | string;
  readonly title?: string;
  readonly description?: string | null;
  readonly draft?: boolean | string;
  readonly work_in_progress?: boolean | string;
  readonly source_branch?: string;
  readonly state?: string | null;
  readonly source_project_id?: number | null;
  readonly target_project_id?: number;
  readonly Discussions?: readonly { readonly notes: readonly GlabNoteFixture[] }[];
}

export interface GlabRepoFixture {
  readonly id?: number;
  readonly path_with_namespace?: string;
  readonly web_url?: string;
  readonly default_branch?: string;
  readonly visibility?: string;
  readonly forked_from_project?: {
    readonly id?: number;
    readonly path_with_namespace?: string;
    readonly web_url?: string;
  } | null;
}

export interface GlabShimConfig {
  readonly repo?: GlabRepoFixture | null;
  readonly reposByTarget?: Readonly<Record<string, GlabRepoFixture | null>>;
  readonly issues?: Readonly<Record<string, GlabIssueFixture>>;
  readonly issuesByRepo?: Readonly<Record<string, Readonly<Record<string, GlabIssueFixture>>>>;
  readonly mrs?: readonly GlabMrFixture[];
  readonly mrsByRepo?: Readonly<Record<string, readonly GlabMrFixture[]>>;
  readonly mrView?: GlabMrFixture | null;
  readonly rawOutput?: Readonly<Partial<Record<'issue view' | 'mr list' | 'mr view' | 'repo view', string>>>;
  readonly fail?: Readonly<Partial<Record<'issue view' | 'mr list' | 'mr view' | 'repo view', string>>>;
  readonly blockGh?: boolean;
}

export interface GlabShimHandle {
  dir: string;
  pathEnv: string;
  glabCalls(): string[][];
  ghCalls(): string[][];
}

function writeCmdWrapper(dir: string, name: string, targetScript: string, env: NodeJS.ProcessEnv = process.env): void {
  if (process.platform !== 'win32') return;
  const bash = resolveWindowsBash({ env });
  const cmd = bash.ok
    ? `@echo off\r\n"${bash.bash.replace(/\//g, '\\')}" "${targetScript.replace(/\\/g, '/')}" %*\r\n`
    : '@echo off\r\nexit /b 127\r\n';
  fs.writeFileSync(path.join(dir, `${name}.cmd`), cmd);
}

function readCalls(logPath: string): string[][] {
  if (!fs.existsSync(logPath)) return [];
  return fs.readFileSync(logPath, 'utf8')
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean)
    .map(l => JSON.parse(l) as string[]);
}

export function createGlabShim(dir: string, config: GlabShimConfig = {}, basePath = process.env.PATH ?? ''): GlabShimHandle {
  fs.mkdirSync(dir, { recursive: true });
  const cfgPath = path.join(dir, 'glab-config.json');
  const glabLog = path.join(dir, 'glab.calls.jsonl');
  const ghLog = path.join(dir, 'gh.calls.jsonl');

  fs.writeFileSync(cfgPath, JSON.stringify(config));
  fs.rmSync(glabLog, { force: true });
  fs.rmSync(ghLog, { force: true });

  const glabBin = path.join(dir, 'glab');
  fs.writeFileSync(glabBin, `#!/bin/sh\nexec node "${DISPATCH}" "${cfgPath}" "${glabLog}" "$@"\n`, { mode: 0o755 });
  writeCmdWrapper(dir, 'glab', glabBin);

  if (config.blockGh !== false) {
    const ghBin = path.join(dir, 'gh');
    fs.writeFileSync(ghBin, `#!/bin/sh\nexec node "${DISPATCH}" --spy "${ghLog}" gh "$@"\n`, { mode: 0o755 });
    writeCmdWrapper(dir, 'gh', ghBin);
  }

  return {
    dir,
    pathEnv: `${dir}${path.delimiter}${basePath}`,
    glabCalls: () => readCalls(glabLog),
    ghCalls: () => readCalls(ghLog),
  };
}

export function installGlabSpy(dir: string): { calls(): string[][] } {
  fs.mkdirSync(dir, { recursive: true });
  const logPath = path.join(dir, 'glab.calls.jsonl');
  fs.rmSync(logPath, { force: true });
  const glabBin = path.join(dir, 'glab');
  fs.writeFileSync(glabBin, `#!/bin/sh\nexec node "${DISPATCH}" --spy "${logPath}" glab "$@"\n`, { mode: 0o755 });
  writeCmdWrapper(dir, 'glab', glabBin);
  return { calls: () => readCalls(logPath) };
}

export function installGhSpy(dir: string): { calls(): string[][] } {
  fs.mkdirSync(dir, { recursive: true });
  const logPath = path.join(dir, 'gh.calls.jsonl');
  fs.rmSync(logPath, { force: true });
  const ghBin = path.join(dir, 'gh');
  fs.writeFileSync(ghBin, `#!/bin/sh\nexec node "${DISPATCH}" --spy "${logPath}" gh "$@"\n`, { mode: 0o755 });
  writeCmdWrapper(dir, 'gh', ghBin);
  return { calls: () => readCalls(logPath) };
}

export function installSshAliasShim(dir: string, aliases: Readonly<Record<string, string>>): void {
  fs.mkdirSync(dir, { recursive: true });
  const mapPath = path.join(dir, 'ssh-aliases.json');
  fs.writeFileSync(mapPath, JSON.stringify(aliases));
  const sshBin = path.join(dir, 'ssh');
  fs.writeFileSync(sshBin, `#!/bin/sh\nexec node "${DISPATCH}" --ssh-alias "${mapPath}" "$@"\n`, { mode: 0o755 });
  writeCmdWrapper(dir, 'ssh', sshBin);
}
