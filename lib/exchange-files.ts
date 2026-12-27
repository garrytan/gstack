/**
 * exchange-files — two files trade names in one step, so no moment exists in which either name is missing and nothing is
 * overwritten: whatever the second file held at that moment is under the first name afterwards. Node has no call for it.
 */
import { dlopen, FFIType } from 'bun:ffi';

const { cstring, i32, u32 } = FFIType;
const AT_FDCWD = -100;
const RENAME_EXCHANGE = 2;
const RENAME_SWAP = 2;

/** False, with nothing changed, when a file is missing or the system or its file system can't do it (Windows, some network drives). */
export function exchangeFiles(a: string, b: string): boolean {
  const [from, to] = [Buffer.from(`${a}\0`), Buffer.from(`${b}\0`)];
  try {
    if (process.platform === 'linux') {
      const libc = dlopen('libc.so.6', { renameat2: { args: [i32, cstring, i32, cstring, u32], returns: i32 } });
      return libc.symbols.renameat2(AT_FDCWD, from, AT_FDCWD, to, RENAME_EXCHANGE) === 0;
    }
    if (process.platform === 'darwin') {
      const libc = dlopen('libSystem.B.dylib', { renamex_np: { args: [cstring, cstring, u32], returns: i32 } });
      return libc.symbols.renamex_np(from, to, RENAME_SWAP) === 0;
    }
  } catch { /* no such call here */ }
  return false;
}
