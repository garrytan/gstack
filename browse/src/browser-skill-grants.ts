/**
 * Which of a project's browser-skills the user allowed to run on this machine.
 *
 * A project's browser-skills arrive with the project, so nothing inside the
 * project counts as the user's yes. The yes is a line in
 * <state root>/security/browser-skill-grants.jsonl, bound to the exact contents
 * of the skill folder: change one byte and it has to be allowed again. The last
 * line for a content hash wins, whichever project it came from, so a second
 * worktree of the same repository doesn't ask twice.
 *
 * An allowed skill runs from a private copy made of the same bytes that were
 * hashed, outside the project.
 */

import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { appendSecureFile, mkdirSecure } from './file-permissions';

const MAX_FILES = 1000;
const MAX_BYTES = 20 * 1024 * 1024;

export interface SkillFile {
  /** Path inside the skill folder, with '/' separators. */
  path: string;
  bytes: Buffer;
  executable: boolean;
}

export interface SkillFolder {
  sha256: string;
  files: SkillFile[];
}

/** scrubbed: the minimal environment. full-env: everything the daemon has. */
export type SkillGrant = 'scrubbed' | 'full-env';

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

/** Read a skill folder once, whole. Throws when it holds something a hash can't pin down. */
export function readSkillFolder(name: string, dir: string): SkillFolder {
  if (!fs.lstatSync(dir).isDirectory()) throw new Error(`${dir} is not a plain folder`);
  const files: SkillFile[] = [];
  let total = 0;
  const walk = (sub: string) => {
    for (const entry of fs.readdirSync(path.join(dir, sub), { withFileTypes: true })) {
      if (entry.name === '.DS_Store') continue;
      const rel = sub ? `${sub}/${entry.name}` : entry.name;
      if (entry.isDirectory()) { walk(rel); continue; }
      if (!entry.isFile()) throw new Error(`${rel} is a link or a special file`);
      const full = path.join(dir, rel);
      const stat = fs.statSync(full);
      total += stat.size;
      if (files.length >= MAX_FILES || total > MAX_BYTES) {
        throw new Error(`it holds more than ${MAX_FILES} files or ${MAX_BYTES / 1024 / 1024} MB`);
      }
      files.push({ path: rel, bytes: fs.readFileSync(full), executable: (stat.mode & 0o100) !== 0 });
    }
  };
  walk('');
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { sha256: sha256(JSON.stringify([1, name, files.map(f => [f.path, sha256(f.bytes), f.executable])])), files };
}

const grantsFile = (stateRoot: string) => path.join(stateRoot, 'security', 'browser-skill-grants.jsonl');

export function skillGrant(stateRoot: string, hash: string): SkillGrant | null {
  let text: string;
  try { text = fs.readFileSync(grantsFile(stateRoot), 'utf-8'); } catch { return null; }
  for (const line of text.split('\n').reverse()) {
    if (!line.includes(hash)) continue;
    try {
      const row = JSON.parse(line);
      if (row?.sha256 === hash) return row.full_env === true ? 'full-env' : 'scrubbed';
    } catch {
      continue;
    }
  }
  return null;
}

export function recordSkillGrant(stateRoot: string, row: { name: string; sha256: string; fullEnv: boolean; from: string }): void {
  mkdirSecure(path.join(stateRoot, 'security'));
  appendSecureFile(grantsFile(stateRoot), JSON.stringify({
    ts: new Date().toISOString(), name: row.name, sha256: row.sha256, full_env: row.fullEnv, from: row.from,
  }) + '\n');
}

/** Run `use` on a private copy of the skill folder, then delete the copy. */
export async function withSkillCopy<T>(stateRoot: string, name: string, files: SkillFile[], use: (dir: string) => Promise<T>): Promise<T> {
  const tmpRoot = path.join(stateRoot, '.tmp');
  mkdirSecure(tmpRoot);
  const wrapper = fs.mkdtempSync(path.join(tmpRoot, 'skill-run-'));
  try {
    const dir = path.join(wrapper, name);
    fs.mkdirSync(dir);
    for (const file of files) {
      const dest = path.join(dir, file.path);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, file.bytes, { mode: file.executable ? 0o700 : 0o600 });
    }
    return await use(dir);
  } finally {
    fs.rmSync(wrapper, { recursive: true, force: true });
  }
}
