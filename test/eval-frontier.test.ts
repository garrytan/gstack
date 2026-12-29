import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import roster from '../lib/eval-frontier.json';
import { checkFrontier, listModels, propose } from '../scripts/eval-frontier';
import { censusArmEnv } from '../crew/scripts/census-arms';
import { resolveEvalModel } from '../lib/eval-model';

test('live capture, judge and Codex census use the eval roster', () => {
  expect(resolveEvalModel('capture', null, {})).toBe(roster.models['anthropic/opus']);
  expect(resolveEvalModel('judge', null, {})).toBe(roster.models['anthropic/fable']);
  expect(censusArmEnv('codex-astra').GSTACK_CODEX_MODEL).toBe(roster.models['openai/frontier']);
});

describe('provider model list check', () => {
  test('chooses newer numeric versions only within an exact family and reports unfamiliar OpenAI tiers', () => {
    const result = propose([
      { provider: 'anthropic', ids: ['claude-opus-5-10', 'claude-opus-5-9', 'claude-sonnet-5-5', 'claude-fable-6-preview'] },
      { provider: 'openai', ids: ['gpt-7-sol', 'gpt-6.9-astra-pro', 'gpt-6.4-astra', 'gpt-7-other', 'gpt-7-astra-20270101'] },
      { provider: 'google', ids: ['gemini-5-neon', 'gemini-4.1-carbon', 'gemini-6-neon-latest', 'claude-haiku-9'] },
    ]);
    expect(result.models).toEqual({ ...roster.models, 'anthropic/opus': 'claude-opus-5-10',
      'openai/frontier': 'gpt-6.4-astra', 'google/frontier': 'gemini-5-neon', 'google/judge': 'gemini-4.1-carbon' });
    expect(result.warnings).toContain('Review new OpenAI family manually: gpt-7-other');
    expect(result.changed).toBe(true);
  });

  test('a new family name from any provider becomes a proposal, once', () => {
    const lists = [
      { provider: 'anthropic' as const, ids: ['claude-opus-5-6', 'claude-saga-6', 'claude-3-5-haiku-20241022', 'claude-haiku-4-5-20251001'] },
      { provider: 'openai' as const, ids: ['gpt-6.3-astra', 'gpt-6.3-nova', 'gpt-6.3-astra-healthcare', 'gpt-5.4-mini', 'gpt-image-2.6-flare'] },
      { provider: 'google' as const, ids: ['gemini-4-neon', 'gemini-4-xenon', 'gemini-4-argon', 'gemini-3.1-flash-lite', 'gemini-embedding-001'] },
    ];
    const result = propose(lists);
    expect(result.changed).toBe(true);
    expect(result.models).toEqual(roster.models);
    expect(result.unplaced).toEqual([...roster.unplaced, 'claude-saga-6', 'gemini-4-xenon', 'gpt-6.3-nova']);
    expect(result.warnings).toContain('New model family without an eval seat: claude-saga-6');
    expect(propose(lists.map(l => ({ ...l, ids: l.ids.filter(id => !/saga|nova|xenon/.test(id)) }))).changed).toBe(false);
  });

  test('Google live-audio and transcription models are not new families', () => {
    expect(propose([{ provider: 'google', ids: ['gemini-3.5-transcribe', 'gemini-3.8-live', 'gemini-4-live', ...Object.values(roster.models)] }]).changed).toBe(false);
  });

  test('a bare OpenAI name is new only above the current Astra, and is reported once', () => {
    const lists = [{ provider: 'openai' as const,
      ids: ['gpt-7', 'gpt-6.4', 'gpt-6.3', 'gpt-6', 'gpt-5', 'gpt-5.4', 'gpt-4', 'gpt-7-2027-01-01', roster.models['openai/frontier']] }];
    const result = propose(lists);
    expect(result.changed).toBe(true);
    expect(result.models).toEqual(roster.models);
    expect(result.unplaced).toEqual([...roster.unplaced, 'gpt-6.4', 'gpt-7']);
    expect(propose([{ ...lists[0]!, ids: lists[0]!.ids.filter(id => !['gpt-7', 'gpt-6.4'].includes(id)) }]).changed).toBe(false);
  });

  test('no proposal for equal, older, malformed or unavailable lists; no provider secrets in the report', async () => {
    const result = await checkFrontier({ OPENAI_API_KEY: 'stub', ANTHROPIC_API_KEY: 'stub', GEMINI_API_KEY: 'stub' }, async (url, init) => {
      expect(init.redirect).toBe('error');
      if (url.includes('openai.com')) throw new Error('stub');
      if (url.includes('googleapis.com')) return Response.json({ models: [{}] });
      return Response.json({ data: [{ id: 'claude-opus-5-6' }, { id: 'claude-haiku-5-4' }, { id: 'claude-fable-6\n::warning::stub' }] });
    });
    expect(result.models).toEqual(roster.models);
    expect(result.changed).toBe(false);
    expect(result.warnings.join()).toContain('google: model list unavailable');
    expect(JSON.stringify(result)).not.toContain('stub');
  });

  test('keeps pagination tokens on their own host and strips only the Google resource prefix', async () => {
    const requested: string[] = [];
    const result = await listModels('google', { GEMINI_API_KEY: 'test-key' }, async (url, init) => {
      requested.push(url);
      expect(init.headers).toEqual({ 'x-goog-api-key': 'test-key' });
      expect(init.redirect).toBe('error');
      return requested.length === 1
        ? Response.json({ models: [{ name: 'models/gemini-4-carbon' }], nextPageToken: '&test=2' })
        : Response.json({ models: [{ name: 'models/gemini-5-neon' }] });
    });
    expect(requested[1]).toBe('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000&pageToken=%26test%3D2');
    expect(result.ids).toEqual(['gemini-4-carbon', 'gemini-5-neon']);
  });
});

const sync = Bun.YAML.parse(readFileSync(new URL('../.github/workflows/sync-eval-frontier.yml', import.meta.url), 'utf8')) as {
  on: Record<string, unknown>; permissions: Record<string, string>; jobs: { sync: { if: string; steps: { run: string }[] } };
};

test('the reusable job has no provider secrets, checkout, PR trigger or merge authority step', () => {
  expect(Object.keys(sync.on)).toEqual(['workflow_call']);
  expect(sync.permissions).toEqual({ contents: 'write', 'pull-requests': 'write' });
  expect(sync.jobs.sync.if).toBe("github.event_name == 'schedule' || github.event_name == 'workflow_dispatch'");
  expect(JSON.stringify(sync)).not.toMatch(/checkout@|secrets\.|\/merge\b|force-with-lease/);
});

function checkPublication(...modes: string[]) {
  const script = sync.jobs.sync.steps[0]!.run.split('\n').slice(1).join('\n').split('\nPY')[0];
  const harness = `
import json, os, subprocess, base64, sys
code = sys.stdin.read()
current = json.loads(os.environ['CURRENT'])
def run(mode):
    calls = []
    here = mode in ('upstream', 'stale', 'family', 'badfamily', 'second', 'named')
    gbrain = mode in ('master', 'nondefault', 'queued', 'diverged')
    default = 'master' if gbrain else 'main'
    repo = 'garrytan/gbrain' if gbrain else 'garrytan/gstack' if here else 'garrytan/gbrain-evals'
    os.environ['GITHUB_REPOSITORY'] = repo
    os.environ['GITHUB_SHA'] = 'trigger' if mode in ('queued', 'diverged', 'stale') else 'base'
    os.environ['GITHUB_REF'] = 'refs/heads/' + ('main' if mode == 'nondefault' else default)
    os.environ['ROSTER_PATH'] = 'src/core/eval/frontier-models.json' if gbrain else 'lib/eval-frontier.json' if here else 'eval/runner/frontier-models.json'
    if here:
        proposal = json.loads(json.dumps(current))
        if 'family' in mode or mode in ('second', 'named'): proposal['unplaced'] = ['claude-saga-6 [x](y)' if mode == 'badfamily' else 'claude-saga-6']
        else: proposal['models']['anthropic/opus'] = 'claude-opus-6'
        os.environ['PROPOSAL'] = json.dumps(proposal)
    def request(args, input=None):
        route = args[2]
        if args[1] == 'pr':
            assert args[args.index('--base')+1] == default
            return b'[{"number":7,"isCrossRepository":false,"headRefName":"bot/eval-frontier-older"}]' if mode in ('open', 'second', 'named') else b'[]'
        if route == 'repos/' + repo: return json.dumps(dict(default_branch=default))
        assert mode != 'nondefault', route
        if route == 'repos/' + repo + '/compare/trigger...base?per_page=1':
            assert mode in ('queued', 'diverged')
            return json.dumps(dict(status='ahead' if mode == 'queued' else 'diverged'))
        if input:
            data = json.loads(input)
            calls.append((route,data))
        if route.endswith('?ref=bot/eval-frontier-older'):
            older = json.loads(json.dumps(current))
            if mode == 'open': older['models']['anthropic/opus'] = 'claude-opus-6'
            if mode == 'named': older['unplaced'] = older.get('unplaced', []) + ['claude-saga-6']
            return json.dumps(dict(type='file', size=500, content=base64.b64encode(json.dumps(older).encode()).decode()))
        if '/contents/' in route:
            assert mode not in ('diverged', 'stale')
            item = json.loads(json.dumps(current))
            if not here and route.startswith('repos/' + repo + '/'):
                assert route.endswith('?ref=base')
                item['models']['particle/low-cost'] = 'particle-1'
            elif not here and mode != 'same':
                assert route == 'repos/garrytan/gstack/contents/lib/eval-frontier.json?ref=main'
                item['models']['anthropic/opus'] = {'invalid':'bad\\ncommand', 'wrong':'gemini-5-neon',
                    'downgrade':'claude-opus-5-5'}.get(mode, 'claude-opus-6')
            return json.dumps(dict(type='file', size=500, content=base64.b64encode(json.dumps(item).encode()).decode()))
        if route.endswith('commits/' + default): return b'{"sha":"base","commit":{"tree":{"sha":"tree"}}}'
        if 'matching-refs' in route and mode == 'taken': return b'[{"ref":"another","object":{"sha":"other"}}]'
        if 'matching-refs' in route or 'state=closed' in route: return b'[]'
        if route.endswith('pulls'): return b'{"html_url":"created"}'
        return b'{"sha":"new"}'
    subprocess.check_output = request
    try:
        exec(code, {})
    except SystemExit as stopped:
        assert bool(stopped.code) == (mode in ('badfamily', 'invalid', 'wrong', 'downgrade', 'taken', 'nondefault', 'diverged', 'stale')), mode
    else:
        assert mode not in ('diverged', 'stale')
    if mode in ('update', 'master', 'queued', 'upstream'):
        assert [r.split('/')[-1] for r,_ in calls] == ['trees','commits','refs','pulls']
        assert calls[0][1]['base_tree'] == 'tree'
        assert calls[1][1]['parents'] == ['base']
        files = calls[0][1]['tree']
        assert len(files) == 1 and files[0]['path'] == os.environ['ROSTER_PATH']
        models = json.loads(files[0]['content'])['models']
        assert models['anthropic/opus'] == 'claude-opus-6'
        if not here: assert models['particle/low-cost'] == 'particle-1'
        assert calls[3][1]['base'] == default
    elif mode == 'family':
        assert [r.split('/')[-1] for r,_ in calls] == ['trees','commits','refs','pulls']
        proposed = json.loads(calls[0][1]['tree'][0]['content'])
        assert proposed['unplaced'] == ['claude-saga-6'] and proposed['models'] == current['models']
        assert 'new family without a seat' in calls[3][1]['body'] and 'claude-saga-6' in calls[3][1]['body']
    elif mode == 'second':
        assert [r.split('/')[-1] for r,_ in calls] == ['trees','commits','refs','pulls']
        assert calls[1][1]['parents'] == ['base'] and '#7' in calls[3][1]['body']
        assert json.loads(calls[0][1]['tree'][0]['content'])['unplaced'] == ['claude-saga-6']
    elif mode == 'taken': assert len(calls) == 1 and calls[0][0].endswith('/trees')
    else: assert not calls, mode
for mode in sys.argv[1:]: run(mode)
`;
  const result = spawnSync('python3', ['-I', '-c', harness, ...modes], { timeout: 10_000, encoding: 'utf8', input: script,
    env: { PATH: process.env.PATH, CURRENT: JSON.stringify(roster), GITHUB_STEP_SUMMARY: '/dev/null' } });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout;
}

test.skipIf(process.platform === 'win32')('the real publication script only proposes roster changes, preserves extra seats and never overwrites an existing branch', () => {
  expect(checkPublication('master', 'nondefault', 'same', 'open', 'invalid', 'wrong', 'downgrade', 'taken', 'update', 'upstream')).toContain('created');
});

test.skipIf(process.platform === 'win32')('queued downstream updates read and propose from one newer default-branch commit', () => {
  expect(checkPublication('queued')).toContain('created');
});

test.skipIf(process.platform === 'win32')('a downstream trigger outside the default branch is refused before publication', () => {
  expect(checkPublication('diverged')).not.toContain('created');
});

test.skipIf(process.platform === 'win32')('gstack never publishes a precomputed proposal after main moves', () => {
  expect(checkPublication('stale')).not.toContain('created');
});

test.skipIf(process.platform === 'win32')('the publication script opens a pull request for a new family and refuses a malformed name', () => {
  expect(checkPublication('family')).toContain('created');
  expect(checkPublication('badfamily')).not.toContain('created');
});

test.skipIf(process.platform === 'win32')('an open proposal does not hide a newer model, and a model it already names opens nothing', () => {
  expect(checkPublication('second')).toContain('created');
  expect(checkPublication('named')).not.toContain('created');
});
