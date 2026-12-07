/** Start design-review/templates/preview-fixtures.mjs under isolated Bun and wait for its ready line. */
import * as path from 'node:path';
import { bunIsolationArgs } from '../../lib/bun-isolation';

export const PREVIEW_TEMPLATE = path.join(import.meta.dir, '..', '..', 'design-review', 'templates', 'preview-fixtures.mjs');

export interface Preview { url: string; port: number; proc: ReturnType<typeof Bun.spawn>; ready: string }

export async function startPreview(args: string[], timeoutMs = 15_000): Promise<Preview> {
  const proc = Bun.spawn([process.execPath, ...bunIsolationArgs(), PREVIEW_TEMPLATE, 'start', ...args], { stdout: 'pipe', stderr: 'pipe' });
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let pending = reader.read();
  const deadline = Date.now() + timeoutMs;
  try {
    while (!/PREVIEW: ready .*\n/.test(text)) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        proc.kill();
        await reader.cancel().catch(() => {});
        const stderr = await Promise.race([new Response(proc.stderr).text().catch(() => ''), Bun.sleep(500).then(() => '')]);
        throw new Error('preview did not start: ' + text + (stderr ? ' stderr=' + stderr : ''));
      }
      const chunk = await Promise.race([pending, Bun.sleep(Math.min(200, remaining)).then(() => null)]);
      if (chunk === null) continue;
      if (chunk.done) {
        text += decoder.decode();
        throw new Error('preview exited: ' + text + (await new Response(proc.stderr).text()));
      }
      if (chunk.value) text += decoder.decode(chunk.value, { stream: true });
      if (!/PREVIEW: ready .*\n/.test(text)) pending = reader.read();
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  const ready = /PREVIEW: ready .*/.exec(text)![0];
  const url = /url=(\S+)/.exec(ready)![1]!;
  return { url, port: Number(new URL(url).port), proc, ready };
}

export function runPreview(args: string[]) {
  const r = Bun.spawnSync([process.execPath, ...bunIsolationArgs(), PREVIEW_TEMPLATE, ...args], { stdout: 'pipe', stderr: 'pipe', timeout: 20_000 });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}
