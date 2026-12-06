import * as fs from 'node:fs';
import * as path from 'node:path';
import { assertOwnedPath } from '../safe-report-root';
import { redactCompleteOutput } from './exec';
import { PortError } from './types';

export function restoreMutantTargetSafe(opts: {
  worktreeDir: string;
  relFile: string;
  origBytes: Buffer;
  minMtimeMs: number;
  mutantId: string;
  safeFile: string;
}): void {
  const { worktreeDir, relFile, origBytes, minMtimeMs, mutantId, safeFile } = opts;
  let safeTarget: string;
  try {
    const realWt = fs.realpathSync(worktreeDir);
    safeTarget = assertOwnedPath(realWt, relFile);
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
