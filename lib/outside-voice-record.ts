/**
 * The outside voice's record (GST-4140): which provider and model read the diff, its family, and whether that read counts as
 * second-model coverage. gstack-review-dispatch collect records it on the outside voice's output event and refuses a
 * same-family read, verify prints it as OUTSIDE_VOICE_RECORD:, and gstack-ship-receipt write binds it as the receipt's
 * outside_voice. A same-family fallback is one voice, never outside coverage; missing coverage is recorded as unavailable or
 * skipped and never blocks.
 */
import { familyConflict, modelFamily, type ModelFamily } from './outside-voice-runner';

export const OUTSIDE_VOICE_STATUSES = ['completed', 'unavailable', 'skipped'] as const;
export type OutsideVoiceStatus = typeof OUTSIDE_VOICE_STATUSES[number];
export interface OutsideVoiceRecord { status: OutsideVoiceStatus; provider: string; model: string; family: ModelFamily | string; native_family?: ModelFamily | string; reason?: string }
/** Who read: recorded on a collected outside voice's output event. */
export interface OutsideProvenance { provider: string; model: string; family: ModelFamily; native_model?: string; native_family?: ModelFamily }

/** The last `OUTSIDE_STATUS: <status> provider=<p> model=<m> family=<f>` line in a reply (bin/gstack-outside-voice prints it). */
export function parseOutsideStatus(text: string): { status: string; provider?: string; model?: string; family?: string } | undefined {
  const line = text.replace(/\r\n/g, '\n').split('\n').map(l => l.trim()).filter(l => l.startsWith('OUTSIDE_STATUS: ')).at(-1);
  if (!line) return undefined;
  const [status = '', ...rest] = line.slice('OUTSIDE_STATUS: '.length).split(/\s+/);
  const kv = Object.fromEntries(rest.map(p => p.split('=')).filter(p => p.length === 2 && p[1]) as [string, string][]);
  return { status, provider: kv.provider, model: kv.model && kv.model !== 'unknown' ? kv.model : undefined, family: kv.family && kv.family !== 'unknown' ? kv.family : undefined };
}

/**
 * The provenance collect records, from its flags or else the reply's OUTSIDE_STATUS line; undefined when neither names a model.
 * A model whose id names no family takes the family the status line printed.
 */
export function outsideProvenance(o: { model?: string; provider?: string; nativeModel?: string; output: string }): OutsideProvenance | undefined {
  const status = parseOutsideStatus(o.output);
  const model = o.model ?? status?.model;
  if (!model) return undefined;
  const own = modelFamily(model);
  const family = (own !== 'unknown' ? own : (status?.family as ModelFamily | undefined) ?? 'unknown');
  const native = o.nativeModel ? modelFamily(o.nativeModel) : undefined;
  return { provider: o.provider ?? status?.provider ?? 'unknown', model, family, ...(o.nativeModel ? { native_model: o.nativeModel, native_family: native } : {}) };
}

/** Why a read with this provenance is not outside coverage: the same family as the lane's native model. undefined when it may count. */
export function sameFamily(p: OutsideProvenance): string | undefined {
  if (!p.native_model || p.family === 'unknown' || !p.native_family || p.native_family === 'unknown') return undefined;
  return p.family === p.native_family ? (familyConflict(p.model, p.native_model) ?? `outside ${p.model} and native ${p.native_model} are both ${p.family}`) : undefined;
}

/** The receipt-side check: a completed record needs a recognized family other than native_family; every record needs a known status. */
export function outsideVoiceProblem(r: unknown): string | undefined {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return 'outside_voice must be an object { status, provider, model, family }';
  const v = r as Record<string, unknown>;
  if (!(OUTSIDE_VOICE_STATUSES as readonly unknown[]).includes(v.status)) return `outside_voice.status must be one of ${OUTSIDE_VOICE_STATUSES.join(', ')}, got ${JSON.stringify(v.status)}`;
  for (const k of ['provider', 'model', 'family'] as const) if (typeof v[k] !== 'string' || !v[k]) return `outside_voice.${k} must be a non-empty string`;
  if (v.status !== 'completed') return undefined;
  if (v.family === 'unknown' || modelFamily(String(v.model)) !== 'unknown' && modelFamily(String(v.model)) !== v.family) return `outside_voice records a completed read by ${v.model} with family ${v.family}, which is not a recognized family for that model: a completed outside read names its model's family`;
  if (typeof v.native_family === 'string' && v.native_family !== 'unknown' && v.native_family === v.family) return `outside_voice records a completed read by ${v.model}, the ${v.family} family, the same as the lane's native family: a same-family fallback is never outside coverage; record it as unavailable`;
  return undefined;
}
