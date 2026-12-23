// Action runner for bin/gstack-settings-hook. Invoked via:
//   bun --no-env-file --config="${GSTACK_BUN_CONFIG:-/dev/null}" --tsconfig-override="${GSTACK_BUN_CONFIG:-/dev/null}" --cwd="$_SH_BUN_CWD" "$_SH_RUNNER_DIR/gstack-settings-hook-runner.ts" <action>
// All shared ownership, schema, and atomic-IO primitives come from sibling
// bin/gstack-settings-hook-core.ts.
import fs from 'node:fs';
import path from 'node:path';
import {
  GS_CODEX,
  gsAssertSettingsTarget,
  gsAssertSettingsUnchanged,
  gsBaseOf,
  gsCallerCwd,
  gsCodexConfigClash,
  gsCodexProblem,
  gsCodexSlot,
  gsCodexTrimSlots,
  gsHadBashPrefix,
  gsHadUnsetBashEnv,
  gsIsAlive,
  gsLoadSettings,
  gsMain,
  gsOwnedRow,
  gsQuoteCmd,
  gsResolveCallerPath,
  gsResolveSettingsPath,
  gsSettingsIdentity,
  gsStripWrap,
  gsTag,
  gsWinPath,
  gsWriteIfChanged,
  setLoadedIdentity,
  type HookGroup,
  type HookItem,
  type SettingsDoc,
} from './gstack-settings-hook-core.ts';

function runResolvePath(): void {
  process.stdout.write(gsResolveSettingsPath(process.env.GSTACK_SETTINGS_INPUT ?? ""));
}

function runAdd(): void {
  const settingsPath = process.env.GSTACK_SETTINGS_PATH ?? "";
  const hookCmd = process.env.GSTACK_HOOK_CMD ?? "";
  const loaded = gsLoadSettings(settingsPath);
  const settings = loaded.settings;
  const before = JSON.stringify(settings, null, 2);
  if (!settings.hooks) settings.hooks = {};
  if (!settings.hooks.SessionStart) settings.hooks.SessionStart = [];
  const exists = settings.hooks.SessionStart.some((entry) =>
    entry.hooks && entry.hooks.some((h) => h.command && h.command.includes("gstack-session-update")),
  );
  if (!exists) {
    settings.hooks.SessionStart.push({
      hooks: [{ type: "command", command: hookCmd }],
    });
  }
  gsWriteIfChanged(settingsPath, before, settings, loaded.existed);
}

function runRemove(): void {
  const settingsPath = process.env.GSTACK_SETTINGS_PATH ?? "";
  const loaded = gsLoadSettings(settingsPath);
  const settings = loaded.settings;
  const before = JSON.stringify(settings, null, 2);
  if (settings.hooks && settings.hooks.SessionStart) {
    // Item-aware: remove only matching hook items; foreign items in the
    // same entry survive; an entry is dropped ONLY when this pass emptied
    // it. Malformed/foreign entries (hooks absent, non-array, or already
    // empty) are preserved verbatim -- they are not ours to judge.
    settings.hooks.SessionStart = settings.hooks.SessionStart.filter((entry) => {
      if (!Array.isArray(entry.hooks)) return true;
      const beforeLen = entry.hooks.length;
      entry.hooks = entry.hooks.filter((h) =>
        !(h && h.command && h.command.includes("gstack-session-update")),
      );
      if (entry.hooks.length === 0 && beforeLen > 0) return false;
      return true;
    });
    if (settings.hooks.SessionStart.length === 0) delete settings.hooks.SessionStart;
    if (Object.keys(settings.hooks).length === 0) delete settings.hooks;
  }
  gsWriteIfChanged(settingsPath, before, settings, loaded.existed);
}

// Identity is item-level and two-layer:
//  - a same-event entry carrying OUR source tag is ours even under a
//    DIFFERENT matcher (a matcher change must re-point in place, never
//    push a second registration), and
//  - a same-matcher entry containing our exact command or a table-owned
//    item with our basename is OUR registration under a stale path.
// A tag never claims foreign items.
function findOurItemIdx(entry: HookGroup, cmdNorm: string, event: string, source: string): number {
  if (!Array.isArray(entry.hooks)) return -1;
  let idx = entry.hooks.findIndex((h) => h && h.command === cmdNorm);
  if (idx < 0) {
    idx = entry.hooks.findIndex((h) => {
      if (!h || !h.command) return false;
      const row = gsOwnedRow(h.command, event, entry.matcher || "");
      return !!row && gsBaseOf(h.command) === gsBaseOf(cmdNorm);
    });
  }
  if (idx < 0 && entry._gstack_source === source && entry.hooks.length === 1 && entry.hooks[0] && entry.hooks[0].command) {
    idx = 0;
  }
  return idx;
}

function runAddEvent(): void {
  const settingsPath = process.env.GSTACK_SETTINGS_PATH ?? "";
  const event = process.env.GSTACK_EVENT ?? "";
  const cmd = process.env.GSTACK_COMMAND ?? "";
  const source = process.env.GSTACK_SOURCE ?? "";
  const matcher = process.env.GSTACK_MATCHER || "";
  const timeoutRaw = process.env.GSTACK_TIMEOUT || "";
  const commandWindows = process.env.GSTACK_COMMAND_WINDOWS || "";
  const diffOnly = process.env.GSTACK_DIFF_ONLY === "1";
  const ensure = process.env.GSTACK_ENSURE === "1";

  const loaded = gsLoadSettings(settingsPath);
  const settings = loaded.settings;
  const before = JSON.stringify(settings, null, 2);
  if (GS_CODEX) gsCodexConfigClash();

  if (!settings.hooks) settings.hooks = {};
  if (!settings.hooks[event]) settings.hooks[event] = [];

  // add-event is the single quoting authority: normalize the command through
  // the same round-trip the healer uses so metachar paths are registered in
  // the escaped-quoted form from the start.
  const cmdNorm = gsQuoteCmd(gsStripWrap(cmd), gsHadBashPrefix(cmd), gsHadUnsetBashEnv(cmd));
  const hookEntry: HookItem = { type: "command", command: cmdNorm };
  if (GS_CODEX && commandWindows) {
    if (/[\x00-\x1f\x7f\u0085\u2028\u2029]/.test(commandWindows)) {
      throw new Error("--command-windows must be a single-line command without control characters");
    }
    hookEntry.commandWindows = commandWindows;
  }
  if (timeoutRaw) {
    const n = Number(timeoutRaw);
    if (Number.isFinite(n) && n > 0) hookEntry.timeout = n;
  }

  const cands: Array<{ entry: HookGroup; idx: number }> = [];
  for (const entry of settings.hooks[event]) {
    const idx = findOurItemIdx(entry, cmdNorm, event, source);
    if (idx < 0) continue;
    if (entry._gstack_source === source || (entry.matcher || "") === matcher) cands.push({ entry, idx });
  }

  let placed = false;
  let collapsed = 0;
  if (cands.length > 0) {
    const primary = cands[0];
    const primaryHooks = primary.entry.hooks!;
    if ((primary.entry.matcher || "") === matcher) {
      primaryHooks[primary.idx] = hookEntry;
      // Mixed-version ratchet guard: tag ONLY single-item entries so older
      // gstack versions with entry-level ownership cannot destroy foreign items.
      if (primaryHooks.length === 1) gsTag(primary.entry, source);
      else delete primary.entry._gstack_source;
      placed = true;
    } else if (primaryHooks.length === 1) {
      primary.entry.hooks = [hookEntry];
      gsTag(primary.entry, source);
      if (matcher) primary.entry.matcher = matcher;
      else delete primary.entry.matcher;
      placed = true;
    } else {
      primaryHooks.splice(primary.idx, 1);
      delete primary.entry._gstack_source;
    }
    for (let i = 1; i < cands.length; i++) {
      cands[i].entry.hooks!.splice(cands[i].idx, 1);
      delete cands[i].entry._gstack_source;
      collapsed++;
    }
    const emptied = (e: HookGroup) => Array.isArray(e.hooks) && e.hooks.length === 0 && cands.some((c) => c.entry === e);
    settings.hooks[event] = GS_CODEX
      ? gsCodexTrimSlots(settings.hooks[event].map((e) => (emptied(e) ? gsCodexSlot() : e)))
      : settings.hooks[event].filter((e) => !emptied(e));
  }
  if (!placed) {
    const newEntry: HookGroup = {};
    gsTag(newEntry, source);
    if (GS_CODEX && matcher) newEntry.matcher = matcher;
    newEntry.hooks = [hookEntry];
    if (!GS_CODEX && matcher) newEntry.matcher = matcher;
    settings.hooks[event].push(newEntry);
  }

  const after = JSON.stringify(settings, null, 2);
  if (diffOnly) {
    console.log("--- BEFORE");
    console.log(before);
    console.log("--- AFTER");
    console.log(after);
    process.exit(0);
  }
  if (ensure && before === after) {
    console.log("OK: " + event + " hook unchanged (source: " + source + ")");
    process.exit(0);
  }

  gsWriteIfChanged(settingsPath, before, settings, loaded.existed);
  if (collapsed > 0) {
    console.error("collapsed " + collapsed + " duplicate (event, source) hook entr" + (collapsed === 1 ? "y" : "ies") + " for " + event + " (source: " + source + ")");
  }
  if (ensure && cands.length > 0) {
    console.log("OK: " + event + " hook re-pointed (source: " + source + ")");
  } else {
    console.log("OK: " + event + " hook registered (source: " + source + ")");
  }
}

function runRemoveSource(): void {
  const settingsPath = process.env.GSTACK_SETTINGS_PATH ?? "";
  const source = process.env.GSTACK_SOURCE ?? "";
  const onlyEvent = process.env.GSTACK_RS_EVENT || "";
  const loaded = gsLoadSettings(settingsPath);
  const settings = loaded.settings;
  if (!settings.hooks) {
    console.log("OK: removed 0 hook entry/entries tagged source=" + source);
    process.exit(0);
  }
  const before = JSON.stringify(settings, null, 2);
  let removed = 0;
  // Identity-aware removal (tag OR table). Claude Code strips _gstack_source
  // when rewriting settings.json, so identity comes first.
  for (const event of Object.keys(settings.hooks)) {
    if (onlyEvent && event !== onlyEvent) continue;
    const entries = settings.hooks[event];
    if (!Array.isArray(entries)) continue;
    const kept: HookGroup[] = [];
    for (const entry of entries) {
      const tagged = !!entry && entry._gstack_source === source;
      if (!entry || !Array.isArray(entry.hooks) || entry.hooks.length === 0) {
        if (tagged) { removed++; continue; }
        kept.push(entry);
        continue;
      }
      const single = entry.hooks.length === 1;
      let touched = 0;
      const remain = entry.hooks.filter((h) => {
        const cmd = (h && typeof h.command === "string") ? h.command : "";
        const row = cmd ? gsOwnedRow(cmd, event, entry.matcher || "") : null;
        const ours = !!row && row.source === source;
        const stray = tagged && single && !!cmd && !row;
        if (ours || stray) { removed++; touched++; return false; }
        return true;
      });
      if (touched === 0) { kept.push(entry); continue; }
      if (remain.length === 0) { if (GS_CODEX) kept.push(gsCodexSlot()); continue; }
      entry.hooks = remain;
      if (tagged) delete entry._gstack_source;
      kept.push(entry);
    }
    settings.hooks[event] = GS_CODEX ? gsCodexTrimSlots(kept) : kept;
    if (settings.hooks[event].length === 0) delete settings.hooks[event];
  }
  if (Object.keys(settings.hooks).length === 0) delete settings.hooks;
  gsWriteIfChanged(settingsPath, before, settings, loaded.existed);
  console.log("OK: removed " + removed + " hook entry/entries tagged source=" + source);
}

// Collapse exact duplicates among FULLY-owned entries (same matcher, same item
// commands). Prefer the tagged twin so stripped tags heal.
function collapseOwnedDuplicates(rebuilt: HookGroup[], event: string): { entries: HookGroup[]; removed: number } {
  const seen = new Map<string, number>();
  const out: HookGroup[] = [];
  let removed = 0;
  for (const entry of rebuilt) {
    const items = Array.isArray(entry.hooks) ? entry.hooks : [];
    const fullyOwned = items.length > 0 && items.every((h) =>
      h && h.command && gsOwnedRow(h.command, event, entry.matcher || ""),
    );
    if (!fullyOwned) { out.push(entry); continue; }
    const key = JSON.stringify([entry.matcher || ""].concat(items.map((h) => h.command ?? "").sort()));
    const at = seen.get(key);
    if (at === undefined) {
      seen.set(key, out.length);
      out.push(entry);
    } else {
      if (!out[at]._gstack_source && entry._gstack_source) out[at] = entry;
      if (GS_CODEX) out.push(gsCodexSlot());
      removed++;
    }
  }
  return { entries: GS_CODEX ? gsCodexTrimSlots(out) : out, removed };
}

function runPruneStale(): void {
  const settingsPath = process.env.GSTACK_SETTINGS_PATH ?? "";
  const root = (process.env.GSTACK_REPOINT_ROOT || "").replace(/\/+$/, "");
  const all = process.env.GSTACK_PRUNE_ALL === "1";
  const ptOptout = process.env.GSTACK_PT_OPTOUT === "1";
  const PT_SOURCES: Record<string, boolean> = { "plan-tune-cathedral": true, "auq-error-fallback": true };
  // Sources a sweep must leave alone (e.g. `setup --no-team` excludes verify-gate).
  const sweepExclude: Record<string, boolean> = {};
  (process.env.GSTACK_SWEEP_EXCLUDE_SOURCES || "").split(",").forEach((sName) => {
    if (sName.trim()) sweepExclude[sName.trim()] = true;
  });

  const loaded = gsLoadSettings(settingsPath);
  const settings = loaded.settings;
  const before = JSON.stringify(settings, null, 2);
  let removed = 0;
  let repointed = 0;

  if (settings.hooks) {
    for (const event of Object.keys(settings.hooks)) {
      const rebuilt: HookGroup[] = [];
      for (const entry of settings.hooks[event]) {
        if (!Array.isArray(entry.hooks)) { rebuilt.push(entry); continue; }
        const matcher = entry.matcher || "";
        const wasSingle = entry.hooks.length === 1;
        const remain: HookItem[] = [];
        const seenInEntry = new Set<string>();
        if (entry.hooks.length === 0) {
          if (all && entry._gstack_source && !sweepExclude[entry._gstack_source]) { removed++; continue; }
          rebuilt.push(entry);
          continue;
        }
        for (const h of entry.hooks) {
          const cmdRaw = h && h.command;
          const row = cmdRaw ? gsOwnedRow(cmdRaw, event, matcher) : null;
          const stray = !row && !!cmdRaw && !!entry._gstack_source && wasSingle;
          if (!row && !stray) { remain.push(h); continue; }
          if (all) {
            if ((row && sweepExclude[row.source]) || (!row && entry._gstack_source && sweepExclude[entry._gstack_source])) {
              remain.push(h);
              continue;
            }
            removed++;
            continue;
          }
          if (row && root && !(ptOptout && PT_SOURCES[row.source])) {
            const target = root + "/" + row.relpath;
            if (gsIsAlive(target)) {
              const newCmd = gsQuoteCmd(target, gsHadBashPrefix(cmdRaw), gsHadUnsetBashEnv(cmdRaw));
              if (h.command !== newCmd) {
                if (GS_CODEX && (h.commandWindows !== undefined || h.command_windows !== undefined)) {
                  if (gsIsAlive(cmdRaw)) {
                    throw Object.assign(
                      new Error("prune-stale: cannot repoint live Codex hook carrying commandWindows (" + event + " " + row.source + ") without regenerating its Windows launcher; re-run ./setup"),
                      { gstackUnreadableSettings: true },
                    );
                  }
                  delete h.commandWindows;
                  delete h.command_windows;
                }
                h.command = newCmd;
                repointed++;
              }
              if (seenInEntry.has(newCmd)) { removed++; continue; }
              seenInEntry.add(newCmd);
              if (wasSingle) gsTag(entry, row.source);
              remain.push(h);
              continue;
            }
          }
          if (gsIsAlive(cmdRaw)) remain.push(h); else removed++;
        }
        if (remain.length === 0) { if (GS_CODEX) rebuilt.push(gsCodexSlot()); continue; }
        entry.hooks = remain;
        if (entry._gstack_source && entry.hooks.length > 0
            && !entry.hooks.every((h) => h && h.command && gsOwnedRow(h.command, event, matcher))
            && !(entry.hooks.length === 1 && wasSingle)) {
          delete entry._gstack_source;
        }
        rebuilt.push(entry);
      }
      const deduped = collapseOwnedDuplicates(rebuilt, event);
      removed += deduped.removed;
      settings.hooks[event] = deduped.entries;
      if (deduped.entries.length === 0) delete settings.hooks[event];
    }
    if (settings.hooks && Object.keys(settings.hooks).length === 0) delete settings.hooks;
  }

  gsWriteIfChanged(settingsPath, before, settings, loaded.existed);
  console.log("OK: removed " + removed + " gstack hook entries (repointed " + repointed + ")");
}

function runRollback(): void {
  const target = process.env.GSTACK_SETTINGS_PATH ?? "";
  const backup = process.env.GSTACK_RESTORE_PATH ?? "";
  const tmp = process.env.GSTACK_TMP_PATH ?? "";
  gsAssertSettingsTarget(target);
  setLoadedIdentity(gsSettingsIdentity(target));
  if (GS_CODEX) {
    // Restoring a backup Codex would skip switches off every hook in the
    // file, the user ones too, so the backup passes the same schema check
    // as any write before it replaces the live file.
    let problem: string | null;
    try {
      problem = gsCodexProblem(JSON.parse(fs.readFileSync(backup, "utf8")));
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      problem = "it is not valid JSON (" + msg + ")";
    }
    if (problem) {
      throw Object.assign(
        new Error("left " + target + " unchanged: the backup " + backup + " does not match the Codex hooks.json schema (" + problem + "), and Codex would skip that whole file"),
        { gstackUnreadableSettings: true },
      );
    }
  }
  try {
    fs.copyFileSync(backup, tmp, fs.constants.COPYFILE_EXCL);
    gsAssertSettingsUnchanged(target);
    fs.renameSync(tmp, target);
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch (err: unknown) {
      const e = err as NodeJS.ErrnoException | null;
      if (!e || e.code !== "ENOENT") throw err;
    }
  }
}

function runListItems(): void {
  const event = process.env.GSTACK_LI_EVENT ?? "";
  const ownedBy = process.env.GSTACK_LI_OWNED_BY || "";
  const reSrc = process.env.GSTACK_LI_CMD_RE || "";
  let re: RegExp | null = null;
  if (reSrc) {
    try {
      re = new RegExp(reSrc);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write("list-items: invalid --command-regex (" + msg + ")\n");
      process.exit(1);
    }
  }
  const loaded = gsLoadSettings(process.env.GSTACK_SETTINGS_PATH ?? "");
  const hooks = loaded.settings.hooks || {};
  const entries = hooks[event];
  if (entries === undefined || entries === null) process.exit(0);
  if (!Array.isArray(entries)) throw new Error("hooks." + event + " is not an array");
  for (const entry of entries) {
    if (!entry || !Array.isArray(entry.hooks)) continue;
    for (const h of entry.hooks) {
      const cmd = (h && typeof h.command === "string") ? h.command : "";
      if (!cmd) continue;
      const row = gsOwnedRow(cmd, event, entry.matcher || "");
      if (ownedBy && (!row || row.source !== ownedBy)) continue;
      // Alone, the regex only ever sees items no table row owns (the
      // vendor-own probe). Combined with --owned-by it narrows THAT set.
      if (re && !ownedBy && row) continue;
      if (re && !re.test(cmd)) continue;
      console.log(JSON.stringify(cmd));
    }
  }
}

function runTrustStatus(): void {
  const loaded = gsLoadSettings(process.env.GSTACK_SETTINGS_PATH ?? "");
  const codexCfg = gsResolveCallerPath(process.env.GSTACK_CODEX_CONFIG ?? "");
  let state: Record<string, { enabled?: boolean; trusted_hash?: unknown }> = {};
  try {
    const cfg = Bun.TOML.parse(fs.readFileSync(codexCfg, "utf8")) as {
      hooks?: { state?: Record<string, { enabled?: boolean; trusted_hash?: unknown }> };
    };
    state = (cfg && cfg.hooks && cfg.hooks.state) || {};
  } catch (err: unknown) {
    const e = err as NodeJS.ErrnoException | null;
    if (!e || e.code !== "ENOENT") {
      throw Object.assign(
        new Error(codexCfg + " does not parse (" + (e && e.message) + ")"),
        { gstackUnreadableSettings: true },
      );
    }
  }
  const label = (ev: string) => ev.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();
  // Codex 0.170 keys trust by the hooks.json path inside its home, never by
  // where a symlinked hooks.json points: a CODEX_HOME that is set is
  // canonicalized (utils/home-dir find_codex_home), the default
  // $HOME/.codex is used as written.
  const input = path.resolve(gsCallerCwd(), gsWinPath(process.env.GSTACK_CODEX_HOOKS_INPUT ?? ""));
  const keyFile = process.env.CODEX_HOME ? path.join(fs.realpathSync(path.dirname(input)), path.basename(input)) : input;
  const hooks = loaded.settings.hooks || {};
  for (const ev of Object.keys(hooks)) {
    hooks[ev].forEach((g, gi) => (g.hooks || []).forEach((h, hi) => {
      const row = h && h.type === "command" ? gsOwnedRow(h.command, ev, g.matcher || "") : null;
      if (!row) return;
      const entry = state[keyFile + ":" + label(ev) + ":" + gi + ":" + hi];
      const st = entry && entry.enabled === false ? "disabled" : entry && typeof entry.trusted_hash === "string" ? "trusted" : "untrusted";
      console.log(row.source + "\t" + ev + "\t" + st);
    }));
  }
}

function runListSources(): void {
  let settings: SettingsDoc = {};
  try {
    settings = JSON.parse(fs.readFileSync(process.env.GSTACK_SETTINGS_PATH ?? "", "utf8")) as SettingsDoc;
  } catch (err: unknown) {
    // Read-only surface: report loudly (setup guards read this output and
    // must not mistake corrupt-file for no-hooks) but exit 0.
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write("gstack-settings-hook: settings.json unparseable (" + msg + ") -- fix or rollback\n");
    process.exit(0);
  }
  const hooks = settings.hooks || {};
  let any = false;
  for (const event of Object.keys(hooks)) {
    for (const entry of hooks[event]) {
      if (entry._gstack_source) {
        any = true;
        console.log(event + "\t" + entry._gstack_source + "\t" + (entry.matcher || "(no matcher)"));
      }
    }
  }
  if (!any) console.log("(no gstack-tagged hooks)");
}

const action = process.argv[2] ?? "";
gsMain(() => {
  switch (action) {
    case "resolve-path": return runResolvePath();
    case "add": return runAdd();
    case "remove": return runRemove();
    case "add-event": return runAddEvent();
    case "remove-source": return runRemoveSource();
    case "prune-stale": return runPruneStale();
    case "rollback": return runRollback();
    case "list-items": return runListItems();
    case "trust-status": return runTrustStatus();
    case "list-sources": return runListSources();
    default:
      throw new Error("unknown runner action: " + action);
  }
});
