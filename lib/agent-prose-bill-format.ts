/**
 * Plain-text, Markdown, and issue-draft renderers for bin/gstack-prose-bill.
 * Zero third-party dependencies, strictly read-only formatting.
 */
import type { BloatFinding } from "./agent-prose-bill-checks";
import { ALL_TIERS } from "./agent-prose-bill-diff";
import type { ProseBillReport } from "./agent-prose-bill";

export const PROSE_BILL_USAGE = [
  "Usage: gstack-prose-bill [options] [repo-dir]",
  "",
  "Measure a repository's agent instruction prose footprint across load tiers",
  "(always-on, scoped, on-demand, optional reference-doc), detect static bloat,",
  "and enforce always-on token or byte budgets in CI.",
  "",
  "Options:",
  "  --repo <dir>         Target repository directory (default: current working directory)",
  "  --include-docs       Also bill docs/adr/**, docs/architecture/**, and root-linked specs as reference-doc",
  "  --json               Output machine-readable JSON",
  "  --markdown           Output Markdown summary tables",
  "  --budget <tokens>    Exit 1 if always-on estimated tokens exceed <tokens> (or scan is truncated)",
  "  --budget-bytes <n>   Exit 1 if always-on bytes exceed <n> (or scan is truncated)",
  "  --diff <base-ref>    Compare live working tree against a tracked git ref (offline, read-only)",
  "  --gate               Exit 1 if any unbacked prose-only invariant (W102) is found (or scan is truncated)",
  "  --issue-drafts       Append ready-to-file Markdown issue drafts for unbacked prose-only invariants",
  "  --no-invariants      Skip the advisory prose-only-invariant check pass",
  "  -h, --help           Show this help text",
  "",
  "Exit codes:",
  "  0  Report generated (and within budget / --gate when configured)",
  "  1  Always-on prose exceeded budget, --gate found unbacked invariants, scan truncated under gate/budget, or --diff failed",
  "  2  Usage error (invalid flag, non-integer budget, or missing/non-directory repo path)",
].join("\n");

function fmtSigned(n: number): string {
  return n > 0 ? `+${n}` : String(n);
}

function fmtBytes(n: number): string {
  return n >= 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n} B`;
}

/** Render a ready-to-file plain-English Markdown issue checklist for unbacked prose invariants. */
export function renderInvariantIssueDrafts(findings: BloatFinding[]): string {
  const invariants = findings.filter((f) => f.code === "PROSE_ONLY_INVARIANT");
  if (invariants.length === 0) return "";
  const lines: string[] = [
    `## Unbacked Prose-Only Invariants — Issue Drafts (${invariants.length})`,
    "",
    "Each item below states a concrete mechanical rule in agent prose with no verified backing hook, test, lint rule, or CI check. File an issue to add the check, then shorten the prose to a pointer.",
    "",
  ];
  for (let i = 0; i < invariants.length; i++) {
    const f = invariants[i]!;
    const editLoc = f.sourceFile
      ? `${f.sourceFile}${f.sourceLine ? `:${f.sourceLine}` : ""}`
      : `${f.file}${f.line ? `:${f.line}` : ""}`;
    const tokens = f.mechanicalTokens?.length
      ? " " + f.mechanicalTokens.slice(0, 4).map((t) => `\`${t}\``).join(", ")
      : "";
    lines.push(
      `### ${i + 1}. Enforce ${f.category ?? "mechanical"} rule from ${editLoc}`,
      `- **Source:** \`${editLoc}\`${f.sourceFile ? ` (rendered in \`${f.file}:${f.line ?? 1}\`)` : ""}`,
      `- **Rule:** ${f.excerpt ?? f.message}`,
      `- **Tokens:**${tokens || " (see rule)"}`,
      `- **Recommended enforcement:** ${f.recommendedMechanism ?? "unit-test-ratchet"} — ${f.suggestion}`,
      "",
    );
  }
  return lines.join("\n");
}

/** Render a concise plain-text report suitable for terminals and CI logs. */
export function renderProseBillText(report: ProseBillReport, opts: { issueDrafts?: boolean } = {}): string {
  const lines: string[] = [
    `Agent Prose Bill — ${report.repo}`,
    `Estimate: bytes / ${report.tokenDivisor} (±${report.tokenEstimateErrorPct}% worst single file; bytes are exact)` +
      (report.includeDocs ? " · --include-docs enabled" : ""),
    "",
    "Tier            Files   Lines      Bytes  Est.Tok   10-turn   25-turn",
    "--------------  -----  ------  ---------  -------  --------  --------",
  ];
  for (const tier of ALL_TIERS) {
    if (tier === "reference-doc" && !report.includeDocs && report.tiers[tier].files === 0) continue;
    const t = report.tiers[tier];
    lines.push(
      `${tier.padEnd(14)}  ${String(t.files).padStart(5)}  ${String(t.lines).padStart(6)}  ${fmtBytes(t.bytes).padStart(9)}  ${String(t.tokens).padStart(7)}  ${String(t.reRead10).padStart(8)}  ${String(t.reRead25).padStart(8)}`,
    );
  }
  const tot = report.totals;
  lines.push(
    "--------------  -----  ------  ---------  -------  --------  --------",
    `${"total".padEnd(14)}  ${String(tot.files).padStart(5)}  ${String(tot.lines).padStart(6)}  ${fmtBytes(tot.bytes).padStart(9)}  ${String(tot.tokens).padStart(7)}  ${String(tot.reRead10).padStart(8)}  ${String(tot.reRead25).padStart(8)}`,
  );

  if (report.files.length > 0) {
    lines.push("", "Files (sorted by tokens desc):");
    const sorted = [...report.files].sort((a, b) => b.tokens - a.tokens || a.path.localeCompare(b.path));
    for (const f of sorted.slice(0, 25)) {
      const note = f.symlinkTarget
        ? ` [symlink -> ${f.symlinkTarget}${f.deduplicated ? ", deduped" : ""}]`
        : f.exemptFromSingleTaskAblation
          ? " [on-demand]"
          : "";
      lines.push(`  [${f.tier.padEnd(13)}] ${f.path} — ${fmtBytes(f.bytes)}, ${f.lines}L, ~${f.tokens} tok${note}`);
    }
    if (sorted.length > 25) lines.push(`  … and ${sorted.length - 25} more files (use --json for full list)`);
  }

  const bloatFindings = report.findings.filter((f) => f.code !== "PROSE_ONLY_INVARIANT");
  const invariantFindings = report.findings.filter((f) => f.code === "PROSE_ONLY_INVARIANT");

  if (bloatFindings.length > 0) {
    lines.push("", `Static bloat findings (${bloatFindings.length}):`);
    for (const f of bloatFindings) {
      lines.push(`  [${f.code}] ${f.message}`, `    fix: ${f.suggestion}`);
    }
  } else {
    lines.push("", "Static bloat findings: none");
  }

  if (invariantFindings.length > 0) {
    lines.push("", `Advisory prose-only invariants — W102 (${invariantFindings.length}):`);
    for (const f of invariantFindings) {
      lines.push(`  [${f.code}] ${f.message}`, `    fix: ${f.suggestion}`);
    }
  }

  if (report.warnings.length > 0) {
    lines.push("", `Warnings (${report.warnings.length}):`);
    for (const w of report.warnings) lines.push(`  - ${w}`);
  }

  if (report.diff) {
    lines.push("", `Diff vs ${report.diff.baseRef} (${report.diff.baseSha.slice(0, 8)}):`);
    for (const tier of ALL_TIERS) {
      const d = report.diff.tiers[tier];
      if (d.baseFiles === 0 && d.headFiles === 0) continue;
      lines.push(
        `  ${tier.padEnd(14)} ${fmtSigned(d.deltaBytes)} B (${fmtSigned(d.deltaTokens)} tok, ${fmtSigned(d.deltaFiles)} files)`,
      );
    }
    for (const row of report.diff.files.slice(0, 15)) {
      lines.push(`  ${row.status.padEnd(8)} [${row.tier}] ${row.path} (${fmtSigned(row.deltaBytes)} B, ${fmtSigned(row.deltaTokens)} tok)`);
    }
  }

  if (report.budget) {
    lines.push("");
    if (report.budget.passed) {
      lines.push(`Budget: PASS (always-on ${report.budget.actualTokens} tok / ${report.budget.actualBytes} B)`);
    } else {
      lines.push("Budget: FAIL", ...report.budget.violations.map((v) => `  - ${v}`));
    }
  }
  if (report.invariantGate) {
    lines.push("");
    if (report.invariantGate.passed) {
      lines.push("Invariant gate: PASS (0 unbacked prose-only invariants)");
    } else {
      lines.push("Invariant gate: FAIL", ...report.invariantGate.violations.map((v) => `  - ${v}`));
    }
  }

  let out = lines.join("\n") + "\n";
  if (opts.issueDrafts && invariantFindings.length > 0) {
    out += "\n" + renderInvariantIssueDrafts(report.findings);
  }
  return out;
}

/** Render Markdown summary tables suitable for PR comments or docs. */
export function renderProseBillMarkdown(report: ProseBillReport, opts: { issueDrafts?: boolean } = {}): string {
  const lines: string[] = [
    "## Agent Prose Bill",
    "",
    "| Tier | Files | Lines | Bytes | Est. tokens | 10-turn re-read | 25-turn re-read |",
    "|---|---:|---:|---:|---:|---:|---:|",
  ];
  for (const tier of ALL_TIERS) {
    if (tier === "reference-doc" && !report.includeDocs && report.tiers[tier].files === 0) continue;
    const t = report.tiers[tier];
    lines.push(`| \`${tier}\` | ${t.files} | ${t.lines} | ${fmtBytes(t.bytes)} | ~${t.tokens} | ~${t.reRead10} | ~${t.reRead25} |`);
  }
  const tot = report.totals;
  lines.push(`| **Total** | **${tot.files}** | **${tot.lines}** | **${fmtBytes(tot.bytes)}** | **~${tot.tokens}** | **~${tot.reRead10}** | **~${tot.reRead25}** |`);

  const bloatFindings = report.findings.filter((f) => f.code !== "PROSE_ONLY_INVARIANT");
  const invariantFindings = report.findings.filter((f) => f.code === "PROSE_ONLY_INVARIANT");

  if (bloatFindings.length > 0) {
    lines.push("", `### Static bloat findings (${bloatFindings.length})`, "");
    for (const f of bloatFindings) {
      lines.push(`- **\`${f.code}\`**: ${f.message} *Fix:* ${f.suggestion}`);
    }
  }
  if (invariantFindings.length > 0) {
    lines.push("", `### Advisory prose-only invariants — W102 (${invariantFindings.length})`, "");
    for (const f of invariantFindings) {
      lines.push(`- **\`${f.code}\`** (${f.category ?? "mechanical"}): ${f.message} *Fix:* ${f.suggestion}`);
    }
  }
  if (report.warnings.length > 0) {
    lines.push("", `### Warnings (${report.warnings.length})`, "");
    for (const w of report.warnings) lines.push(`- ${w}`);
  }
  if (report.diff) {
    lines.push("", `### Diff vs \`${report.diff.baseRef}\` (\`${report.diff.baseSha.slice(0, 8)}\`)`, "");
    lines.push("| Tier | Base | Head | Delta bytes | Delta tokens |");
    lines.push("|---|---:|---:|---:|---:|");
    for (const tier of ALL_TIERS) {
      const d = report.diff.tiers[tier];
      if (d.baseFiles === 0 && d.headFiles === 0) continue;
      lines.push(`| \`${tier}\` | ~${d.baseTokens} tok | ~${d.headTokens} tok | ${fmtSigned(d.deltaBytes)} B | ${fmtSigned(d.deltaTokens)} tok |`);
    }
  }
  if (report.budget) {
    lines.push("", report.budget.passed ? "**Budget:** PASS" : `**Budget:** FAIL — ${report.budget.violations.join("; ")}`);
  }
  if (report.invariantGate) {
    lines.push(
      "",
      report.invariantGate.passed
        ? "**Invariant gate:** PASS"
        : `**Invariant gate:** FAIL — ${report.invariantGate.violations.join("; ")}`,
    );
  }

  let out = lines.join("\n") + "\n";
  if (opts.issueDrafts && invariantFindings.length > 0) {
    out += "\n" + renderInvariantIssueDrafts(report.findings);
  }
  return out;
}
