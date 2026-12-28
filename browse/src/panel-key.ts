/**
 * The side panel's own key, for the extension in a person's own Chrome: one per
 * gstack home, so it stays the same when a browse server starts again, which has
 * a new token each time. `bin/gstack-extension key` puts it on the clipboard once.
 *
 * It never travels. Each side shows with an HMAC over the port and both nonces
 * that it has the key, the daemon first; then the extension gets the daemon's
 * token (POST /panel-connect, routes/panel.ts). So a program that took the port
 * learns nothing, nor can it pass the proof on to a daemon on another port.
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveGstackHome } from './config';
import { mkdirSecure, restrictFilePermissions, writeSecureFile } from './file-permissions';

export const panelKeyFile = () => path.join(resolveGstackHome(), 'panel-key');

export function readPanelKey(): string | null {
  try {
    const key = fs.readFileSync(panelKeyFile(), 'utf8').trim();
    return /^[\w-]{43}$/.test(key) ? key : null;
  } catch {
    return null;
  }
}

/** The key, made when there is none yet or when a new one is asked for. */
export function ensurePanelKey(replace = false): string {
  const file = panelKeyFile();
  const known = replace ? null : readPanelKey();
  if (known) {
    restrictFilePermissions(file);
    return known;
  }
  const key = crypto.randomBytes(32).toString('base64url');
  mkdirSecure(path.dirname(file));
  const tmp = `${file}.${crypto.randomUUID()}`;
  writeSecureFile(tmp, `${key}\n`);
  fs.renameSync(tmp, file);
  return key;
}

export const proofOf = (key: string, side: 'server' | 'panel', port: number, panelNonce: string, serverNonce: string) =>
  crypto.createHmac('sha256', key).update(`${side}|${port}|${panelNonce}|${serverNonce}`).digest('hex');

export const isSame = (a: string, b: string) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

const NONCE = /^[\w-]{32,64}$/;
const serverNonce = crypto.randomUUID();

/** `{ nonce }` gets the daemon's proof; `{ nonce, proof }` with the right proof gets `token`; anything else null. */
export function answerPanel(body: any, port: number, token: string): { nonce: string; proof: string } | { token: string } | null {
  const key = readPanelKey();
  if (!key || typeof body?.nonce !== 'string' || !NONCE.test(body.nonce)) return null;
  if (body.proof === undefined) return { nonce: serverNonce, proof: proofOf(key, 'server', port, body.nonce, serverNonce) };
  if (typeof body.proof !== 'string' || !/^[0-9a-f]{64}$/.test(body.proof)) return null;
  return isSame(body.proof, proofOf(key, 'panel', port, body.nonce, serverNonce)) ? { token } : null;
}

/** The port the panel last found this project's daemon on: the next one starts there, so the panel finds it too. */
const panelPortFile = (stateDir: string) => path.join(stateDir, 'panel-port');

export function panelPort(stateDir: string): number | null {
  try {
    const port = Number(fs.readFileSync(panelPortFile(stateDir), 'utf8'));
    return Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : null;
  } catch {
    return null;
  }
}

export function rememberPanelPort(stateDir: string, port: number): void {
  if (panelPort(stateDir) === port) return;
  try { writeSecureFile(panelPortFile(stateDir), String(port)); } catch (err: any) {
    console.warn('[browse] The side panel will need the key again after a restart:', err.message);
  }
}
