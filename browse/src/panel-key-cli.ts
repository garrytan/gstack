/**
 * panel-key-cli.ts [--new]: PORT:KEY for the side panel and the key's file, one
 * line each, for bin/gstack-extension.
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import { resolveConfig } from './config';
import { allowedExtensionOrigin } from './extension-id';
import { ensurePanelKey, isSame, panelKeyFile, proofOf } from './panel-key';

function fail(why: string): never {
  console.error(why);
  process.exit(1);
}

async function daemonHas(key: string, port: number): Promise<boolean> {
  const nonce = crypto.randomUUID();
  const resp = await fetch(`http://127.0.0.1:${port}/panel-connect`, {
    method: 'POST', headers: { Origin: allowedExtensionOrigin() }, body: JSON.stringify({ nonce }), signal: AbortSignal.timeout(5000),
  });
  const hello = resp.ok ? await resp.json() as any : null;
  return typeof hello?.proof === 'string' && isSame(hello.proof, proofOf(key, 'server', port, nonce, String(hello.nonce)));
}

const args = process.argv.slice(2);
if (args.some((arg) => arg !== '--new')) fail('Usage: gstack-extension key [--new]');
let port = 0;
try { port = Number(JSON.parse(fs.readFileSync(resolveConfig().stateFile, 'utf8')).port); } catch {}
const isRunning = port > 0 && await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(5000) }).then((resp) => resp.ok, () => false);
if (!isRunning) fail('No browse server is running for this project. Start one with $B status, then run this again.');
let key = ensurePanelKey();
if (!await daemonHas(key, port).catch(() => false)) {
  fail('This browse server was started by an older gstack or with another gstack folder. Run $B stop, then $B status, then this again.');
}
if (args.includes('--new')) key = ensurePanelKey(true);
console.log(`${port}:${key}\n${panelKeyFile()}`);
