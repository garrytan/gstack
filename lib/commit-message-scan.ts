/**
 * Secret scan of the commit messages a push publishes. A diff scan never reads them, and a pushed message is as public as
 * the code. A credential refuses the push; other private data warns. Findings name the rule, commit and line, never the value.
 */
import { scan, type Finding } from './redact-engine';
import { publishedCommits } from './sealed-guard';
import { spawnSync } from './spawn-sync';

export interface MessageFinding { id: string; commit: string; line: number }
export type MessageScan = { secrets: MessageFinding[]; other: MessageFinding[] } | { error: string };

/** A rule hit that must never become public: any HIGH rule, and the MEDIUM credential rules (Google keys, JWTs, named secrets). */
export const isCredential = (f: Finding): boolean => f.tier === 'HIGH' || f.category === 'secret';

/** `Co-authored-by: Name <address>` and its kin publish an address on purpose. */
const PERSON_TRAILER = /^[A-Za-z][A-Za-z-]*-by: /;
/** Trailers tools write whose name ends in "session" or whose path does, so env.kv reads the rest as that name's secret. */
const TOOL_TRAILER = /^(?:Claude-Session: https:\/\/claude\.ai\/code\/session_\w+|Review-Finding: [\w./@-]+:\d+:[a-z-]+(?: reader=[\w-]+)?)\s*$/;

/** Scans the messages of the commits `localSha` adds to the remote; an unreadable or oversized message is an error, never a pass. */
export function scanPushedMessages(cwd: string, push: { localSha: string; remoteSha?: string | null; remoteName?: string | null }): MessageScan {
  const published = publishedCommits(cwd, push);
  if ('error' in published) return published;
  const { commits } = published;
  const found = { secrets: [] as MessageFinding[], other: [] as MessageFinding[] };
  if (!commits.length) return found;
  const r = spawnSync('git', ['--no-replace-objects', 'log', '--no-walk=unsorted', '--stdin', '-z', '--no-show-signature', '--no-color', '--encoding=UTF-8', '--format=%H%n%B'], { cwd, input: commits.join('\n') + '\n', encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  const messages = (r.stdout ?? '').split('\0').filter(Boolean);
  if (r.status !== 0 || messages.length !== commits.length) return { error: `git log read ${messages.length} of ${commits.length} commit messages (status ${r.status ?? 'killed'})` };
  for (const message of messages) {
    const at = message.indexOf('\n');
    const commit = message.slice(0, at);
    const text = message.slice(at + 1);
    const result = scan(text);
    if (result.oversize) return { error: `the message of commit ${commit.slice(0, 12)} is too large to scan` };
    const lines = text.split('\n');
    for (const f of result.findings) {
      const line = lines[f.line - 1] ?? '';
      if (f.tier === 'LOW' || (f.id === 'pii.email' && PERSON_TRAILER.test(line)) || (f.id === 'env.kv' && TOOL_TRAILER.test(line))) continue;
      (isCredential(f) ? found.secrets : found.other).push({ id: f.id, commit, line: f.line });
    }
  }
  return found;
}

/** `<commit> line <n> (<rule>)` for the first five findings. */
export function describeMessages(list: MessageFinding[]): string {
  const shown = list.slice(0, 5).map(f => `${f.commit.slice(0, 12)} line ${f.line} (${f.id})`).join(', ');
  return list.length > 5 ? `${shown} and ${list.length - 5} more` : shown;
}

/** How to reword the commits `scanPushedMessages` refused: it lists the newest commit first. */
export function rewordHelp(secrets: MessageFinding[], localSha: string): string {
  const oldest = secrets.at(-1)!.commit;
  return oldest === localSha
    ? 'reword it with git commit --amend'
    : `reword it with git rebase -i --rebase-merges ${oldest.slice(0, 12)}^, marking each named commit "reword"`;
}
