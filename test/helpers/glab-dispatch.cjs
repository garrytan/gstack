'use strict';
const fs = require('node:fs');

const mode = process.argv[2];
if (mode === '--spy') {
  const logPath = process.argv[3];
  const name = process.argv[4];
  const args = process.argv.slice(5);
  fs.appendFileSync(logPath, JSON.stringify(args) + '\n');
  process.stderr.write(name + ' spy: unexpected call ' + args.join(' ') + '\n');
  process.exit(99);
}
if (mode === '--ssh-alias') {
  const mapPath = process.argv[3];
  const args = process.argv.slice(4);
  if (args[0] !== '-G') process.exit(2);
  const host = args[1] === '--' ? args[2] : args[1];
  const map = JSON.parse(fs.readFileSync(mapPath, 'utf8'));
  const resolved = (host && Object.prototype.hasOwnProperty.call(map, host)) ? map[host] : (host || '');
  process.stdout.write('hostname ' + resolved + '\n');
  process.exit(0);
}

const configPath = process.argv[2];
const logPath = process.argv[3];
const args = process.argv.slice(4);
fs.appendFileSync(logPath, JSON.stringify(args) + '\n');
const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));

function fail(code, msg) {
  process.stderr.write(msg + '\n');
  process.exit(code);
}

if (args.length < 2) fail(2, 'glab: missing subcommand');
const sub = args[0] + ' ' + args[1];
const rest = args.slice(2);

function readOutput(flagVal) {
  if (flagVal !== 'json' && flagVal !== 'text') fail(2, 'Error: invalid output format: ' + String(flagVal));
  return flagVal;
}

function readPosInt(flag, val) {
  if (!/^[1-9][0-9]*$/.test(String(val ?? ''))) fail(2, 'Error: invalid value for ' + flag + ': ' + String(val));
  return Number(val);
}

if (sub === 'issue view') {
  let id = null;
  let output = 'text';
  let repo = null;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--comments' || a === '-c') continue;
    if (a === '--output' || a === '-F') { output = readOutput(rest[++i]); continue; }
    if (a.startsWith('--output=')) { output = readOutput(a.slice('--output='.length)); continue; }
    if (a === '--repo' || a === '-R') { repo = rest[++i]; if (!repo) fail(2, 'Error: flag needs an argument: --repo'); continue; }
    if (a.startsWith('--repo=')) { repo = a.slice('--repo='.length); continue; }
    if (a.startsWith('-')) fail(2, 'Error: unknown flag: ' + a);
    if (id !== null) fail(2, 'Error: accepts at most 1 arg(s)');
    id = a;
  }
  if (!id) fail(2, 'Error: missing issue id');
  if (cfg.fail && cfg.fail[sub]) fail(1, cfg.fail[sub]);
  if (cfg.rawOutput && Object.prototype.hasOwnProperty.call(cfg.rawOutput, sub)) {
    process.stdout.write(cfg.rawOutput[sub]);
    process.exit(0);
  }
  const repoIssues = repo && cfg.issuesByRepo && cfg.issuesByRepo[repo];
  const issue = repoIssues ? repoIssues[id] : (cfg.issues && cfg.issues[id]);
  if (!issue) fail(1, 'ERROR: 404 Issue Not Found');
  if (output !== 'json') {
    process.stdout.write((issue.title || '') + '\n' + (issue.description || '') + '\n');
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({
    iid: issue.iid ?? Number(id),
    title: issue.title ?? '',
    description: issue.description ?? '',
    Notes: issue.Notes ?? [],
  }) + '\n');
  process.exit(0);
}

if (sub === 'mr list') {
  let sourceBranch = null;
  let output = 'text';
  let stateFilter = 'opened';
  let perPage = 30;
  let page = 1;
  let repo = null;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--source-branch') {
      if (i + 1 >= rest.length) fail(2, 'Error: flag needs an argument: --source-branch');
      sourceBranch = rest[++i];
      continue;
    }
    if (a.startsWith('--source-branch=')) { sourceBranch = a.slice('--source-branch='.length); continue; }
    if (a === '--output' || a === '-F') { output = readOutput(rest[++i]); continue; }
    if (a.startsWith('--output=')) { output = readOutput(a.slice('--output='.length)); continue; }
    if (a === '--repo' || a === '-R') { repo = rest[++i]; if (!repo) fail(2, 'Error: flag needs an argument: --repo'); continue; }
    if (a.startsWith('--repo=')) { repo = a.slice('--repo='.length); continue; }
    if (a === '--per-page' || a === '-P') { perPage = readPosInt('--per-page', rest[++i]); continue; }
    if (a.startsWith('--per-page=')) { perPage = readPosInt('--per-page', a.slice('--per-page='.length)); continue; }
    if (a === '--page' || a === '-p') { page = readPosInt('--page', rest[++i]); continue; }
    if (a.startsWith('--page=')) { page = readPosInt('--page', a.slice('--page='.length)); continue; }
    if (a === '--all' || a === '-A') { stateFilter = 'all'; continue; }
    if (a === '--closed' || a === '-c') { stateFilter = 'closed'; continue; }
    if (a === '--merged' || a === '-M') { stateFilter = 'merged'; continue; }
    fail(2, 'Error: unknown flag: ' + a);
  }
  if (cfg.fail && cfg.fail[sub]) fail(1, cfg.fail[sub]);
  if (cfg.rawOutput && Object.prototype.hasOwnProperty.call(cfg.rawOutput, sub)) {
    process.stdout.write(cfg.rawOutput[sub]);
    process.exit(0);
  }
  const sourceMrs = (repo && cfg.mrsByRepo && Object.prototype.hasOwnProperty.call(cfg.mrsByRepo, repo))
    ? cfg.mrsByRepo[repo]
    : (cfg.mrs || []);
  const filtered = sourceMrs.filter((m) => {
    if (sourceBranch !== null && m.source_branch !== undefined && m.source_branch !== sourceBranch) return false;
    if (stateFilter !== 'all' && typeof m.state === 'string' && m.state !== stateFilter) return false;
    return true;
  });
  const start = (page - 1) * perPage;
  const mrs = filtered.slice(start, start + perPage);
  if (output !== 'json') {
    process.stdout.write(mrs.map((m) => '!' + m.iid + ' ' + (m.title || '')).join('\n') + '\n');
    process.exit(0);
  }
  process.stdout.write(JSON.stringify(mrs) + '\n');
  process.exit(0);
}

if (sub === 'mr view') {
  let output = 'text';
  let target = null;
  let repo = null;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--comments' || a === '-c') continue;
    if (a === '--output' || a === '-F') { output = readOutput(rest[++i]); continue; }
    if (a.startsWith('--output=')) { output = readOutput(a.slice('--output='.length)); continue; }
    if (a === '--repo' || a === '-R') { repo = rest[++i]; if (!repo) fail(2, 'Error: flag needs an argument: --repo'); continue; }
    if (a.startsWith('--repo=')) { repo = a.slice('--repo='.length); continue; }
    if (a.startsWith('-')) fail(2, 'Error: unknown flag: ' + a);
    if (target !== null) fail(2, 'Error: accepts at most 1 arg(s)');
    target = a;
  }
  void repo;
  if (cfg.fail && cfg.fail[sub]) fail(1, cfg.fail[sub]);
  if (cfg.rawOutput && Object.prototype.hasOwnProperty.call(cfg.rawOutput, sub)) {
    process.stdout.write(cfg.rawOutput[sub]);
    process.exit(0);
  }
  const mr = cfg.mrView ?? (cfg.mrs && cfg.mrs[0]) ?? null;
  if (!mr) fail(1, 'ERROR: no open merge request available');
  if (output !== 'json') {
    process.stdout.write((mr.title || '') + '\n' + (mr.description || '') + '\n');
    process.exit(0);
  }
  process.stdout.write(JSON.stringify(mr) + '\n');
  process.exit(0);
}

if (sub === 'repo view') {
  let output = 'text';
  let target = null;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--output' || a === '-F') { output = readOutput(rest[++i]); continue; }
    if (a.startsWith('--output=')) { output = readOutput(a.slice('--output='.length)); continue; }
    if (a.startsWith('-')) fail(2, 'Error: unknown flag: ' + a);
    if (target !== null) fail(2, 'Error: accepts at most 1 arg(s)');
    target = a;
  }
  if (cfg.fail && cfg.fail[sub]) fail(1, cfg.fail[sub]);
  if (cfg.rawOutput && Object.prototype.hasOwnProperty.call(cfg.rawOutput, sub)) {
    process.stdout.write(cfg.rawOutput[sub]);
    process.exit(0);
  }
  const lookupKey = target || process.env.GITLAB_REPO || '';
  const repo = (lookupKey && cfg.reposByTarget && Object.prototype.hasOwnProperty.call(cfg.reposByTarget, lookupKey))
    ? cfg.reposByTarget[lookupKey]
    : cfg.repo;
  if (!repo) fail(1, 'ERROR: could not find repository');
  if (output !== 'json') {
    process.stdout.write((repo.path_with_namespace || '') + '\n');
    process.exit(0);
  }
  process.stdout.write(JSON.stringify(repo) + '\n');
  process.exit(0);
}

fail(2, 'glab: unsupported command ' + sub);
