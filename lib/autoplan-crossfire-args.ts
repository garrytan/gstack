/** autoplan-crossfire-args: the --ambition and --crossfire flags of gstack-autoplan's next, run and classify. */
import { parseAmbitionLevel, parseCrossfireMode } from './autoplan-crossfire';

const flag = (args: string[], name: string): string | undefined => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };

export function parseCrossfireArgs(rest: string[]): { ambition?: ReturnType<typeof parseAmbitionLevel> & string; crossfire?: ReturnType<typeof parseCrossfireMode> & string; crossfireExplicit: boolean; error?: string } {
  const hasAmb = rest.includes('--ambition');
  const rawAmb = flag(rest, '--ambition');
  if (hasAmb && (rawAmb === undefined || rawAmb.startsWith('--'))) return { crossfireExplicit: false, error: '--ambition needs narrow|standard|ambitious' };
  const ambition = rawAmb !== undefined ? parseAmbitionLevel(rawAmb) : undefined;
  if (rawAmb !== undefined && !ambition) return { crossfireExplicit: false, error: `--ambition must be narrow|standard|ambitious (got ${JSON.stringify(rawAmb)})` };
  const hasCf = rest.includes('--crossfire');
  const rawCf = flag(rest, '--crossfire');
  if (hasCf && (rawCf === undefined || rawCf.startsWith('--'))) return { crossfireExplicit: false, error: '--crossfire needs auto|1|2|3|off' };
  const crossfire = rawCf !== undefined ? parseCrossfireMode(rawCf) : undefined;
  if (rawCf !== undefined && !crossfire) return { crossfireExplicit: false, error: `--crossfire must be auto|1|2|3|off (got ${JSON.stringify(rawCf)})` };
  return { ...(ambition ? { ambition } : {}), ...(crossfire ? { crossfire } : {}), crossfireExplicit: rawCf !== undefined };
}
