import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from '../spawn-sync';
import { resolveStateRoot, type StateRootEnv } from '../state-root';
import {
  compareInstructionVariants,
  findPlaywrightChromiumCacheDir,
  probeLinuxMountNetnsIsolation,
  probeLinuxNetnsIsolation,
  resolveBrowseBinary,
  resolveSystemChromiumPath,
  type DirectionalComparisonReport,
  type InstructionVariantOutcome,
} from './isolated-runner';
import { parseIntent } from './intent';
import { buildSubprocessEnv, defaultLocalModelCacheDir, DEFAULT_LOCAL_WHISPER_MODEL } from './stt';

export interface DoctorCheckItem {
  name: string;
  ok: boolean;
  required: boolean;
  detail: string;
  fix?: string;
}

export interface VoicePreviewDoctorReport {
  schema_version: 1;
  ok: boolean;
  platform: NodeJS.Platform;
  external_api_spend_usd: 0;
  evidence_tier: 'tier1_offline_emulation';
  tier2_real_phone_required: true;
  state_root: string;
  isolation_mode: 'mntns+netns' | 'netns' | 'env_only';
  checks: DoctorCheckItem[];
}

export interface HandoffBaselineCase {
  id: string;
  spokenTranscript: string;
  typedBaselineText: string;
  expectedRowScope: 'filtered_only' | 'all_rows' | 'selected_only';
  expectedFormat?: 'csv' | 'json' | 'xlsx' | 'pdf' | 'tsv';
  expectedExcludedColumns?: string[];
}

export interface VoiceVsOrdinaryHandoffReport extends DirectionalComparisonReport {
  ordinaryHandoffSummary: {
    voiceRepairPassRatePct: number;
    ordinaryTextPassRatePct: number;
    naiveFirstClausePassRatePct: number;
    voiceMeetsOrBeatsOrdinary: boolean;
    voiceBeatsNaiveByPp: number;
  };
}

function probeCommandVersion(
  bin: string,
  args: string[],
  env: StateRootEnv,
  platform: NodeJS.Platform,
): { ok: boolean; output: string } {
  try {
    const safeEnv = buildSubprocessEnv(env as NodeJS.ProcessEnv, platform);
    const res = spawnSync(bin, args, { encoding: 'utf8', env: safeEnv, timeout: 5_000 });
    const out = `${res.stdout ?? ''}\n${res.stderr ?? ''}`.trim().split(/\r?\n/)[0] ?? '';
    return { ok: res.status === 0, output: out || (res.error ? res.error.message : 'non-zero exit') };
  } catch (err) {
    return { ok: false, output: err instanceof Error ? err.message : String(err) };
  }
}

function checkStateRootReadOnly(stateRoot: string, platform: NodeJS.Platform): DoctorCheckItem {
  try {
    const resolved = path.resolve(stateRoot);
    let st: fs.Stats | null = null;
    try {
      st = fs.lstatSync(resolved);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    if (st) {
      if (st.isSymbolicLink()) {
        return {
          name: 'state_root',
          ok: false,
          required: true,
          detail: `state root must not be a symlink: ${resolved}`,
          fix: 'Point GSTACK_STATE_ROOT at a real private directory (mode 0700), not a symlink.',
        };
      }
      if (!st.isDirectory()) {
        return {
          name: 'state_root',
          ok: false,
          required: true,
          detail: `state root is not a directory: ${resolved}`,
          fix: 'Remove the non-directory file or point GSTACK_STATE_ROOT at a directory.',
        };
      }
      if (platform !== 'win32') {
        fs.accessSync(resolved, fs.constants.R_OK | fs.constants.W_OK);
      }
      return { name: 'state_root', ok: true, required: true, detail: resolved };
    }
    let cursor = path.dirname(resolved);
    while (cursor && cursor !== path.dirname(cursor) && !fs.existsSync(cursor)) {
      cursor = path.dirname(cursor);
    }
    if (!fs.existsSync(cursor)) {
      return { name: 'state_root', ok: false, required: true, detail: `parent missing: ${resolved}`, fix: 'Set GSTACK_STATE_ROOT to a writable path.' };
    }
    const parentSt = fs.lstatSync(cursor);
    if (parentSt.isSymbolicLink() || !parentSt.isDirectory()) {
      return { name: 'state_root', ok: false, required: true, detail: `parent invalid: ${cursor}`, fix: 'Set GSTACK_STATE_ROOT under a non-symlink directory.' };
    }
    if (platform !== 'win32') fs.accessSync(cursor, fs.constants.R_OK | fs.constants.W_OK);
    return { name: 'state_root', ok: true, required: true, detail: `${resolved} (creatable)` };
  } catch (err) {
    return {
      name: 'state_root',
      ok: false,
      required: true,
      detail: err instanceof Error ? err.message : String(err),
      fix: 'Set GSTACK_STATE_ROOT to a writable private directory (mode 0700).',
    };
  }
}

function checkLocalWhisperCache(env: StateRootEnv, platform: NodeJS.Platform): DoctorCheckItem {
  const modelDir = defaultLocalModelCacheDir(env, platform);
  try {
    if (fs.existsSync(modelDir)) {
      const st = fs.lstatSync(modelDir);
      if (!st.isDirectory()) {
        return {
          name: 'local_whisper_cache',
          ok: false,
          required: false,
          detail: `model cache path is not a directory: ${modelDir}`,
          fix: 'Remove or replace the file at the local Whisper model cache path.',
        };
      }
      const cached = fs.readdirSync(modelDir).length > 0;
      return {
        name: 'local_whisper_cache',
        ok: true,
        required: false,
        detail: cached
          ? `cached at ${modelDir} (${DEFAULT_LOCAL_WHISPER_MODEL})`
          : `empty cache dir (${modelDir}); recorded adapter works offline with $0.00 spend`,
      };
    }
    return {
      name: 'local_whisper_cache',
      ok: true,
      required: false,
      detail: `not pre-cached (${modelDir}); recorded adapter works offline with $0.00 spend`,
    };
  } catch (err) {
    return {
      name: 'local_whisper_cache',
      ok: false,
      required: false,
      detail: `unreadable cache dir (${modelDir}): ${err instanceof Error ? err.message : String(err)}`,
      fix: 'Fix permissions on the local Whisper model cache directory.',
    };
  }
}

export function runVoicePreviewDoctor(opts: {
  env?: StateRootEnv;
  platform?: NodeJS.Platform;
  stateDir?: string;
  browseBinOverride?: string;
} = {}): VoicePreviewDoctorReport {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const stateRoot = opts.stateDir ? path.resolve(opts.stateDir) : resolveStateRoot(env, platform);
  const checks: DoctorCheckItem[] = [];

  const bunProbe = probeCommandVersion(process.execPath, ['--version'], env, platform);
  checks.push({
    name: 'bun',
    ok: bunProbe.ok,
    required: true,
    detail: bunProbe.ok ? `${path.basename(process.execPath)} ${bunProbe.output}` : bunProbe.output,
    fix: bunProbe.ok ? undefined : 'Install Bun >= 1.2 and ensure it is on PATH.',
  });

  const nodeProbe = probeCommandVersion('node', ['--version'], env, platform);
  checks.push({
    name: 'node_for_local_onnx',
    ok: nodeProbe.ok,
    required: false,
    detail: nodeProbe.ok ? `node ${nodeProbe.output}` : 'node not found (optional unless using local ONNX STT)',
    fix: nodeProbe.ok ? undefined : 'Install Node.js 20+ for local ONNX speech transcription.',
  });

  const ffmpegProbe = probeCommandVersion('ffmpeg', ['-version'], env, platform);
  checks.push({
    name: 'ffmpeg',
    ok: ffmpegProbe.ok,
    required: false,
    detail: ffmpegProbe.ok ? ffmpegProbe.output : 'ffmpeg not found (optional for recorded adapter; required for local audio decode)',
    fix: ffmpegProbe.ok ? undefined : 'Install ffmpeg to transcode recorded voice notes into 16kHz mono PCM.',
  });

  const browseBin = resolveBrowseBinary(opts.browseBinOverride);
  const browseWindowsUnsupported = platform === 'win32';
  checks.push({
    name: 'browse_binary',
    ok: Boolean(browseBin) && !browseWindowsUnsupported,
    required: true,
    detail: browseWindowsUnsupported
      ? 'browse run-code download capture is unsupported on native Windows (RUN_CODE_WINDOWS_UNSUPPORTED)'
      : browseBin ?? 'browse binary not built',
    fix: browseWindowsUnsupported
      ? 'Run mobile browser verification on macOS, Linux, or WSL.'
      : browseBin
        ? undefined
        : 'Run ./setup or bun run build to compile browse/dist/browse.',
  });

  const pwCache = findPlaywrightChromiumCacheDir();
  const sysChrome = resolveSystemChromiumPath();
  const envChromePath = typeof env.GSTACK_CHROMIUM_PATH === 'string' && env.GSTACK_CHROMIUM_PATH.trim()
    ? env.GSTACK_CHROMIUM_PATH.trim()
    : null;
  const envChromeExists = Boolean(envChromePath && fs.existsSync(envChromePath));
  const hasChromium = Boolean(pwCache || sysChrome || envChromeExists);
  checks.push({
    name: 'chromium',
    ok: hasChromium,
    required: true,
    detail: pwCache
      ? `playwright cache: ${pwCache}`
      : sysChrome
        ? `system chromium: ${sysChrome}`
        : envChromeExists
          ? `GSTACK_CHROMIUM_PATH: ${envChromePath}`
          : envChromePath
            ? `GSTACK_CHROMIUM_PATH does not exist: ${envChromePath}`
            : 'no Chromium executable found',
    fix: hasChromium ? undefined : 'Run bin/gstack-browser-ensure to install Playwright Chromium.',
  });

  checks.push(checkStateRootReadOnly(stateRoot, platform));

  const mntNet = platform === 'linux' ? probeLinuxMountNetnsIsolation() : false;
  const netOnly = !mntNet && platform === 'linux' ? probeLinuxNetnsIsolation() : false;
  const isolationMode: VoicePreviewDoctorReport['isolation_mode'] = mntNet
    ? 'mntns+netns'
    : netOnly
      ? 'netns'
      : 'env_only';
  checks.push({
    name: 'os_sandbox_isolation',
    ok: isolationMode !== 'env_only' || platform !== 'linux',
    required: false,
    detail: `mode=${isolationMode} (platform=${platform})`,
    fix:
      isolationMode === 'env_only' && platform === 'linux'
        ? 'Enable unprivileged user namespaces for Linux mount+PID+netns isolation.'
        : undefined,
  });

  checks.push(checkLocalWhisperCache(env, platform));

  const ok = checks.filter((c) => c.required).every((c) => c.ok);
  return {
    schema_version: 1,
    ok,
    platform,
    external_api_spend_usd: 0,
    evidence_tier: 'tier1_offline_emulation',
    tier2_real_phone_required: true,
    state_root: stateRoot,
    isolation_mode: isolationMode,
    checks,
  };
}

function naiveFirstClauseScope(transcript: string): 'all_rows' | 'filtered_only' | 'selected_only' | 'unspecified' {
  const firstClause =
    transcript.split(/(?:\bwait\b|\bactually\b|\bno\b|\bon second thought\b|\bscratch that\b|\binstead\b|[,;\u2014\u2013-])/i)[0] ??
    transcript;
  return parseIntent(firstClause).rowScope;
}

export function compareVoiceVsOrdinaryHandoff(cases: readonly HandoffBaselineCase[]): VoiceVsOrdinaryHandoffReport {
  const outcomes: InstructionVariantOutcome[] = [];
  for (const item of cases) {
    const voiceSpec = parseIntent(item.spokenTranscript);
    const voiceScopeOk = voiceSpec.rowScope === item.expectedRowScope;
    const voiceFmtOk = !item.expectedFormat || voiceSpec.format === item.expectedFormat;
    const voiceColsOk = (item.expectedExcludedColumns ?? []).every((col) =>
      voiceSpec.excludedColumns.includes(col.toLowerCase()),
    );
    const voicePassed = voiceScopeOk && voiceFmtOk && voiceColsOk && !voiceSpec.needsClarification;
    outcomes.push({
      id: `${item.id}:voice`,
      kind: 'voice_repair',
      phrasing: item.spokenTranscript,
      passed: voicePassed,
      interventions: voiceSpec.needsClarification ? 1 : 0,
      notes: `resolved=${voiceSpec.rowScope}, corrections=${voiceSpec.correctionsApplied.length}`,
    });

    const typedSpec = parseIntent(item.typedBaselineText);
    const typedPassed =
      typedSpec.rowScope === item.expectedRowScope &&
      (!item.expectedFormat || typedSpec.format === item.expectedFormat) &&
      (item.expectedExcludedColumns ?? []).every((col) => typedSpec.excludedColumns.includes(col.toLowerCase())) &&
      !typedSpec.needsClarification;
    outcomes.push({
      id: `${item.id}:typed`,
      kind: 'typed_baseline',
      phrasing: item.typedBaselineText,
      passed: typedPassed,
      interventions: typedSpec.needsClarification ? 1 : 0,
      notes: `ordinary_handoff_resolved=${typedSpec.rowScope}`,
    });

    const naiveScope = naiveFirstClauseScope(item.spokenTranscript);
    outcomes.push({
      id: `${item.id}:naive`,
      kind: 'rule_baseline',
      phrasing: item.spokenTranscript,
      passed: naiveScope === item.expectedRowScope,
      interventions: 0,
      notes: `naive_first_clause=${naiveScope}`,
    });
  }

  const base = compareInstructionVariants(outcomes);
  const typedPct =
    base.typedBaselineCount > 0 ? Math.round((base.typedBaselinePassed / base.typedBaselineCount) * 1000) / 10 : 0;
  const naivePct =
    base.ruleBaselineCount > 0 ? Math.round((base.ruleBaselinePassed / base.ruleBaselineCount) * 1000) / 10 : 0;

  return {
    ...base,
    ordinaryHandoffSummary: {
      voiceRepairPassRatePct: base.voiceRepairRatePct,
      ordinaryTextPassRatePct: typedPct,
      naiveFirstClausePassRatePct: naivePct,
      voiceMeetsOrBeatsOrdinary: base.voiceRepairRatePct >= typedPct,
      voiceBeatsNaiveByPp: Math.round((base.voiceRepairRatePct - naivePct) * 10) / 10,
    },
  };
}
