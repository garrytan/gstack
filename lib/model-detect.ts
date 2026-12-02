/**
 * Model detection for loadouts (GSTA-161, PR 1b; updated GST-4723): which
 * loadout an install serves, from explicit inputs only.
 *
 * Order: (1) an explicit loadout name (`--loadout`), served as asked and bound
 * to no model; (2) an explicit model id (`--model`), else `GSTACK_MODEL`;
 * (3) nothing, which resolves to the manifest's `default.unknown` (`lean`).
 * A model id is normalized (trim, lowercase, a trailing `[…]` and a `provider/`
 * prefix dropped) and must match MODEL_ID_RE before it can reach generated
 * shell or a launch file. An invalid or unreadable input resolves to the
 * default loadout (`lean`) and never errors; only an unknown explicit loadout
 * name is refused.
 * Guide: docs/loadouts.md.
 */
import { DEFAULT_LOADOUT, MODEL_ID_RE, ModuleError, loadLoadouts, loadoutForModel, normalizeModelId, rungFor, type LoadoutsManifest } from '../scripts/modules';

export interface LoadoutResolution {
  loadout: string;
  source: 'loadout-flag' | 'model-flag' | 'GSTACK_MODEL' | 'default';
  /** The model an automatic non-default selection is bound to; null for an explicit or default selection. */
  model: string | null;
  /** Why a given model resolved to the default loadout. */
  reason?: 'unmapped' | 'invalid' | 'manifest-unreadable' | 'render-failed';
  /** A LOADOUT_INVALID_MODEL line to print, when the model id was refused. */
  notice?: string;
}

export function resolveLoadout(input: { loadout?: string; model?: string; env?: Record<string, string | undefined>; manifest?: LoadoutsManifest }): LoadoutResolution {
  const env = input.env ?? process.env;
  if (input.loadout !== undefined) {
    const manifest = input.manifest ?? loadLoadouts();
    const loadouts = manifest && typeof manifest === 'object' && manifest.loadouts && typeof manifest.loadouts === 'object' ? manifest.loadouts : null;
    if (!loadouts || !Object.hasOwn(loadouts, input.loadout)) {
      const valid = loadouts ? Object.keys(loadouts).sort().join(', ') : DEFAULT_LOADOUT;
      throw new ModuleError('LOADOUT_UNKNOWN', `${JSON.stringify(input.loadout.slice(0, 40))} is not a loadout (valid: ${valid})`, 'gstack-modules list');
    }
    return { loadout: input.loadout, source: 'loadout-flag', model: null };
  }
  let manifest: LoadoutsManifest;
  try {
    manifest = input.manifest ?? loadLoadouts();
  } catch {
    const rawFallback = input.model ?? env.GSTACK_MODEL;
    const source = rawFallback !== undefined && rawFallback.trim() !== ''
      ? (input.model !== undefined ? 'model-flag' : 'GSTACK_MODEL')
      : 'default';
    return { loadout: DEFAULT_LOADOUT, source, model: null, reason: 'manifest-unreadable' };
  }
  if (!manifest || typeof manifest !== 'object' || !manifest.loadouts || typeof manifest.loadouts !== 'object') {
    const rawFallback = input.model ?? env.GSTACK_MODEL;
    const source = rawFallback !== undefined && rawFallback.trim() !== ''
      ? (input.model !== undefined ? 'model-flag' : 'GSTACK_MODEL')
      : 'default';
    return { loadout: DEFAULT_LOADOUT, source, model: null, reason: 'manifest-unreadable' };
  }
  const fallback = Object.hasOwn(manifest.loadouts, manifest.default?.unknown ?? '')
    ? manifest.default.unknown
    : DEFAULT_LOADOUT;
  const raw = input.model ?? env.GSTACK_MODEL;
  if (raw === undefined || raw.trim() === '') return { loadout: fallback, source: 'default', model: null };
  const source = input.model !== undefined ? 'model-flag' : 'GSTACK_MODEL';
  const id = normalizeModelId(raw);
  if (!MODEL_ID_RE.test(id)) {
    const shown = JSON.stringify(raw.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 40));
    return { loadout: fallback, source, model: null, reason: 'invalid', notice: `LOADOUT_INVALID_MODEL: ${shown} is not a plain model id; using ${fallback} (docs/troubleshooting.md#loadout-invalid-model)` };
  }
  const mapped = loadoutForModel(manifest, id);
  const loadout = mapped?.loadout ?? manifest.default?.[rungFor(manifest, id)] ?? fallback;
  if (!Object.hasOwn(manifest.loadouts, loadout)) return { loadout: fallback, source, model: null, reason: 'unmapped' };
  if (loadout === DEFAULT_LOADOUT && !mapped) return { loadout, source, model: null, reason: 'unmapped' };
  return { loadout, source, model: mapped?.key ?? id };
}

/** One printable line: `LOADOUT: <name> model=<id|none> source=<s>[ reason=<r>]`. */
export function describeResolution(r: LoadoutResolution): string {
  return `LOADOUT: ${r.loadout} model=${r.model ?? 'none'} source=${r.source}${r.reason ? ` reason=${r.reason}` : ''}`;
}
