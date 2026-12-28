/**
 * A push of sealed files is judged by the repository it really goes to: which commits that repository reports now, and whether it is
 * private. A clone's memory of it can be stale, and the policy file travels along into every copy, so neither is proof.
 * Real pushes through the pre-push hook. The SSH command is a script that serves local bare repositories as github.com and
 * gitlab.com, so the hook sees the addresses a person has.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

setDefaultTimeout(120_000);
const BIN = path.resolve(import.meta.dir, '..', 'bin');
const SECRET = { 'heldout/answers.json': '{"q1":"b"}\n' };
const policy = (more: Record<string, unknown> = {}) => ({ '.gstack/pregate.json': JSON.stringify({ sealed: { paths: ['heldout/**'], local_paths: true, ...more } }) + '\n' });
const PRIVATE = policy({ visibility: 'private' });
const ORIGIN = 'git@github.com:acme/evals.git';
const FORK = 'git@github.com:contributor/evals.git';
const GITLAB = 'git@gitlab.com:contributor/evals.git';

const roots: string[] = [];
afterEach(() => { while (roots.length) fs.rmSync(roots.pop()!, { recursive: true, force: true }); });

/** A clone with the hook installed, whose origin holds `base` on main, on the new branch `results`. `gh` is what `gh repo view` answers per repository; any other fails. */
function clone(base: Record<string, string>, gh: Record<string, 'PUBLIC' | 'PRIVATE'> = {}, origin = ORIGIN) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sealed-fork-')));
  roots.push(root);
  const at = (name: string) => path.join(root, name);
  const [work, tools, servers, asked, ghAsked] = [at('work'), at('tools'), at('servers'), at('asked.log'), at('gh.log')];
  for (const d of [work, tools, servers, at('state')]) fs.mkdirSync(d);
  for (const f of [asked, ghAsked]) fs.writeFileSync(f, '');
  const script = (file: string, body: string) => fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  script(path.join(tools, 'ssh'), `if [ "$1" = -G ]; then case "$2" in *github-work) echo hostname ssh.github.com ;; *) echo "hostname \${2#*@}" ;; esac; exit; fi\nwhile case "$1" in -o|-p) true ;; *) false ;; esac; do shift 2; done\nhost=\${1#*@}; shift\necho "$host $*" >> '${asked}'\ncd '${servers}'/"$host" 2>/dev/null || exit 255\neval "$(echo "$*" | sed "s#'/#'#")"`);
  script(path.join(tools, 'gh'), `echo "$*" >> '${ghAsked}'\ncase "$3" in\n${Object.entries(gh).map(([slug, v]) => `${slug}) echo '{"visibility":"${v}"}' ;;`).join('\n')}\n*) exit 1 ;;\nesac`);
  fs.writeFileSync(at('gitconfig'), '[user]\n\tname = t\n\temail = t@example.com\n[commit]\n\tgpgsign = false\n[init]\n\tdefaultBranch = main\n');
  const env = { ...process.env, HOME: root, GSTACK_HOME: at('state'), GSTACK_STATE_ROOT: at('state'), GIT_CONFIG_GLOBAL: at('gitconfig'), GIT_CONFIG_NOSYSTEM: '1', GIT_SSH_COMMAND: `'${path.join(tools, 'ssh')}'`, GIT_SSH_VARIANT: 'ssh', https_proxy: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', no_proxy: '127.0.0.1', NO_PROXY: '127.0.0.1', PATH: `${tools}${path.delimiter}${process.env.PATH}` };
  const run = (cmd: string, args: string[], cwd = work) => { const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', timeout: 60_000, env }); return { code: r.status, out: r.stdout ?? '', err: r.stderr ?? '' }; };
  const git = (...args: string[]) => { const r = run('git', args); expect(r.code, `git ${args.join(' ')}: ${r.err}`).toBe(0); return r.out.trim(); };
  const serverPath = (url: string) => { const [host, repo] = url.replace(/^git@/, '').split(':'); return path.join(servers, host!, repo!); };
  const aka = (alias: string, host: string) => fs.symlinkSync(path.join(servers, host), path.join(servers, alias));
  const serve = (url: string) => { run('git', ['init', '-q', '--bare', serverPath(url)], root); return url; };
  const commit = (files: Record<string, string | null>, message = 'change') => {
    for (const [rel, body] of Object.entries(files)) {
      const file = path.join(work, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      if (body === null) fs.rmSync(file); else fs.writeFileSync(file, body);
    }
    git('add', '-A'); git('commit', '-q', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  const addRemote = (name: string, url: string, ...refs: string[]) => { git('remote', 'add', name, serve(url)); if (refs.length) git('push', '-q', '--no-verify', name, ...refs); };
  git('init', '-q', '-b', 'main');
  commit({ 'README.md': '# evals\n', ...base }, 'base');
  addRemote('origin', origin, 'main');
  git('remote', 'set-head', 'origin', 'main');
  script(path.join(work, '.git', 'hooks', 'pre-push'), `exec bun '${path.join(BIN, 'gstack-redact-prepush')}' "$@"`);
  git('checkout', '-q', '-b', 'results');
  const reset = () => { for (const f of [asked, ghAsked]) fs.writeFileSync(f, ''); };
  return {
    git, run, commit, addRemote, aka, serverPath, reset,
    push: (...args: string[]) => run('git', ['push', ...args]),
    check: (...args: string[]) => run('bun', [path.join(BIN, 'gstack-pregate'), 'sealed', '--base', 'main', ...args]),
    /** `check`, while this process answers requests. */
    checkLater: async () => { const p = Bun.spawn(['bun', path.join(BIN, 'gstack-pregate'), 'sealed', '--base', 'main'], { cwd: work, env, stdout: 'pipe', stderr: 'pipe' }); const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]); return { out, err, code }; },
    /** Whether the server holds the sealed file on any branch. */
    leaked: (url: string) => run('git', ['log', '--all', '--format=%H', '--', 'heldout'], serverPath(url)).out.trim() !== '',
    /** What this server's branch is at. */
    set: (url: string, branch: string, to: string | null) => { const r = run('git', to ? ['update-ref', `refs/heads/${branch}`, to] : ['update-ref', '-d', `refs/heads/${branch}`], serverPath(url)); expect(r.code, r.err).toBe(0); },
    network: () => fs.readFileSync(asked, 'utf8').split('\n').filter(Boolean).length,
    ghCalls: () => fs.readFileSync(ghAsked, 'utf8').split('\n').filter(Boolean).length,
  };
}
type Clone = ReturnType<typeof clone>;

const REFUSED = 'SEALED_OUTPUT_REFUSED';
/** The hook and the check both refuse, and nothing sealed is reachable on the server. */
function refused(c: Clone, remote: string, url: string): string {
  const pushed = c.push(remote, 'results');
  expect(pushed.code, pushed.err).toBe(1);
  expect(pushed.err).toContain(REFUSED);
  expect(pushed.err).toContain('heldout/answers.json');
  const checked = c.check('--remote', remote);
  expect(checked.code, checked.out + checked.err).toBe(1);
  expect(checked.out).toStartWith('SEALED: refused ');
  expect(c.leaked(url)).toBe(false);
  return pushed.err;
}
function passes(c: Clone, remote: string, status: 'clear' | 'warned' = 'clear'): string {
  const checked = c.check('--remote', remote);
  expect(checked.code, checked.out + checked.err).toBe(0);
  expect(checked.out).toStartWith(`SEALED: ${status} `);
  const pushed = c.push(remote, 'results');
  expect(pushed.code, pushed.err).toBe(0);
  return pushed.err;
}

describe('the destination says which commits it has', () => {
  test.each([['fork', FORK], ['origin', ORIGIN]])('a branch deleted on %s but still listed by the clone is published again only by asking for it', (remote, url) => {
    const c = clone(policy(), { 'acme/evals': 'PUBLIC', 'contributor/evals': 'PUBLIC' });
    if (remote === 'fork') c.addRemote('fork', FORK, 'main');
    const head = c.commit(SECRET);
    c.git('push', '-q', '--no-verify', remote, 'results');
    c.set(url, 'results', null);
    c.run('git', ['reflog', 'expire', '--expire=now', '--all'], c.serverPath(url));
    expect(c.git('rev-parse', `${remote}/results`)).toBe(head);
    refused(c, remote, url);
  });

  test("a branch the clone remembers on a public origin that can't be asked is checked, not trusted", () => {
    const c = clone(policy(), { 'acme/evals': 'PUBLIC' });
    c.commit(SECRET);
    c.git('push', '-q', '--no-verify', 'origin', 'results');
    fs.rmSync(c.serverPath(ORIGIN), { recursive: true });
    const r = c.check();
    expect(r.code, r.err).toBe(1);
    expect(r.out).toStartWith('SEALED: refused ');
  });

  test('a commit the fork still has on another branch is not refused again', () => {
    const c = clone(policy(), { 'contributor/evals': 'PUBLIC' });
    c.addRemote('fork', FORK, 'main');
    c.commit(SECRET);
    c.git('push', '-q', '--no-verify', 'fork', 'results:kept');
    c.git('update-ref', '-d', 'refs/remotes/fork/kept');
    c.commit({ 'notes.md': 'n\n' });
    passes(c, 'fork');
  });

  test("a patch counts as landed only while the fork's main holds it", () => {
    const c = clone(policy(), { 'contributor/evals': 'PUBLIC' });
    c.addRemote('fork', FORK, 'main');
    const before = c.git('rev-parse', 'main');
    const sealed = c.commit(SECRET);
    c.git('checkout', '-q', 'main');
    c.commit({ 'other.md': 'x\n' });
    c.git('cherry-pick', sealed);
    c.git('push', '-q', '--no-verify', 'fork', 'main');
    c.git('checkout', '-q', 'results');
    const landed = c.check('--remote', 'fork');
    expect(landed.out, landed.err).toMatch(/^SEALED: clear findings=0 commits=0 skipped=1 /);
    c.set(FORK, 'main', before);
    refused(c, 'fork', FORK);
  });

  test('a landed patch is still skipped when main has moved on since the last fetch', () => {
    const c = clone(policy(), { 'acme/evals': 'PUBLIC' });
    const sealed = c.commit(SECRET);
    c.git('checkout', '-q', 'main');
    c.commit({ 'other.md': 'x\n' });
    c.git('cherry-pick', sealed);
    c.git('push', '-q', '--no-verify', 'origin', 'main');
    const seen = c.git('rev-parse', 'main');
    c.git('clone', '-q', c.serverPath(ORIGIN), path.join(c.serverPath(ORIGIN), '..', 'else'));
    const elsewhere = path.join(c.serverPath(ORIGIN), '..', 'else');
    for (const args of [['commit', '-q', '--allow-empty', '-m', 'later'], ['push', '-q', 'origin', 'main']]) expect(c.run('git', args, elsewhere).code).toBe(0);
    c.git('checkout', '-q', 'results');
    expect(c.git('rev-parse', 'origin/main')).toBe(seen);
    passes(c, 'origin');
  });

  test("an old branch from before the policy is held to origin's policy on its way to a fork", () => {
    const c = clone({}, { 'contributor/evals': 'PUBLIC' });
    c.addRemote('fork', FORK, 'main');
    c.commit(SECRET);
    c.git('checkout', '-q', 'main');
    c.commit(policy());
    c.git('push', '-q', '--no-verify', 'origin', 'main');
    c.git('checkout', '-q', 'results');
    refused(c, 'fork', FORK);
  });

  test('a first push and a fork that shares no history work: clean commits go through, sealed ones do not', () => {
    const c = clone(policy(), { 'contributor/evals': 'PUBLIC' });
    c.addRemote('fork', FORK);
    c.commit({ 'notes.md': 'n\n' });
    passes(c, 'fork');
    c.git('checkout', '-q', '--orphan', 'site');
    c.git('rm', '-rqf', '.');
    c.commit({ 'index.html': '<p>x</p>\n' });
    c.git('push', '-q', '--no-verify', 'fork', '+site:main', ':results');
    c.git('checkout', '-q', 'results');
    passes(c, 'fork');
    c.git('push', '-q', '--no-verify', 'fork', ':results');
    c.commit(SECRET);
    refused(c, 'fork', FORK);
  });

  test("a policy on origin's main branch counts whatever that branch is called, and no other branch loosens it", () => {
    const c = clone({}, { 'contributor/evals': 'PUBLIC', 'acme/evals': 'PUBLIC' });
    c.addRemote('fork', FORK, 'main');
    const sealed = c.commit(SECRET);
    c.git('checkout', '-q', '-b', 'trunk', 'main');
    c.commit(policy());
    c.git('push', '-q', '--no-verify', 'origin', 'trunk');
    c.set(ORIGIN, 'main', null);
    c.git('remote', 'set-head', 'origin', '--delete');
    c.git('update-ref', '-d', 'refs/remotes/origin/main');
    c.git('checkout', '-q', '-b', 'try', 'trunk');
    c.commit({ '.gstack/pregate.json': null });
    c.commit({ '.gstack/pregate.json': '{"sealed": oops' });
    c.git('push', '-q', '--no-verify', 'origin', 'try');
    c.git('checkout', '-q', 'results');
    c.git('merge', '-q', 'trunk', '-m', 'merge');
    c.git('checkout', '-q', '-b', 'a-waiver', 'trunk');
    c.commit({ '.gstack/sealed-allow.tsv': `sealed.path\theldout/answers.json\t${sealed}\treviewed\n` });
    c.git('push', '-q', '--no-verify', 'origin', 'a-waiver');
    c.git('checkout', '-q', 'results');
    refused(c, 'fork', FORK);
    refused(c, 'origin', ORIGIN);
  });

  test("an exemption counts only while the fork's main and the project's both have it", () => {
    const c = clone(policy(), { 'contributor/evals': 'PUBLIC', 'acme/evals': 'PUBLIC' });
    c.addRemote('fork', FORK, 'main');
    c.git('checkout', '-q', 'main');
    c.commit(policy({ allow_paths: ['heldout/answers.json'] }));
    c.git('push', '-q', '--no-verify', 'origin', 'main');
    c.git('checkout', '-q', 'results');
    c.commit(SECRET);
    refused(c, 'fork', FORK);
    c.git('push', '-q', '--no-verify', 'fork', 'main');
    passes(c, 'fork');
  });

  test("an exemption in an old upstream main doesn't loosen origin's", () => {
    const c = clone(policy({ allow_paths: ['heldout/answers.json'] }), { 'acme/evals': 'PUBLIC' });
    c.addRemote('upstream', GITLAB, 'main');
    c.git('checkout', '-q', 'main');
    c.commit(policy());
    c.git('push', '-q', '--no-verify', 'origin', 'main');
    c.git('checkout', '-q', 'results');
    c.commit(SECRET);
    refused(c, 'origin', ORIGIN);
  });

  test("an exemption that origin's main took back doesn't live on in the fork's older main", () => {
    const c = clone(policy({ allow_paths: ['heldout/answers.json'] }), { 'contributor/evals': 'PUBLIC' });
    c.addRemote('fork', FORK, 'main');
    c.git('checkout', '-q', 'main');
    c.commit(policy());
    c.git('push', '-q', '--no-verify', 'origin', 'main');
    c.git('checkout', '-q', 'results');
    c.commit(SECRET);
    refused(c, 'fork', FORK);
  });

  test("a waiver counts on a push to a fork only while origin's main has it", () => {
    const c = clone(policy(), { 'contributor/evals': 'PUBLIC' });
    const sealed = c.commit(SECRET);
    c.git('checkout', '-q', 'main');
    const waived = c.commit({ '.gstack/sealed-allow.tsv': `sealed.path\theldout/answers.json\t${sealed}\treviewed\n` });
    c.git('push', '-q', '--no-verify', 'origin', 'main');
    c.addRemote('fork', FORK, 'main');
    c.git('checkout', '-q', 'results');
    expect(c.check('--remote', 'fork').out).toStartWith('SEALED: clear findings=0 commits=1 skipped=0 visibility=public waived=1');
    c.git('checkout', '-q', 'main');
    c.git('reset', '-q', '--hard', `${waived}^`);
    c.git('push', '-q', '--no-verify', '--force', 'origin', 'main');
    c.git('checkout', '-q', 'results');
    refused(c, 'fork', FORK);
  });
});

/** The other common layout: `origin` is the contributor's own copy, `upstream` the project it was made from. */
describe('a clone whose origin is the fork', () => {
  const contributor = (gh: Record<string, 'PUBLIC' | 'PRIVATE'>, origin = GITLAB) => {
    const c = clone(PRIVATE, gh, origin);
    c.addRemote('upstream', ORIGIN, 'main');
    return c;
  };

  test("the project's private setting doesn't speak for it", () => {
    const c = contributor({});
    c.commit(SECRET);
    refused(c, 'origin', GITLAB);
    passes(c, 'upstream', 'warned');
  });

  test("a private setting that the project has dropped since doesn't live on in the fork's older main", () => {
    const c = clone(PRIVATE, {}, GITLAB);
    c.git('checkout', '-q', 'main');
    c.commit(policy({ visibility: 'public' }));
    c.addRemote('upstream', ORIGIN, 'main');
    c.git('checkout', '-q', 'results');
    c.commit(SECRET);
    refused(c, 'origin', GITLAB);
  });

  test('a private setting that origin added itself still counts', () => {
    const c = clone(PRIVATE, {}, GITLAB);
    c.git('checkout', '-q', '--orphan', 'project');
    c.commit(policy());
    c.addRemote('upstream', ORIGIN, 'project:main');
    c.git('checkout', '-q', 'results');
    c.commit(SECRET);
    passes(c, 'origin', 'warned');
  });

  test("the project's policy counts while the fork's main is older", () => {
    const c = clone({}, { 'contributor/evals': 'PUBLIC' }, FORK);
    c.commit(SECRET);
    c.git('checkout', '-q', 'main');
    c.commit(policy());
    c.addRemote('upstream', ORIGIN, 'main');
    c.git('checkout', '-q', 'results');
    refused(c, 'origin', FORK);
  });

  test('without a remote called origin, upstream is the one the setting speaks for', () => {
    const c = contributor({});
    c.git('remote', 'rename', 'origin', 'mine');
    c.commit(SECRET);
    refused(c, 'mine', GITLAB);
    passes(c, 'upstream', 'warned');
  });
});

describe('gstack-pregate sealed without a remote', () => {
  test('checks where git takes the branch too, unless origin is named', () => {
    const c = clone(PRIVATE, { 'acme/evals': 'PRIVATE', 'contributor/evals': 'PUBLIC' });
    c.addRemote('fork', FORK, 'main');
    c.commit({ 'notes.md': 'n\n' });
    c.git('push', '-q', '--no-verify', '-u', 'fork', 'results');
    expect(c.check().err).toContain('git takes results to fork unless you name another remote: clear there');
    c.commit(SECRET);
    const both = c.check();
    expect(both.code, both.out).toBe(1);
    expect(both.err).toContain('git takes results to fork unless you name another remote: refused there');
    const one = c.check('--remote', 'origin');
    expect(one.code, one.err).toBe(0);
    expect(one.out).toStartWith('SEALED: warned ');
  });

  test.each([
    ['the clone fetches only main of the fork', ['config', 'remote.fork.fetch', '+refs/heads/main:refs/remotes/fork/main'], 'refs/heads/results'],
    ['git sets the upstream by itself', ['config', 'push.autoSetupRemote', 'true'], null],
  ])('knows where a plain git push goes when %s', (_, setting, merge) => {
    const c = clone(PRIVATE, { 'acme/evals': 'PRIVATE', 'contributor/evals': 'PUBLIC' });
    c.addRemote('fork', FORK, 'main');
    c.git(...setting);
    c.git('config', 'branch.results.remote', 'fork');
    if (merge) c.git('config', 'branch.results.merge', merge);
    c.commit(SECRET);
    const r = c.check();
    expect(r.code, r.out).toBe(1);
    expect(r.err).toContain('git takes results to fork');
  });

  test("a branch made from another remote's main is checked for origin, and the other remote is named", () => {
    const c = clone(PRIVATE, { 'acme/evals': 'PRIVATE', 'contributor/evals': 'PUBLIC' });
    c.addRemote('fork', FORK, 'main');
    c.git('checkout', '-q', '-b', 'topic', 'fork/main');
    c.commit(SECRET);
    const r = c.check();
    expect(r.code, r.err).toBe(0);
    expect(r.out).toStartWith('SEALED: warned ');
    expect(r.err).toContain('topic tracks fork; before you send it there: --remote fork');
  });

  test('without a remote called origin it checks upstream', () => {
    const c = clone(PRIVATE, { 'acme/evals': 'PRIVATE' });
    c.git('remote', 'rename', 'origin', 'upstream');
    c.addRemote('mine', FORK);
    c.commit({ 'notes.md': 'n\n' });
    const r = c.check();
    expect(r.code, r.err).toBe(0);
    expect(r.out).toStartWith('SEALED: clear findings=0 commits=1 ');
  });

  test('checks the only remote, whatever it is called, and says when a name is none', () => {
    const c = clone(PRIVATE, {});
    c.git('remote', 'rename', 'origin', 'work');
    c.commit(SECRET);
    const r = c.check();
    expect(r.code, r.err).toBe(0);
    expect(r.out).toStartWith('SEALED: warned ');
    const none = c.check('--remote', 'origin');
    expect(none.code).toBe(2);
    expect(none.err).toContain("origin isn't one of this repository's remotes");
  });
});

describe("the policy's private setting is no proof about another repository", () => {
  test('a public fork whose main carries the setting is refused, a private one gets the warning', () => {
    const open = clone(PRIVATE, { 'contributor/evals': 'PUBLIC' });
    open.addRemote('fork', FORK, 'main');
    open.commit(SECRET);
    refused(open, 'fork', FORK);
    const closed = clone(PRIVATE, { 'contributor/evals': 'PRIVATE' });
    closed.addRemote('fork', FORK, 'main');
    closed.commit(SECRET);
    expect(passes(closed, 'fork', 'warned')).toContain('warning');
  });

  test('a public copy that is origin is refused too, once GitHub says it is public', () => {
    const c = clone(PRIVATE, { 'acme/evals': 'PUBLIC' });
    c.commit(SECRET);
    refused(c, 'origin', ORIGIN);
  });

  test.each(['ssh://git@github.com:22/acme/evals.git', 'git@GitHub.com:acme/evals.git', 'git@github-work:acme/evals.git'])('GitHub is asked about %s as well', address => {
    const c = clone(PRIVATE, { 'acme/evals': 'PUBLIC' });
    c.git('remote', 'set-url', 'origin', address);
    for (const host of ['GitHub.com', 'github-work']) c.aka(host, 'github.com');
    c.commit(SECRET);
    const pushed = c.push('origin', 'results');
    expect(pushed.code, pushed.err).toBe(1);
    expect(pushed.err).toContain('visibility: public');
    expect(c.check().code).toBe(1);
    expect(c.leaked(ORIGIN)).toBe(false);
  });

  test('a repository that answers without a sign-in is public, whatever the setting says, when gh cannot tell', async () => {
    let answer: 'files' | 'empty' | 'page' | 'sign-in' = 'files';
    const pkt = (line: string) => (line.length + 4).toString(16).padStart(4, '0') + line;
    const c = clone(PRIVATE, {}, GITLAB);
    c.run('git', ['update-server-info'], c.serverPath(GITLAB));
    const web = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: req => {
      const file = path.join(c.serverPath(GITLAB), new URL(req.url).pathname.replace('/evals.git', ''));
      if (answer === 'empty') return new Response(`${pkt('# service=git-upload-pack\n')}0000${pkt(`${'0'.repeat(40)} capabilities^{}\0agent=x\n`)}0000`, { headers: { 'Content-Type': 'application/x-git-upload-pack-advertisement' } });
      if (answer === 'page') return new Response('<p>Sign in to continue</p>', { headers: { 'Content-Type': 'text/html' } });
      if (answer === 'sign-in') return new Response('', { status: 401, headers: { 'WWW-Authenticate': 'Basic' } });
      return fs.existsSync(file) ? new Response(Bun.file(file)) : new Response('', { status: 404 });
    } });
    try {
      const url = `http://127.0.0.1:${web.port}/evals.git`;
      c.git('remote', 'set-url', 'origin', url);
      c.commit(SECRET);
      for (answer of ['files', 'empty'] as const) {
        const strangers = await c.checkLater();
        expect(strangers.code, strangers.err).toBe(1);
        expect(strangers.err).toContain(`visibility: public; ${url} answers without a sign-in`);
      }
      for (answer of ['page', 'sign-in'] as const) {
        const own = await c.checkLater();
        expect(own.code, `${answer}: ${own.err}`).toBe(0);
        expect(own.out).toStartWith('SEALED: warned ');
      }
    } finally { web.stop(true); }
  });

  test("origin's public setting counts when it pushes to another spelling of its address", () => {
    const c = clone(policy({ visibility: 'public' }), { 'acme/evals': 'PRIVATE' });
    c.git('checkout', '-q', '--orphan', 'old');
    c.git('rm', '-rqf', '.');
    c.commit(SECRET);
    c.git('remote', 'set-url', '--push', 'origin', 'git@github.com:acme/evals');
    fs.symlinkSync(c.serverPath(ORIGIN), c.serverPath(ORIGIN).replace(/\.git$/, ''));
    const pushed = c.push('origin', 'old');
    expect(pushed.code, pushed.err).toBe(1);
    expect(pushed.err).toContain(REFUSED);
    expect(c.leaked(ORIGIN)).toBe(false);
  });

  test("origin with a push address of its own is judged by where it pushes", () => {
    const c = clone(PRIVATE, { 'acme/evals': 'PRIVATE', 'contributor/evals': 'PUBLIC' });
    c.addRemote('fork', FORK, 'main');
    c.git('remote', 'set-url', '--push', 'origin', FORK);
    c.commit(SECRET);
    refused(c, 'origin', FORK);
  });

  test('a fork nobody can confirm is refused, and the command in the message lets that one repository through', () => {
    const c = clone(PRIVATE);
    c.addRemote('fork', GITLAB, 'main');
    c.addRemote('public', FORK, 'main');
    c.commit(SECRET);
    const said = refused(c, 'fork', GITLAB);
    const next = /git config --add gstack\.sealed\.privateRemote (\S+)/.exec(said);
    expect(next?.[1]).toBe('gitlab.com/contributor/evals');
    c.git(...next![0].split(' ').slice(1));
    passes(c, 'fork', 'warned');
    refused(c, 'public', FORK);
  });

  test("that setting doesn't cover a repository GitHub calls public", () => {
    const c = clone(PRIVATE, { 'contributor/evals': 'PUBLIC' });
    c.addRemote('fork', FORK, 'main');
    c.git('config', 'gstack.sealed.privateRemote', FORK);
    c.commit(SECRET);
    refused(c, 'fork', FORK);
  });
});

describe('what stays as it was', () => {
  test("sealed files still reach one's own private origin with a warning, whether or not gh can answer", () => {
    for (const [origin, gh] of [[ORIGIN, { 'acme/evals': 'PRIVATE' }], [ORIGIN, {}], [GITLAB, {}]] as Array<[string, Record<string, 'PRIVATE'>]>) {
      const c = clone(PRIVATE, gh, origin);
      c.commit(SECRET);
      expect(passes(c, 'origin', 'warned')).toContain('warning');
    }
  });

  test('a private origin fetched one way and pushed to another is still one repository, offline too', () => {
    const c = clone(PRIVATE);
    c.aka('github-work', 'github.com');
    c.git('remote', 'set-url', 'origin', 'https://github.com/acme/evals.git');
    c.git('remote', 'set-url', '--push', 'origin', 'git@github-work:acme/evals.git');
    c.commit(SECRET);
    passes(c, 'origin', 'warned');
    fs.rmSync(c.serverPath(ORIGIN), { recursive: true });
    const offline = c.check();
    expect(offline.code, offline.err).toBe(0);
    expect(offline.out).toStartWith('SEALED: warned ');
  });

  test('a push with nothing sealed in it to a private origin asks gh nothing', () => {
    const c = clone(PRIVATE, { 'acme/evals': 'PRIVATE' });
    c.commit({ 'notes.md': 'n\n' });
    c.reset();
    passes(c, 'origin');
    expect(c.ghCalls()).toBe(0);
  });

  test('without a sealed setting the check sends nothing at all', () => {
    const c = clone({}, { 'acme/evals': 'PUBLIC' });
    c.commit(SECRET);
    c.reset();
    const r = c.check();
    expect(r.code, r.err).toBe(0);
    expect(r.out).toStartWith('SEALED: no-policy ');
    expect([c.network(), c.ghCalls()]).toEqual([0, 0]);
  });

  test("offline, the check judges origin by the clone's last fetch of main and says so; a fork stops it", () => {
    const c = clone(PRIVATE);
    c.addRemote('fork', FORK, 'main');
    c.commit({ 'notes.md': 'n\n' });
    fs.rmSync(path.dirname(path.dirname(c.serverPath(ORIGIN))), { recursive: true });
    const own = c.check();
    expect(own.code, own.err).toBe(0);
    expect(own.out).toStartWith('SEALED: clear findings=0 commits=1 ');
    expect(own.err).toContain("origin couldn't be asked");
    const fork = c.check('--remote', 'fork');
    expect(fork.code).not.toBe(0);
    expect(fork.err).toContain("fork couldn't be asked which commits it already has");
  });
});
