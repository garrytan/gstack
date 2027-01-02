import { type TemplateContext } from './types';
import { binaryAssignment } from './runtime-root';

/**
 * {{MAKE_PDF_SETUP}} — emits the readiness check that resolves $P to the
 * make-pdf binary (make-pdf/dist/pdf) and verifies it can actually launch via
 * `--version` (#5507). Mirrors generateDesignSetup: the assignment comes from
 * binaryAssignment(ctx, 'make-pdf'), the same resolver the runtime prelude
 * puts into every later block that uses $P on env-var hosts, so readiness and
 * use always name the same binary.
 *
 * Unlike checking `[ -x "$P" ]` alone, probing `--version` ensures a
 * bun-shebang script or wrapper fails preflight cleanly when `bun` is missing
 * on PATH while a standalone compiled binary still reports MAKE_PDF_READY
 * without `bun` on PATH. Never cached across invocations so PATH changes are
 * observed immediately.
 *
 * Resolution order: MAKE_PDF_BIN (contributor dev builds), then the
 * repo-local install, then the global install (env-var hosts: $GSTACK_ROOT,
 * which the prelude resolves repo-local first).
 */
export function generateMakePdfSetup(ctx: TemplateContext): string {
  return `## MAKE-PDF SETUP (run this check BEFORE any make-pdf command)

\`\`\`bash
${binaryAssignment(ctx, 'make-pdf')}
_LOG=$(mktemp)
_pt() { if command -v gtimeout >/dev/null 2>&1; then gtimeout 10 "$@"; elif command -v timeout >/dev/null 2>&1; then timeout 10 "$@"; elif command -v perl >/dev/null 2>&1; then perl -e 'no warnings "exec";alarm(shift);exec(@ARGV);print STDERR "$!\\n";exit($!{ENOENT}?127:126)' 10 "$@"; else "$@"; fi; }
_RC=0; _ERR=""; _D=""; _F="run './setup' in the gstack repo to build the standalone binary"
if [ ! -x "$P" ] || [ -d "$P" ]; then _RC=missing
else
  _ERR=$(_pt "$P" --version </dev/null 2>&1) || _RC=$?
  if [ "$_RC" -ne 0 ]; then
    while IFS= read -r _l; do _l=\${_l%$'\\r'}; case "$_l" in (*[![:space:]]*) _D="\${_l:0:200}"; break ;; esac; done <<< "$_ERR"
  fi
fi
case "$_RC" in
  0) echo "MAKE_PDF_READY: $P"; alias _p_="$P"; export P ;;
  missing) echo "MAKE_PDF_NOT_AVAILABLE: $P is not built or not executable ($_F)" ;;
  124|142) echo "MAKE_PDF_NOT_AVAILABLE: $P --version timed out after 10s\${_D:+ ($_D)} ($_F)" ;;
  127) echo "MAKE_PDF_NOT_AVAILABLE: $P cannot launch (exit 127\${_D:+: $_D}); ensure its interpreter (such as bun) is on PATH or $_F" ;;
  126) echo "MAKE_PDF_NOT_AVAILABLE: $P cannot launch (exit 126\${_D:+: $_D}); check permissions or application-control policy, or $_F" ;;
  137) echo "MAKE_PDF_NOT_AVAILABLE: $P --version exited 137 (killed at launch; on macOS usually an invalid code signature; $_F)" ;;
  *) echo "MAKE_PDF_NOT_AVAILABLE: $P --version exited $_RC\${_D:+ ($_D)} ($_F)" ;;
esac
\`\`\`

When \`MAKE_PDF_NOT_AVAILABLE\` is printed, stop before running \`generate\` or
\`preview\`, report the printed reason to the user, and have them put the
missing interpreter (such as \`bun\`) on \`PATH\` or run \`./setup\` from the
gstack repo to build the standalone binary, then retry.

If \`MAKE_PDF_READY\` is printed: \`$P\` is the binary path for the rest of
the skill. Use \`$P\` (not an explicit path) so the skill body stays portable.

Core commands:
- \`"$P" generate <input.md> [output.pdf]\` — render markdown to PDF (80% use case)
- \`"$P" generate --cover --toc essay.md out.pdf\` — full publication layout
- \`"$P" generate --watermark DRAFT memo.md draft.pdf\` — diagonal DRAFT watermark
- \`"$P" preview <input.md>\` — render HTML and open in browser (fast iteration)
- \`"$P" setup\` — verify the browser (Aside, or gstack's own headless fallback) + pdftotext and run a smoke test
- \`"$P" --help\` — full flag reference

Output contract:
- \`stdout\`: ONLY the output path on success. One line.
- \`stderr\`: progress (\`Rendering HTML... Generating PDF...\`) unless \`--quiet\`.
- Exit 0 success / 1 bad args / 2 render error / 3 TOC page numbers failed / 4 no browser available (open the Aside app, or run \`./setup\` to build gstack's own browser).

PDFs print through Aside when it is running and through gstack's own headless browser otherwise; the stderr progress line says which (\`Rendering PDF through Aside\` / \`through gstack's browser\`).`;
}
