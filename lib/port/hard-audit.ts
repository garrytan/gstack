import * as fs from 'node:fs';
import * as path from 'node:path';
import { assertOwnedPath } from '../safe-report-root';
import { redactCompleteOutput } from './exec';
import { PortError } from './types';

export interface WorktreeIdentity {
  realpath: string;
  dev: number;
  ino: number;
}

export function captureWorktreeIdentity(worktreeDir: string): WorktreeIdentity {
  const realpath = fs.realpathSync(worktreeDir);
  const st = fs.lstatSync(realpath);
  if (!st.isDirectory()) {
    throw new PortError('PORT_UNSAFE_PATH', `worktree root is not a directory: ${redactCompleteOutput(worktreeDir, false)}`);
  }
  return { realpath, dev: st.dev, ino: st.ino };
}

export function restoreMutantTargetSafe(opts: {
  worktreeDir: string;
  expectedWorktree?: WorktreeIdentity;
  relFile: string;
  origBytes: Buffer;
  minMtimeMs: number;
  mutantId: string;
  safeFile: string;
}): void {
  const { worktreeDir, expectedWorktree, relFile, origBytes, minMtimeMs, mutantId, safeFile } = opts;
  let safeTarget: string;
  try {
    const wtStat = fs.lstatSync(worktreeDir);
    if (wtStat.isSymbolicLink() || !wtStat.isDirectory()) {
      throw new Error('worktree root is not a real directory');
    }
    const realWt = fs.realpathSync(worktreeDir);
    if (expectedWorktree) {
      if (realWt !== expectedWorktree.realpath || wtStat.dev !== expectedWorktree.dev || wtStat.ino !== expectedWorktree.ino) {
        throw new Error('worktree root identity changed since creation');
      }
    }
    safeTarget = assertOwnedPath(realWt, relFile);
    const relParent = path.relative(realWt, path.dirname(safeTarget));
    if (relParent && relParent !== '.') {
      let cur = realWt;
      for (const seg of relParent.split(path.sep)) {
        cur = path.join(cur, seg);
        if (!fs.existsSync(cur)) break;
        const st = fs.lstatSync(cur);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw new Error('ancestor directory is a symlink or non-directory');
        }
      }
    }
    const parentDir = path.dirname(safeTarget);
    if (fs.existsSync(parentDir)) {
      const realParent = fs.realpathSync(parentDir);
      if (realParent !== realWt && !realParent.startsWith(realWt + path.sep)) {
        throw new Error('ancestor directory escapes worktree');
      }
    }
  } catch (err) {
    throw new PortError(
      'PORT_UNSAFE_PATH',
      `refused to restore mutant "${mutantId}" target "${safeFile}": ${redactCompleteOutput((err as Error).message, false)}`,
    );
  }

  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    (fs.constants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(safeTarget, flags, 0o644);
  } catch (err) {
    throw new PortError(
      'PORT_UNSAFE_PATH',
      `refused to open mutant "${mutantId}" restore target "${safeFile}": ${redactCompleteOutput((err as Error).message, false)}`,
    );
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1) {
      throw new PortError(
        'PORT_UNSAFE_PATH',
        `refused to restore mutant "${mutantId}" target "${safeFile}": non-regular file or hardlink (nlink=${st.nlink})`,
      );
    }
    fs.ftruncateSync(fd, 0);
    let offset = 0;
    while (offset < origBytes.length) {
      offset += fs.writeSync(fd, origBytes, offset, origBytes.length - offset, offset);
    }
    const sec = Math.ceil(Math.max(Date.now(), minMtimeMs) / 1000) + 2;
    fs.futimesSync(fd, sec, sec);
  } finally {
    fs.closeSync(fd);
  }
}
