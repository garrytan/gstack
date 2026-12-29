/**
 * hook-payload — reads a PreToolUse hook payload once, in TypeScript, so the shell checks behind a hook wrapper do not
 * start python3 to read the same JSON again (careful/bin/hook-extract.sh, gstack_hook_extract_tool).
 *
 *   stdin bytes -> parseHookPayload -> hookFields -> frame -> check-careful.sh --hook-fields-v1, frame in
 *   GSTACK_HOOK_FIELDS_V1 (or check-freeze.sh)
 *
 * The frame is the text hook-extract.sh's python reader prints, behind one header line naming the fields it was built
 * for. It travels beside the JSON, never in place of it and never in an argument (process listings show arguments to
 * every user): check-careful.sh reads it from that variable only with its flag, and reads the JSON on stdin, which it
 * always gets, whenever the frame does not read as a complete set. Without the flag stdin is
 * always read as JSON, so nothing in the payload or the environment can switch readers. Anything the python reader
 * would treat differently (bytes that are not UTF-8, a BOM, a NUL, a lone surrogate, a non-object, deep nesting, an
 * oversized payload) returns null, and the caller sends no frame.
 */
export const HOOK_FIELDS_FLAG = '--hook-fields-v1';
export const HOOK_FIELDS_MAGIC = 'gstack-hook-fields-v1';
export const HOOK_FIELDS_ENV = 'GSTACK_HOOK_FIELDS_V1';
const MAX_PAYLOAD_BYTES = 1024 * 1024;
const MAX_DEPTH = 64;

export type HookPayload = { toolName: string; cwd: string; input: Record<string, unknown> };
export type HookFields = { field: string; value: string; frame: string };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const own = (o: Record<string, unknown>, k: string): unknown => (Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined);

function shallowEnough(root: unknown): boolean {
  let level: unknown[] = [root];
  for (let depth = 0; level.length > 0; depth++) {
    if (depth > MAX_DEPTH) return false;
    const next: unknown[] = [];
    for (const v of level) {
      if (typeof v !== 'object' || v === null) continue;
      for (const child of Array.isArray(v) ? v : Object.values(v)) next.push(child);
    }
    level = next;
  }
  return true;
}

/** The payload as an object, or null when the shell check must read the original bytes itself. */
export function parseHookPayload(bytes: Uint8Array): HookPayload | null {
  if (bytes.length === 0 || bytes.length > MAX_PAYLOAD_BYTES) return null;
  let parsed: unknown;
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    if (text.includes('\0')) return null;
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(parsed) || !shallowEnough(parsed)) return null;
  const toolName = own(parsed, 'tool_name');
  const cwd = own(parsed, 'cwd');
  const input = own(parsed, 'tool_input');
  return { toolName: typeof toolName === 'string' ? toolName : '', cwd: typeof cwd === 'string' ? cwd : '', input: isObject(input) ? input : {} };
}

/** The first non-empty string among tool_input's fields, and the frame that carries it to the shell check. */
export function hookFields(payload: HookPayload, fields: readonly string[]): HookFields | null {
  let field = '';
  let value = '';
  for (const k of fields) {
    const c = own(payload.input, k);
    if (typeof c === 'string' && c) { field = k; value = c; break; }
  }
  const tool = payload.toolName.replace(/\n/g, ' ');
  const cwd = payload.cwd.replace(/\n/g, ' ');
  if (field === 'command') value = value.replace(/\n+$/, '');
  if (field && !value) return null;
  for (const s of [tool, cwd, value]) if (!s.isWellFormed() || s.includes('\0')) return null;
  return { field, value, frame: `${HOOK_FIELDS_MAGIC} ${fields.join(' ')}\n${tool}\n${cwd}\n${field}\n${value}.` };
}
