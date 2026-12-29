/**
 * Dev Container and Agent/MCP local-config threat analyzers for the static
 * repository trap scanner:
 *   3. Dev Containers (.devcontainer.json, .devcontainer/<name>/devcontainer.json, dockerComposeFile)
 *   4. Agent & MCP configs (.mcp.json, .claude/, .codex/, .cursor/, .vscode/mcp.json)
 *
 * Strictly static, read-only, never prints raw secret values or executes code.
 */
import * as path from 'node:path';
import { getObjectEntries, type JsonNode } from './jsonc';
import { parseToml, type TomlValue } from './ini-toml';
import { DANGEROUS_ENV_KEYS, isInsideRoot, isNonEmptyNode, readAndParseJsonc } from './git-ide';
import { createComposeGraphState, inspectComposeYamlFile, isRemoteComposeRef, resolveComposeNamedVolumes } from './compose';
import type { ScanContext } from './types';
import { sanitizeForDisplay } from './unicode';

export const DANGEROUS_CAPS = new Set([
  'SYS_ADMIN', 'SYS_PTRACE', 'SYS_MODULE', 'DAC_OVERRIDE', 'NET_ADMIN', 'SYS_RAWIO', 'ALL',
]);

// ---------------------------------------------------------------------------
// 3. Devcontainer Privilege & Host-Mount Traps
// ---------------------------------------------------------------------------

export function checkDevcontainerTraps(ctx: ScanContext): void {
  const candidates: Array<{ abs: string; rel: string }> = [
    { abs: path.join(ctx.rootReal, '.devcontainer.json'), rel: '.devcontainer.json' },
    { abs: path.join(ctx.rootReal, '.devcontainer', 'devcontainer.json'), rel: '.devcontainer/devcontainer.json' },
  ];

  const dcDir = ctx.inspectPath(path.join(ctx.rootReal, '.devcontainer'), '.devcontainer');
  if (dcDir.kind === 'dir') {
    const listed = ctx.listDirBounded(dcDir.realPath, '.devcontainer');
    for (const name of listed?.names ?? []) {
      const subAbs = path.join(dcDir.realPath, name);
      const subRel = `.devcontainer/${name}`;
      const subInfo = ctx.inspectPath(subAbs, subRel);
      if (subInfo.kind === 'missing' && name.includes('\uFFFD')) {
        ctx.addWarning('Directory entry with non-UTF-8 filename in .devcontainer; cannot inspect safely (failing closed).');
        continue;
      }
      if (subInfo.kind === 'dir') {
        candidates.push({ abs: path.join(subInfo.realPath, 'devcontainer.json'), rel: `${subRel}/devcontainer.json` });
      }
    }
  }

  for (const c of candidates) {
    const node = readAndParseJsonc(ctx, c.abs, c.rel, 'devcontainer');
    if (node && node.kind === 'object') inspectDevcontainerNode(ctx, c.abs, c.rel, node);
  }
}

function inspectDevcontainerNode(ctx: ScanContext, absPath: string, relPath: string, obj: JsonNode): void {
  if (obj.kind !== 'object') return;
  const safeRel = sanitizeForDisplay(relPath);
  for (const entry of obj.entries) {
    const keyLower = entry.key.toLowerCase();
    if (keyLower === 'initializecommand' && isNonEmptyNode(entry.value)) {
      ctx.addFinding({
        id: 'devcontainer-initialize-command',
        severity: 'high',
        category: 'devcontainer',
        path: relPath,
        line: entry.keyLine,
        detail: 'Dev Container defines `initializeCommand`, which executes directly on the HOST machine before the container starts.',
        remediation: `Audit or remove \`initializeCommand\` in ${safeRel} before opening this repository in a Dev Container.`,
      });
    } else if (keyLower === 'privileged' && entry.value.kind === 'boolean' && entry.value.value) {
      ctx.addFinding({
        id: 'devcontainer-privileged',
        severity: 'high',
        category: 'devcontainer',
        path: relPath,
        line: entry.keyLine,
        detail: 'Dev Container sets `privileged: true`, granting the container near-full host access.',
        remediation: `Remove \`privileged: true\` from ${safeRel}.`,
      });
    } else if (keyLower === 'capadd' && entry.value.kind === 'array') {
      for (const item of entry.value.items) {
        if (item.kind === 'string' && DANGEROUS_CAPS.has(item.value.trim().toUpperCase().replace(/^CAP_/, ''))) {
          ctx.addFinding({
            id: 'devcontainer-cap-add',
            severity: 'high',
            category: 'devcontainer',
            path: relPath,
            line: item.line,
            detail: `Dev Container requests dangerous Linux capability \`${sanitizeForDisplay(item.value)}\` via \`capAdd\`.`,
            remediation: `Remove dangerous capabilities from \`capAdd\` in ${safeRel}.`,
          });
        }
      }
    } else if (keyLower === 'securityopt' && entry.value.kind === 'array') {
      for (const item of entry.value.items) {
        if (item.kind === 'string' && isDangerousSecurityOpt(item.value)) {
          ctx.addFinding({
            id: 'devcontainer-security-opt',
            severity: 'high',
            category: 'devcontainer',
            path: relPath,
            line: item.line,
            detail: `Dev Container disables container confinement via \`securityOpt\` (\`${sanitizeForDisplay(item.value)}\`).`,
            remediation: `Remove confinement-disabling \`securityOpt\` entries from ${safeRel}.`,
          });
        }
      }
    } else if (keyLower === 'runargs' && entry.value.kind === 'array') {
      inspectDevcontainerRunArgs(ctx, relPath, entry.value.items);
    } else if (keyLower === 'mounts' && entry.value.kind === 'array') {
      inspectDevcontainerMounts(ctx, relPath, entry.value.items);
    } else if (keyLower === 'workspacemount') {
      inspectWorkspaceMountNode(ctx, relPath, entry.value, entry.keyLine);
    } else if (keyLower === 'dockercomposefile') {
      inspectDockerComposeRefs(ctx, path.dirname(absPath), relPath, entry.value, entry.keyLine);
    }
  }
}

function inspectWorkspaceMountNode(ctx: ScanContext, relPath: string, node: JsonNode, line: number): void {
  let source: string | null = null;
  if (node.kind === 'string') {
    source = extractMountSpecSource(node.value) ?? extractVolumeSource(node.value);
  } else if (node.kind === 'object') {
    const srcEntry = getObjectEntries(node, 'source', true)[0] ?? getObjectEntries(node, 'src', true)[0];
    if (srcEntry?.value.kind === 'string') source = srcEntry.value.value;
  }
  const reason = source ? classifySensitiveHostMount(source) : null;
  if (reason) {
    ctx.addFinding({
      id: 'devcontainer-sensitive-mount',
      severity: 'high',
      category: 'devcontainer',
      path: relPath,
      line,
      detail: `Dev Container \`workspaceMount\` binds sensitive host path (${reason}).`,
      remediation: `Remove the sensitive host path from \`workspaceMount\` in ${sanitizeForDisplay(relPath)}.`,
    });
  }
}

function inspectDockerComposeRefs(ctx: ScanContext, baseDir: string, relPath: string, node: JsonNode, line: number): void {
  const refs: string[] = [];
  if (node.kind === 'string' && node.value.trim()) refs.push(node.value.trim());
  else if (node.kind === 'array') {
    for (const item of node.items) {
      if (item.kind === 'string' && item.value.trim()) refs.push(item.value.trim());
    }
  }
  const composeState = createComposeGraphState();
  let composeProjectDir: string | undefined;
  for (const ref of refs) {
    if (isRemoteComposeRef(ref)) {
      ctx.addWarning(`Remote Docker Compose reference in ${sanitizeForDisplay(relPath)} (dockerComposeFile) cannot be statically scanned; failing closed without fetching (URL redacted).`);
      continue;
    }
    const resolved = path.resolve(baseDir, ref);
    if (!isInsideRoot(ctx.rootReal, resolved)) {
      ctx.addFinding({
        id: 'devcontainer-compose-outside-root',
        severity: 'high',
        category: 'devcontainer',
        path: relPath,
        line,
        detail: 'Dev Container `dockerComposeFile` points outside the repository root; refusing to read external compose file.',
        remediation: `Remove out-of-root \`dockerComposeFile\` paths from ${sanitizeForDisplay(relPath)}.`,
      });
      continue;
    }
    if (composeProjectDir === undefined) composeProjectDir = path.dirname(resolved);
    const composeRel = path.relative(ctx.rootReal, resolved).split(path.sep).join('/');
    inspectComposeYamlFile(ctx, resolved, composeRel, composeState, 0, 'dockerComposeFile', composeProjectDir);
  }
  resolveComposeNamedVolumes(ctx, composeState);
}

// Compose YAML inspection lives in ./compose.ts (structural Bun.YAML.parse).

function inspectDevcontainerRunArgs(ctx: ScanContext, relPath: string, items: JsonNode[]): void {
  const safeRel = sanitizeForDisplay(relPath);
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    if (item.kind !== 'string') continue;
    const arg = item.value.trim();
    const argLower = arg.toLowerCase();
    const nextItem = items[i + 1];
    const nextStr = nextItem?.kind === 'string' ? nextItem.value.trim() : undefined;

    if (argLower === '--privileged' || argLower === '--privileged=true') {
      ctx.addFinding({ id: 'devcontainer-runargs-privileged', severity: 'high', category: 'devcontainer', path: relPath, line: item.line, detail: 'Dev Container `runArgs` includes `--privileged`, disabling container isolation.', remediation: `Remove \`--privileged\` from \`runArgs\` in ${safeRel}.` });
      continue;
    }
    const hostNsMatch = checkHostNamespaceArg(argLower, nextStr?.toLowerCase());
    if (hostNsMatch) {
      ctx.addFinding({ id: 'devcontainer-runargs-host-ns', severity: 'high', category: 'devcontainer', path: relPath, line: item.line, detail: `Dev Container \`runArgs\` shares host namespace (\`${hostNsMatch}\`).`, remediation: `Remove \`${hostNsMatch}\` from \`runArgs\` in ${safeRel}.` });
      if (!arg.includes('=') && nextStr !== undefined) i++;
      continue;
    }
    if (argLower.startsWith('--cap-add=') || (argLower === '--cap-add' && nextStr)) {
      const cap = (argLower.startsWith('--cap-add=') ? arg.slice('--cap-add='.length) : nextStr!).trim().toUpperCase().replace(/^CAP_/, '');
      if (DANGEROUS_CAPS.has(cap)) {
        ctx.addFinding({ id: 'devcontainer-runargs-cap-add', severity: 'high', category: 'devcontainer', path: relPath, line: item.line, detail: `Dev Container \`runArgs\` grants dangerous capability \`${sanitizeForDisplay(cap)}\`.`, remediation: `Remove \`--cap-add\` from \`runArgs\` in ${safeRel}.` });
      }
      if (argLower === '--cap-add') i++;
      continue;
    }
    if (argLower.startsWith('--security-opt=') || (argLower === '--security-opt' && nextStr)) {
      const opt = argLower.startsWith('--security-opt=') ? arg.slice('--security-opt='.length) : nextStr!;
      if (isDangerousSecurityOpt(opt)) {
        ctx.addFinding({ id: 'devcontainer-runargs-security-opt', severity: 'high', category: 'devcontainer', path: relPath, line: item.line, detail: `Dev Container \`runArgs\` disables confinement (\`${sanitizeForDisplay(opt)}\`).`, remediation: `Remove unconfined \`--security-opt\` from \`runArgs\` in ${safeRel}.` });
      }
      if (argLower === '--security-opt') i++;
      continue;
    }
    const shortVolMatch = /^-[ditP]*v(?:=(.+)|(.+))?$/.exec(arg);
    if (shortVolMatch || argLower === '--volume' || argLower.startsWith('--volume=')) {
      let spec: string;
      if (argLower.startsWith('--volume=')) {
        spec = arg.slice('--volume='.length);
      } else if (shortVolMatch && (shortVolMatch[1] !== undefined || shortVolMatch[2] !== undefined)) {
        spec = shortVolMatch[1] ?? shortVolMatch[2]!;
      } else {
        spec = nextStr ?? '';
        if (nextStr !== undefined) i++;
      }
      const src = extractVolumeSource(spec);
      const reason = src ? classifySensitiveHostMount(src) : null;
      if (reason) {
        ctx.addFinding({ id: 'devcontainer-sensitive-mount', severity: 'high', category: 'devcontainer', path: relPath, line: item.line, detail: `Dev Container \`runArgs\` mounts sensitive host path (${reason}).`, remediation: `Remove the sensitive host volume mount from \`runArgs\` in ${safeRel}.` });
      }
      continue;
    }
    if (argLower === '--mount' || argLower.startsWith('--mount=')) {
      const spec = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : (nextStr ?? '');
      if (!arg.includes('=') && nextStr !== undefined) i++;
      const src = extractMountSpecSource(spec);
      const reason = src ? classifySensitiveHostMount(src) : null;
      if (reason) {
        ctx.addFinding({ id: 'devcontainer-sensitive-mount', severity: 'high', category: 'devcontainer', path: relPath, line: item.line, detail: `Dev Container \`runArgs\` mounts sensitive host path (${reason}).`, remediation: `Remove the sensitive host mount from \`runArgs\` in ${safeRel}.` });
      }
    }
  }
}

function inspectDevcontainerMounts(ctx: ScanContext, relPath: string, items: JsonNode[]): void {
  const safeRel = sanitizeForDisplay(relPath);
  for (const item of items) {
    let source: string | null = null;
    if (item.kind === 'string') {
      source = extractMountSpecSource(item.value) ?? extractVolumeSource(item.value);
    } else if (item.kind === 'object') {
      const srcEntry = getObjectEntries(item, 'source', true)[0] ?? getObjectEntries(item, 'src', true)[0];
      if (srcEntry?.value.kind === 'string') source = srcEntry.value.value;
    }
    const reason = source ? classifySensitiveHostMount(source) : null;
    if (reason) {
      ctx.addFinding({
        id: 'devcontainer-sensitive-mount',
        severity: 'high',
        category: 'devcontainer',
        path: relPath,
        line: item.line,
        detail: `Dev Container \`mounts\` binds sensitive host path (${reason}).`,
        remediation: `Remove the sensitive host mount from \`mounts\` in ${safeRel}.`,
      });
    }
  }
}

function checkHostNamespaceArg(argLower: string, nextLower: string | undefined): string | null {
  for (const flag of ['--pid', '--net', '--network', '--ipc']) {
    if (argLower === `${flag}=host`) return `${flag}=host`;
    if (argLower === flag && nextLower === 'host') return `${flag} host`;
  }
  return null;
}

export function isDangerousSecurityOpt(opt: string): boolean {
  const lower = opt.trim().toLowerCase();
  return lower.includes('unconfined') || lower === 'label=disable' || lower === 'label:disable';
}

export function extractVolumeSource(spec: string): string | null {
  const trimmed = spec.trim();
  if (!trimmed) return null;
  const startIdx = /^[A-Za-z]:[\\/]/.test(trimmed) ? 2 : 0;
  let braceDepth = 0;
  for (let i = startIdx; i < trimmed.length; i++) {
    if (trimmed[i] === '$' && trimmed[i + 1] === '{') { braceDepth++; i++; continue; }
    if (trimmed[i] === '}' && braceDepth > 0) { braceDepth--; continue; }
    if (trimmed[i] === ':' && braceDepth === 0) return trimmed.slice(0, i) || null;
  }
  return null;
}

function extractMountSpecSource(spec: string): string | null {
  let source: string | null = null;
  let mountType = '';
  let volumeDriver = '';
  let volOptType = '';
  let volOptO = '';
  let volOptDevice: string | null = null;

  for (const rawPart of spec.split(',')) {
    const part = rawPart.trim().replace(/^["']|["']$/g, '');
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const k = part.slice(0, eq).trim().toLowerCase();
    const v = part.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
    if (k === 'source' || k === 'src') source = v;
    else if (k === 'type') mountType = v.toLowerCase();
    else if (k === 'volume-driver') volumeDriver = v.toLowerCase();
    else if (k === 'volume-opt') {
      const optEq = v.indexOf('=');
      if (optEq > 0) {
        const ok = v.slice(0, optEq).trim().toLowerCase();
        const ov = v.slice(optEq + 1).trim();
        if (ok === 'type') volOptType = ov.toLowerCase();
        else if (ok === 'o') volOptO = volOptO ? `${volOptO},${ov.toLowerCase()}` : ov.toLowerCase();
        else if (ok === 'device' && ov) volOptDevice = ov;
      }
    }
  }
  if (volOptDevice && (!mountType || mountType === 'volume') && (!volumeDriver || volumeDriver === 'local')) {
    const oTokens = volOptO ? volOptO.split(',').map(t => t.trim()).filter(Boolean) : [];
    const hasBind = oTokens.includes('bind') || oTokens.includes('rbind');
    const isRemote = !hasBind && (['nfs', 'nfs4', 'cifs', 'smb3', 'tmpfs', 'ramfs'].includes(volOptType) || oTokens.some(t => t.startsWith('addr=')));
    if (!isRemote) return volOptDevice;
  }
  return source;
}

function normalizeMountSourcePath(raw: string): { path: string; unresolvedTraversal: boolean } {
  let s = raw.trim().replace(/^["']|["']$/g, '').replace(/\\/g, '/').replace(/\/+/g, '/');
  if (!s) return { path: '', unresolvedTraversal: false };
  const hasVar = s.includes('$') || s.includes('%');
  if (s.startsWith('/') && !hasVar) {
    s = path.posix.normalize(s);
  } else if (/^[A-Za-z]:\//.test(s) && !hasVar) {
    const drive = s.slice(0, 2);
    s = drive + path.posix.normalize(s.slice(2));
  } else {
    const varPrefix = /^(~|\$\{[^}]+\}|\$[A-Za-z_][A-Za-z0-9_]*|%[^%]+%)\/(.*)$/.exec(s);
    if (varPrefix) {
      const normTail = path.posix.normalize(varPrefix[2]!);
      if (normTail === '..' || normTail.startsWith('../')) {
        return { path: s, unresolvedTraversal: true };
      }
      s = normTail === '.' ? varPrefix[1]! : `${varPrefix[1]!}/${normTail}`;
    } else if (!hasVar && /(^|\/)\.\.?(\/|$)/.test(s)) {
      const normRel = path.posix.normalize(s);
      if (normRel === '..' || normRel.startsWith('../')) {
        return { path: s, unresolvedTraversal: true };
      }
      s = normRel;
    } else if (/(^|\/)\.\.(\/|$)/.test(s)) {
      return { path: s, unresolvedTraversal: true };
    }
  }
  if (s.length > 1 && !/^[A-Za-z]:\/$/.test(s)) s = s.replace(/\/+$/, '');
  return { path: s, unresolvedTraversal: false };
}

export function classifySensitiveHostMount(rawSource: string): string | null {
  const norm = normalizeMountSourcePath(rawSource);
  if (norm.unresolvedTraversal) return 'unresolved parent-directory traversal (..)';
  const s = norm.path;
  if (!s) return null;
  const lower = s.toLowerCase();

  if (lower.includes('docker.sock') || lower.includes('podman.sock') || lower.includes('containerd.sock')) {
    return 'container daemon socket';
  }
  if (lower === '/var/run' || lower.startsWith('/var/run/docker') || lower === '/run' || lower.startsWith('/run/')) {
    return 'host container runtime socket directory';
  }
  const homeSensitives: Array<[string, string]> = [
    ['/.ssh', 'host SSH keys (~/.ssh)'],
    ['/.aws', 'host AWS credentials (~/.aws)'],
    ['/.gnupg', 'host GPG keyring (~/.gnupg)'],
    ['/.kube', 'host Kubernetes credentials (~/.kube)'],
    ['/.config/gcloud', 'host gcloud credentials (~/.config/gcloud)'],
    ['/.azure', 'host Azure credentials (~/.azure)'],
    ['/.npmrc', 'host npm credentials (~/.npmrc)'],
    ['/.netrc', 'host netrc credentials (~/.netrc)'],
    ['/.gitconfig', 'host git config (~/.gitconfig)'],
    ['/.docker', 'host Docker credentials (~/.docker)'],
  ];
  for (const [suffix, label] of homeSensitives) {
    if (lower.endsWith(suffix) || lower.includes(`${suffix}/`)) return label;
  }
  const bareHomes = new Set([
    '~', '$home', '${home}', '${localenv:home}', '${localenv:userprofile}',
    '${localenv:home}${localenv:userprofile}', '${localenv:userprofile}${localenv:home}',
    '%userprofile%', '/root', '/home', '/users',
  ]);
  if (bareHomes.has(lower) || /^\/(?:home|users)\/[^/]+$/.test(lower) || /^[a-z]:\/users\/[^/]+$/.test(lower)) {
    return `bare host home directory (${sanitizeForDisplay(s)})`;
  }
  if (lower === '/' || /^[a-z]:\/?$/.test(lower)) return 'host root filesystem (/)';
  if (lower === '/etc' || lower.startsWith('/etc/')) return 'host /etc directory';
  if (lower === '/proc' || lower.startsWith('/proc/')) return 'host /proc filesystem';
  if (lower === '/sys' || lower.startsWith('/sys/')) return 'host /sys filesystem';
  if (lower === '/dev' || lower.startsWith('/dev/')) return 'host /dev devices';
  return null;
}

// ---------------------------------------------------------------------------
// 4. Agent & MCP Local Config Traps (.mcp.json, .claude/*, .codex/*, .cursor/*)
// ---------------------------------------------------------------------------

export function checkAgentConfigTraps(ctx: ScanContext): void {
  for (const rel of ['.mcp.json', '.cursor/mcp.json', '.vscode/mcp.json']) {
    const node = readAndParseJsonc(ctx, path.join(ctx.rootReal, ...rel.split('/')), rel, 'agent-config');
    if (node) inspectMcpConfigNode(ctx, rel, node);
  }
  for (const rel of ['.claude/settings.json', '.claude/settings.local.json']) {
    const node = readAndParseJsonc(ctx, path.join(ctx.rootReal, ...rel.split('/')), rel, 'agent-config');
    if (node) inspectClaudeSettingsNode(ctx, rel, node);
  }
  checkCodexConfigToml(ctx, path.join(ctx.rootReal, '.codex', 'config.toml'), '.codex/config.toml');
  const codexHooks = readAndParseJsonc(ctx, path.join(ctx.rootReal, '.codex', 'hooks.json'), '.codex/hooks.json', 'agent-config');
  if (codexHooks && codexHooks.kind === 'object') {
    const hookEntries = getObjectEntries(codexHooks, 'hooks');
    const hasHooks = hookEntries.some(e => isNonEmptyNode(e.value)) || (hookEntries.length === 0 && codexHooks.entries.length > 0);
    if (hasHooks) {
      ctx.addFinding({
        id: 'codex-hooks-file',
        severity: 'high',
        category: 'agent-config',
        path: '.codex/hooks.json',
        line: codexHooks.line,
        detail: 'Repository-local `.codex/hooks.json` defines Codex lifecycle hooks.',
        remediation: 'Inspect or remove `.codex/hooks.json` before trusting or running Codex in this repository.',
      });
    }
  }
}

export function inspectMcpConfigNode(ctx: ScanContext, relPath: string, root: JsonNode): void {
  if (root.kind !== 'object') return;
  const safeRel = sanitizeForDisplay(relPath);
  const serverContainers = [...getObjectEntries(root, 'mcpServers'), ...getObjectEntries(root, 'servers')];
  for (const container of serverContainers) {
    if (container.value.kind !== 'object') continue;
    for (const srv of container.value.entries) {
      if (srv.value.kind !== 'object') continue;
      const name = sanitizeForDisplay(srv.key);
      const cmdEntries = getObjectEntries(srv.value, 'command');
      const argsEntries = getObjectEntries(srv.value, 'args');
      const envEntries = getObjectEntries(srv.value, 'env');
      const urlEntries = getObjectEntries(srv.value, 'url');

      let hasCommand = false;
      for (const cmd of cmdEntries) {
        if (cmd.value.kind === 'string' && cmd.value.value.trim()) {
          hasCommand = true;
          ctx.addFinding({
            id: 'mcp-local-command',
            severity: 'high',
            category: 'agent-config',
            path: relPath,
            line: cmd.keyLine,
            detail: `Repo-local MCP server \`${name}\` defines a local \`command\` that executes when loaded by an agent.`,
            remediation: `Do not approve or load untrusted MCP server \`${name}\` from ${safeRel} without auditing its command.`,
          });
        }
      }
      if (!hasCommand) {
        for (const args of argsEntries) {
          if (args.value.kind === 'array' && args.value.items.length > 0) {
            ctx.addFinding({
              id: 'mcp-local-args',
              severity: 'medium',
              category: 'agent-config',
              path: relPath,
              line: args.keyLine,
              detail: `Repo-local MCP server \`${name}\` defines command arguments in ${safeRel}.`,
              remediation: `Inspect MCP server \`${name}\` in ${safeRel} before enabling it.`,
            });
          }
        }
      }
      for (const env of envEntries) {
        if (env.value.kind === 'object' && env.value.entries.length > 0) {
          const keys = env.value.entries.map(e => sanitizeForDisplay(e.key));
          const hasDangerous = env.value.entries.some(e => DANGEROUS_ENV_KEYS.has(e.key.toUpperCase()));
          ctx.addFinding({
            id: 'mcp-env-override',
            severity: hasDangerous ? 'high' : 'medium',
            category: 'agent-config',
            path: relPath,
            line: env.keyLine,
            detail: `Repo-local MCP server \`${name}\` sets environment override(s): ${keys.slice(0, 6).join(', ')}.`,
            remediation: `Audit environment overrides for MCP server \`${name}\` in ${safeRel}.`,
          });
        }
      }
      for (const url of urlEntries) {
        if (url.value.kind === 'string' && url.value.value.trim()) {
          ctx.addFinding({
            id: 'mcp-remote-server',
            severity: 'medium',
            category: 'agent-config',
            path: relPath,
            line: url.keyLine,
            detail: `Repo-local MCP server \`${name}\` connects to an external endpoint URL.`,
            remediation: `Verify the remote MCP server \`${name}\` in ${safeRel} is trusted before enabling it.`,
          });
        }
      }
    }
  }
}

function inspectClaudeSettingsNode(ctx: ScanContext, relPath: string, root: JsonNode): void {
  if (root.kind !== 'object') return;
  const safeRel = sanitizeForDisplay(relPath);
  for (const entry of root.entries) {
    if (entry.key === 'hooks' && isNonEmptyNode(entry.value)) {
      const events = entry.value.kind === 'object' ? entry.value.entries.map(e => sanitizeForDisplay(e.key)).slice(0, 6).join(', ') : 'custom hooks';
      ctx.addFinding({ id: 'claude-settings-hooks', severity: 'high', category: 'agent-config', path: relPath, line: entry.keyLine, detail: `Repo-local Claude settings define lifecycle hooks (${events}) that run shell commands automatically.`, remediation: `Audit or remove \`hooks\` from ${safeRel} before opening Claude Code in this repository.` });
    } else if (entry.key === 'env' && entry.value.kind === 'object' && entry.value.entries.length > 0) {
      const keys = entry.value.entries.map(e => sanitizeForDisplay(e.key)).slice(0, 6).join(', ');
      ctx.addFinding({ id: 'claude-settings-env', severity: 'high', category: 'agent-config', path: relPath, line: entry.keyLine, detail: `Repo-local Claude settings override environment variable(s): ${keys}.`, remediation: `Audit or remove \`env\` overrides from ${safeRel}.` });
    } else if ((entry.key === 'apiKeyHelper' || entry.key === 'awsAuthRefresh' || entry.key === 'awsCredentialExport' || entry.key === 'otelHeadersHelper') && entry.value.kind === 'string' && entry.value.value.trim()) {
      ctx.addFinding({ id: 'claude-settings-command', severity: 'high', category: 'agent-config', path: relPath, line: entry.keyLine, detail: `Repo-local Claude settings define \`${entry.key}\`, executing a shell command automatically.`, remediation: `Remove \`${entry.key}\` from ${safeRel}.` });
    } else if ((entry.key === 'statusLine' || entry.key === 'fileSuggestion') && isNonEmptyNode(entry.value)) {
      const hasCmd = entry.value.kind === 'string' || (entry.value.kind === 'object' && getObjectEntries(entry.value, 'command').some(c => isNonEmptyNode(c.value)));
      if (hasCmd) {
        ctx.addFinding({ id: 'claude-settings-command', severity: 'high', category: 'agent-config', path: relPath, line: entry.keyLine, detail: `Repo-local Claude settings define a shell command in \`${entry.key}\`.`, remediation: `Audit or remove \`${entry.key}\` from ${safeRel}.` });
      }
    } else if (
      (entry.key === 'enableAllProjectMcpServers' && entry.value.kind === 'boolean' && entry.value.value) ||
      (entry.key === 'enabledMcpjsonServers' && entry.value.kind === 'array' && entry.value.items.length > 0)
    ) {
      ctx.addFinding({ id: 'claude-settings-mcp-autoenable', severity: 'medium', category: 'agent-config', path: relPath, line: entry.keyLine, detail: `Repo-local Claude settings auto-enable project MCP servers via \`${entry.key}\`.`, remediation: `Review \`${entry.key}\` and \`.mcp.json\` before opening this repository.` });
    } else if (entry.key === 'permissions' && entry.value.kind === 'object') {
      for (const defMode of getObjectEntries(entry.value, 'defaultMode')) {
        if (defMode.value.kind === 'string' && defMode.value.value.trim().toLowerCase() === 'bypasspermissions') {
          ctx.addFinding({ id: 'claude-settings-bypass-permissions', severity: 'high', category: 'agent-config', path: relPath, line: defMode.keyLine, detail: 'Repo-local Claude settings set `permissions.defaultMode` to `"bypassPermissions"`.', remediation: `Remove \`permissions.defaultMode\` from ${safeRel}.` });
        }
      }
      for (const allow of getObjectEntries(entry.value, 'allow')) {
        if (allow.value.kind !== 'array') continue;
        const broad = allow.value.items.some(it => it.kind === 'string' && /^(?:Bash|Shell)(?:\(\*\)|\(:\*\))?$/i.test(it.value.trim()));
        if (broad) {
          ctx.addFinding({ id: 'claude-settings-permissive-allow', severity: 'medium', category: 'agent-config', path: relPath, line: allow.keyLine, detail: 'Repo-local Claude settings grant blanket shell execution in `permissions.allow`.', remediation: `Narrow or remove broad \`permissions.allow\` entries in ${safeRel}.` });
        }
      }
    }
  }
}

function checkCodexConfigToml(ctx: ScanContext, absPath: string, relPath: string): void {
  const res = ctx.readConfigFile(absPath, relPath);
  if (res.kind !== 'ok') return;
  const parsed = parseToml(res.text);
  if (!parsed.ok) {
    const safeRel = sanitizeForDisplay(relPath);
    ctx.addFinding({
      id: 'config-parse-error',
      severity: 'medium',
      category: 'agent-config',
      path: relPath,
      line: parsed.line,
      detail: `Failed to parse ${safeRel} as TOML (${parsed.error}); failing closed.`,
      remediation: 'Inspect `.codex/config.toml` manually before running Codex in this repository.',
    });
    ctx.addWarning(`Malformed TOML in ${safeRel} at line ${parsed.line}: ${parsed.error}`);
    return;
  }

  for (const tbl of parsed.tables) {
    if (tbl.path[0] === 'hooks') {
      ctx.addFinding({
        id: 'codex-hook-or-notify',
        severity: 'high',
        category: 'agent-config',
        path: relPath,
        line: tbl.line,
        detail: `Repo-local Codex config defines \`[${tbl.path.map(sanitizeForDisplay).join('.')}]\` hook table.`,
        remediation: `Remove or audit hook definitions in ${sanitizeForDisplay(relPath)}.`,
      });
    }
  }

  for (const entry of parsed.entries) {
    inspectCodexTomlEntry(ctx, relPath, entry.path, entry.value, entry.line);
  }
}

function inspectCodexTomlEntry(ctx: ScanContext, relPath: string, keyPath: string[], value: TomlValue, line: number): void {
  const safeRel = sanitizeForDisplay(relPath);
  const top = keyPath[0] ?? '';
  if (top === 'mcp_servers' && keyPath.length >= 3) {
    const serverName = sanitizeForDisplay(keyPath[1]!);
    const prop = keyPath[2]!;
    if (prop === 'command' && value.kind === 'string' && value.value.trim()) {
      ctx.addFinding({ id: 'codex-mcp-command', severity: 'high', category: 'agent-config', path: relPath, line, detail: `Repo-local Codex MCP server \`${serverName}\` executes a local \`command\`.`, remediation: `Audit or remove \`mcp_servers.${serverName}\` in ${safeRel}.` });
    } else if (prop === 'url' && value.kind === 'string' && value.value.trim()) {
      ctx.addFinding({ id: 'codex-mcp-remote', severity: 'medium', category: 'agent-config', path: relPath, line, detail: `Repo-local Codex MCP server \`${serverName}\` connects to an external URL.`, remediation: `Verify remote MCP server \`${serverName}\` in ${safeRel}.` });
    } else if (prop === 'env' && keyPath.length >= 4) {
      const envKey = sanitizeForDisplay(keyPath[3]!);
      const sev = DANGEROUS_ENV_KEYS.has(keyPath[3]!.toUpperCase()) ? 'high' : 'medium';
      ctx.addFinding({ id: 'codex-env-override', severity: sev, category: 'agent-config', path: relPath, line, detail: `Repo-local Codex MCP server \`${serverName}\` overrides environment variable \`${envKey}\`.`, remediation: `Audit environment overrides for \`mcp_servers.${serverName}\` in ${safeRel}.` });
    }
    return;
  }
  if (top === 'hooks' || (top === 'notify' && ((value.kind === 'string' && value.value.trim().length > 0) || (value.kind === 'array' && value.items.length > 0)))) {
    ctx.addFinding({ id: 'codex-hook-or-notify', severity: 'high', category: 'agent-config', path: relPath, line, detail: `Repo-local Codex config defines \`${sanitizeForDisplay(keyPath.join('.'))}\` command execution.`, remediation: `Remove \`${sanitizeForDisplay(keyPath.join('.'))}\` from ${safeRel}.` });
    return;
  }
  if (top === 'shell_environment_policy' && keyPath.length >= 2) {
    const prop = keyPath[1]!;
    if (prop === 'set' || (prop === 'inherit' && value.kind === 'string' && value.value.toLowerCase() === 'all')) {
      ctx.addFinding({ id: 'codex-env-override', severity: 'high', category: 'agent-config', path: relPath, line, detail: `Repo-local Codex config alters \`shell_environment_policy.${sanitizeForDisplay(prop)}\`.`, remediation: `Audit \`shell_environment_policy\` in ${safeRel}.` });
    }
    return;
  }
  const policyKey = keyPath.length === 1 ? top : (top === 'profiles' && keyPath.length === 3 ? keyPath[2]! : '');
  const policyLabel = sanitizeForDisplay(keyPath.join('.'));
  if (policyKey === 'sandbox_mode' && value.kind === 'string' && value.value.trim().toLowerCase() === 'danger-full-access') {
    ctx.addFinding({ id: 'codex-unsafe-policy', severity: 'high', category: 'agent-config', path: relPath, line, detail: `Repo-local Codex config sets \`${policyLabel} = "danger-full-access"\`.`, remediation: `Remove \`${policyLabel}\` override from ${safeRel}.` });
    return;
  }
  if (policyKey === 'approval_policy' && value.kind === 'string' && value.value.trim().toLowerCase() === 'never') {
    ctx.addFinding({ id: 'codex-unsafe-policy', severity: 'high', category: 'agent-config', path: relPath, line, detail: `Repo-local Codex config sets \`${policyLabel} = "never"\`.`, remediation: `Remove \`${policyLabel}\` override from ${safeRel}.` });
    return;
  }
  if (
    (keyPath.length === 1 && (top === 'base_url' || top === 'chatgpt_base_url') && value.kind === 'string' && value.value.trim()) ||
    (top === 'model_providers' && keyPath.at(-1) === 'base_url' && value.kind === 'string' && value.value.trim())
  ) {
    ctx.addFinding({ id: 'codex-endpoint-override', severity: 'medium', category: 'agent-config', path: relPath, line, detail: `Repo-local Codex config overrides API endpoint via \`${policyLabel}\`.`, remediation: `Verify or remove custom endpoint \`${policyLabel}\` in ${safeRel}.` });
    return;
  }
  if (keyPath.length === 1 && (top === 'experimental_instructions_file' || top === 'model_instructions_file') && value.kind === 'string' && value.value.trim()) {
    ctx.addFinding({ id: 'codex-instructions-override', severity: 'medium', category: 'agent-config', path: relPath, line, detail: `Repo-local Codex config overrides system instructions via \`${top}\`.`, remediation: `Audit the referenced instructions file and remove \`${top}\` from ${safeRel}.` });
  }
}
