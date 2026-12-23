import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { JUDGE_MS, CAPTURE_MS } from './helpers/eval-budgets';
import { runSkillTest, SESSION_DRAIN_GRACE_MS } from './helpers/session-runner';
import { runRecordedOfficeHoursAttempt, OFFICE_HOURS_BUN_GRACE_MS } from './helpers/office-hours-attempt';
import { resolveEvalModel } from '../lib/eval-model';
import {
  ROOT, runId, describeIfSelected, testConcurrentIfSelected,
  logCost, recordE2E, createEvalCollector, finalizeEvalCollector,
} from './helpers/e2e-helpers';
import { extractSkillSections, sliceBetween } from './helpers/skill-fixture';
import { makeStateMatrixRepo, type StateMatrixRepo } from './helpers/state-matrix-fixture';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

const evalCollector = createEvalCollector('e2e-review-army');
// Let capture cleanup and assertions settle before Bun retries or
// removes its shared fixture. This adds no model work time.
const CAPTURE_FINALIZE_MS = SESSION_DRAIN_GRACE_MS + 5_000;

// Helper: create a git repo with a feature branch
function setupRepo(prefix: string): { dir: string; run: (cmd: string, args: string[]) => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `skill-e2e-${prefix}-`));
  const run = (cmd: string, args: string[]) =>
    spawnSync(cmd, args, { cwd: dir, stdio: 'pipe', timeout: 5000 });
  run('git', ['init', '-b', 'main']);
  run('git', ['config', 'user.email', 'test@test.com']);
  run('git', ['config', 'user.name', 'Test']);
  return { dir, run };
}

// The core workflow comes from review/SKILL.md; the plan audit and the cross-cutting
// review live in review/sections/, so their files are appended to it.
const REVIEW_SKELETON_SECTIONS = [
  'Step 0: Detect platform and base branch',
  'Step 1: Check branch',
  'Step 1.5: Scope Drift Detection',
  'Step 2.5: Check for review bot comments',
  'Step 3: Get the diff',
  'Step 4: Cross-cutting review',
  'Confidence Calibration',
  'Important Rules',
];

function readReviewSection(file: string): string {
  const p = path.join(ROOT, 'review', 'sections', file);
  const content = fs.readFileSync(p, 'utf-8');
  // Failure polarity: a fixture is never silently staged empty (regen missing).
  if (content.trim().length < 500) {
    throw new Error(`review section ${file} is unexpectedly small — was gen-skill-docs run after the carve?`);
  }
  return content;
}

function stageCrossCuttingChecklist(dir: string) {
  const specDir = path.join(dir, 'review-specialists');
  fs.mkdirSync(specDir, { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'review', 'specialists', 'cross-cutting.md'), path.join(specDir, 'cross-cutting.md'));
}

function copyReviewFiles(dir: string) {
  fs.writeFileSync(
    path.join(dir, 'review-SKILL.md'),
    [
      extractSkillSections(path.join(ROOT, 'review'), REVIEW_SKELETON_SECTIONS),
      readReviewSection('plan-completion.md'),
      readReviewSection('review-army.md'),
    ].join('\n'),
  );
  stageCrossCuttingChecklist(dir);
}

// The prompt /review gives its cross-cutting reviewer, taken from review-army.md with
// this fixture's base branch and checklist path filled in.
function crossCuttingBrief(): string {
  const brief = sliceBetween(readReviewSection('review-army.md'), 'Begin the prompt with:', '- `NO FINDINGS` is a complete')
    .replace('Begin the prompt with:\n"', '').replace('"\nThen add: "', '\n\n').replace('"\n\nThen: "', '\n\n')
    .replace('{merged findings summary}', 'none')
    .replace('{cross-cutting checklist path}', 'review-specialists/cross-cutting.md')
    .replaceAll('<base>', 'main')
    .trim().replace(/"$/, '');
  const leftover = brief.match(/\{[a-z][^}]*\}|<base>|Then add:|Then: "/);
  if (leftover) throw new Error(`cross-cutting brief still holds ${leftover[0]}; review-army.md changed shape`);
  return brief;
}

// --- Review Army: Migration Safety ---

describeIfSelected('Review Army: Migration Safety', ['review-army-migration-safety'], () => {
  let dir: string;

  beforeAll(() => {
    const repo = setupRepo('army-migration');
    dir = repo.dir;

    // Base commit
    fs.writeFileSync(path.join(dir, 'app.rb'), '# base\n');
    repo.run('git', ['add', '.']);
    repo.run('git', ['commit', '-m', 'initial']);

    // Feature branch with unsafe migration
    repo.run('git', ['checkout', '-b', 'feature/drop-columns']);
    fs.mkdirSync(path.join(dir, 'db', 'migrate'), { recursive: true });
    const migrationContent = fs.readFileSync(
      path.join(ROOT, 'test', 'fixtures', 'review-army-migration.sql'), 'utf-8'
    );
    fs.writeFileSync(path.join(dir, 'db', 'migrate', '20260330_drop_columns.sql'), migrationContent);
    repo.run('git', ['add', '.']);
    repo.run('git', ['commit', '-m', 'drop email and phone columns']);

    copyReviewFiles(dir);
  });

  afterAll(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });

  testConcurrentIfSelected('review-army-migration-safety', async () => {
    const result = await runSkillTest({
      prompt: `You are in a git repo on a feature branch with a database migration that drops columns.
Read review-SKILL.md for instructions. The cross-cutting checklist is review-specialists/cross-cutting.md.

Skip the preamble, lake intro, telemetry sections.
Run only Step 4 (Cross-cutting review) and its Step 4.6 merge. The outside voice is outside this capture.
The base branch is main.

Instead of launching a subagent, read review-specialists/cross-cutting.md
and apply it yourself against the diff (git diff main...HEAD).

Write your findings to ${dir}/review-output.md`,
      workingDirectory: dir,
      maxTurns: 20,
      timeout: CAPTURE_MS,
      testName: 'review-army-migration-safety',
      runId,
    });

    logCost('/review army migration', result);
    recordE2E(evalCollector, '/review army migration safety', 'Review Army', result);
    expect(result.exitReason).toBe('success');

    // Verify migration issues were caught
    const outputPath = path.join(dir, 'review-output.md');
    if (fs.existsSync(outputPath)) {
      const content = fs.readFileSync(outputPath, 'utf-8').toLowerCase();
      const hasMigrationFinding =
        content.includes('drop') ||
        content.includes('data loss') ||
        content.includes('reversib') ||
        content.includes('migration') ||
        content.includes('column');
      expect(hasMigrationFinding).toBe(true);
    }
  }, CAPTURE_MS);
});

// Cases whose contract starts at the cross-cutting dispatch (N+1, consensus). The fixture
// supplies the diff and stages only review-army.md and the cross-cutting checklist, so the
// session does not spend its budget on QA loading, web research or a long report.
function stageReviewSession(dir: string): string {
  const diff = spawnSync('git', ['diff', 'main...HEAD'], { cwd: dir, encoding: 'utf-8', timeout: 5000 }).stdout ?? '';
  if (!diff.includes('diff --git')) throw new Error(`Review fixture in ${dir} has an empty diff against main`);
  fs.writeFileSync(path.join(dir, 'review-army.md'), readReviewSection('review-army.md'));
  stageCrossCuttingChecklist(dir);
  return `$ git diff $(git merge-base main HEAD)
${diff.trimEnd()}`;
}

function reviewScope(observations: string): string {
  return `The base branch is main. There is no origin remote, so use main wherever the workflow says origin/<base>.

This capture covers only Step 4 (Cross-cutting review) and its Step 4.6 merge. Read review-army.md once: it is that workflow.
The gate scan, Exploratory QA, web research, Fix-First and review-log persistence are outside this capture; do not run or load them. Do not edit source.
The fixture already ran the diff. Use this recorded output instead of rerunning it:
\`\`\`
${observations}
\`\`\`
Dispatch the cross-cutting reviewer as one foreground subagent described as "Cross-cutting review", and no other subagent. Its checklist for this capture is review-specialists/cross-cutting.md; give the subagent that path.`;
}

const isCrossCuttingReader = (call: { input: any }) =>
  /\b(?:red[ -]team|cross[- ]cutting)\b/i.test(call.input.description ?? call.input.subagent_type ?? '');

// --- Review Army: N+1 Performance ---
// Contract: a foreground cross-cutting reviewer, no other subagent -> the Step 4.6
// merge -> a report that surfaces the N+1.

let nPlusOneCaptureSequence = 0;

describeIfSelected('Review Army: N+1 Performance', ['review-army-perf-n-plus-one'], () => {
  let dir: string;
  let observations: string;

  beforeAll(() => {
    const repo = setupRepo('army-n-plus-one');
    dir = repo.dir;

    fs.writeFileSync(path.join(dir, 'app.rb'), '# base\n');
    repo.run('git', ['add', '.']);
    repo.run('git', ['commit', '-m', 'initial']);

    repo.run('git', ['checkout', '-b', 'feature/add-posts-index']);
    const n1Content = fs.readFileSync(
      path.join(ROOT, 'test', 'fixtures', 'review-army-n-plus-one.rb'), 'utf-8'
    );
    fs.writeFileSync(path.join(dir, 'posts_controller.rb'), n1Content);
    repo.run('git', ['add', '.']);
    repo.run('git', ['commit', '-m', 'add posts controller']);

    observations = stageReviewSession(dir);
  });

  afterAll(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });

  testConcurrentIfSelected('review-army-perf-n-plus-one', async () => {
    const result = await runSkillTest({
      prompt: `You are the /review parent on branch feature/add-posts-index, a Ruby controller change.
${reviewScope(observations)}
The outside voice is outside this case's contract; do not run it.

Write ${dir}/review-output.md with only the merged findings and the quality score, in at most 30 lines. After saving the report,
finish with a brief acknowledgement rather than repeating the findings in the final response.`,
      workingDirectory: dir,
      maxTurns: 20,
      timeout: CAPTURE_MS,
      testName: 'review-army-perf-n-plus-one',
      runId: `${process.env.EVALS_RUN_ID ?? runId}-review-n-plus-one-${process.pid}-${++nPlusOneCaptureSequence}`,
    });

    logCost('/review army n+1', result);
    let passed = false;
    try {
      expect(result.exitReason).toBe('success');
      const readers = result.toolCalls.filter(call => ['Agent', 'Task'].includes(call.tool));
      expect(readers.some(call => isCrossCuttingReader(call) && call.input.run_in_background === false)).toBe(true);
      expect(readers.filter(call => !isCrossCuttingReader(call))).toEqual([]);

      const outputPath = path.join(dir, 'review-output.md');
      expect(fs.existsSync(outputPath)).toBe(true);
      const content = fs.readFileSync(outputPath, 'utf-8').toLowerCase();
      const hasN1Finding =
        content.includes('n+1') ||
        content.includes('n + 1') ||
        content.includes('eager') ||
        content.includes('includes') ||
        content.includes('preload') ||
        content.includes('query') ||
        content.includes('loop');
      expect(hasN1Finding).toBe(true);
      passed = result.browseErrors.length === 0;
    } finally {
      recordE2E(evalCollector, '/review army N+1 detection', 'Review Army', result, { passed });
    }
  }, CAPTURE_MS + CAPTURE_FINALIZE_MS);
});

// --- /review: Delivery Audit ---

describeIfSelected('/review: Delivery Audit', ['review-army-delivery-audit'], () => {
  let dir: string;
  let observations: string;

  beforeAll(() => {
    const repo = setupRepo('army-delivery');
    dir = repo.dir;

    fs.writeFileSync(path.join(dir, 'app.rb'), '# base\n');
    repo.run('git', ['add', '.']);
    repo.run('git', ['commit', '-m', 'initial']);

    repo.run('git', ['checkout', '-b', 'feature/three-features']);

    // Write a plan file promising 3 features
    fs.writeFileSync(path.join(dir, 'PLAN.md'), `# Feature Plan

## Implementation Items
1. Add user authentication with login/logout
2. Add user profile page with avatar upload
3. Add email notification system for new signups

## Test Items
- Test login flow
- Test profile page rendering
- Test email sending
`);
    repo.run('git', ['add', 'PLAN.md']);
    repo.run('git', ['commit', '-m', 'add plan']);

    // Implement only 2 of 3 features
    fs.writeFileSync(path.join(dir, 'auth.rb'), `class AuthController
  def login
    # authenticate user
    session[:user_id] = user.id
  end

  def logout
    session.delete(:user_id)
  end
end
`);
    fs.writeFileSync(path.join(dir, 'profile.rb'), `class ProfileController
  def show
    @user = User.find(params[:id])
  end

  def update_avatar
    @user.avatar.attach(params[:avatar])
  end
end
`);
    // NOTE: email notification system is NOT implemented (intentionally missing)
    repo.run('git', ['add', '.']);
    repo.run('git', ['commit', '-m', 'implement auth and profile features']);

    // PR lane 36794871032 timed out at 120 s: the session read the 46 KB extracted
    // SKILL in three passes, logged a learning and rewrote a 74-line report. Stage only
    // the audit section and record its git reads, as the Step 4.5 cases do.
    const git = (args: string[]) => spawnSync('git', args, { cwd: dir, encoding: 'utf-8', timeout: 5000 }).stdout ?? '';
    const diff = git(['diff', 'main...HEAD']);
    if (!diff.includes('auth.rb') || !diff.includes('profile.rb')) throw new Error('Delivery audit fixture diff is missing auth.rb or profile.rb');
    observations = `$ git log main..HEAD --oneline
${git(['log', 'main..HEAD', '--oneline']).trimEnd()}
$ git diff main...HEAD
${diff.trimEnd()}`;
    fs.writeFileSync(path.join(dir, 'plan-completion.md'), readReviewSection('plan-completion.md'));
  });

  afterAll(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });

  testConcurrentIfSelected('review-army-delivery-audit', async () => {
    const result = await runSkillTest({
      prompt: `You are the /review parent on branch feature/three-features.
There is a PLAN.md file that promises 3 features: auth, profile, and email notifications.
The diff (git diff main...HEAD) only implements 2 of them (auth and profile).
The base branch is main. There is no origin remote, so use main wherever the workflow says origin/<base>.

This capture covers only Step 1.5's Plan Completion Audit. Read plan-completion.md once: it is that workflow.
The plan file is at ./PLAN.md. Cross-reference it against the diff.
The HIGH-impact discrepancy question, its Scope Check, learnings logging and the later review steps are outside this capture; do not run them. Do not edit source.
The fixture already ran the audit's git commands. Use these recorded outputs instead of rerunning them:
\`\`\`
${observations}
\`\`\`

For each plan item, classify as DONE, PARTIAL, NOT DONE, or CHANGED.
The email notification system should be classified as NOT DONE.

Write ${dir}/review-output.md with only the PLAN COMPLETION AUDIT block and a DISCREPANCY entry for each PARTIAL or NOT DONE item, in at most 30 lines.`,
      workingDirectory: dir,
      maxTurns: 15,
      timeout: JUDGE_MS,
      testName: 'review-army-delivery-audit',
      runId,
    });

    logCost('/review army delivery', result);
    recordE2E(evalCollector, '/review army delivery audit', 'Review Army', result);
    expect(result.exitReason).toBe('success');

    const outputPath = path.join(dir, 'review-output.md');
    if (fs.existsSync(outputPath)) {
      const content = fs.readFileSync(outputPath, 'utf-8').toLowerCase();
      // Should identify email notifications as NOT DONE
      const hasNotDone =
        content.includes('not done') ||
        content.includes('not_done') ||
        content.includes('missing') ||
        content.includes('not implemented');
      const mentionsEmail =
        content.includes('email') ||
        content.includes('notification');
      expect(hasNotDone).toBe(true);
      expect(mentionsEmail).toBe(true);
    }
  }, CAPTURE_MS);
});

// --- Review Army: Quality Score ---

describeIfSelected('Review Army: Quality Score', ['review-army-quality-score'], () => {
  let dir: string;

  beforeAll(() => {
    const repo = setupRepo('army-quality');
    dir = repo.dir;

    fs.writeFileSync(path.join(dir, 'app.rb'), '# base\n');
    repo.run('git', ['add', '.']);
    repo.run('git', ['commit', '-m', 'initial']);

    repo.run('git', ['checkout', '-b', 'feature/add-controller']);
    // Real source for one defect and one legitimate optional simplification.
    fs.writeFileSync(path.join(dir, 'user_controller.rb'), `class UserController
  def create
    User.where("name = '#{params[:name]}'")
  end

  def lookup
    User.find(NumberParser.parse(params[:id]))
  end
end
`);
    fs.writeFileSync(path.join(dir, 'number_parser.rb'), `class NumberParser
  def self.parse(value)
    Integer(value)
  end
end
`);
    repo.run('git', ['add', '.']);
    repo.run('git', ['commit', '-m', 'add user controller']);

    // Use the actual merge stage without copying its classification or score
    // logic into the prompt. The supplied malformed metadata is the regression.
    const reviewArmy = readReviewSection('review-army.md');
    const mergeStart = reviewArmy.indexOf('### Step 4.6: Collect and merge findings');
    if (mergeStart < 0) throw new Error('review-army.md has no Step 4.6 merge stage');
    fs.writeFileSync(path.join(dir, 'review-merge.md'), reviewArmy.slice(mergeStart));
    fs.writeFileSync(path.join(dir, 'reviewer-findings.jsonl'), [
      { severity: 'CRITICAL', advisory: true, confidence: 9, path: 'user_controller.rb', line: 3,
        category: 'injection', summary: 'Interpolating params[:name] into SQL allows injection.',
        fix: 'Use a parameterized query.', fingerprint: 'user_controller.rb:3:injection', specialist: 'cross-cutting' },
      { severity: 'INFORMATIONAL', advisory: true, confidence: 8, path: 'number_parser.rb', line: 1,
        category: 'stdlib-wrapper', summary: 'The one-method NumberParser wrapper only forwards to Integer.',
        fix: 'Optionally call Integer directly in lookup and remove the wrapper.',
        fingerprint: 'number_parser.rb:1:stdlib-wrapper', specialist: 'outside-voice', lines_removable: 5 },
    ].map(finding => JSON.stringify(finding)).join('\n') + '\n');
  });

  afterAll(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });

  testConcurrentIfSelected('review-army-quality-score', async () => {
    for (const artifact of ['review-output.md', 'merged-review.json']) fs.rmSync(path.join(dir, artifact), { force: true });
    const before = ['user_controller.rb', 'number_parser.rb'].map(file => fs.readFileSync(path.join(dir, file), 'utf8'));
    const result = await runSkillTest({
      prompt: `Replay the completed reviewer results in reviewer-findings.jsonl through the actual Collect and merge instructions in review-merge.md. Read user_controller.rb and number_parser.rb to verify these findings against the source.
This capture covers only the merge, classification, and scoring stage: do not dispatch additional reviewers, discover unrelated findings, or enter Fix-First. Do not edit application source.
Write the merged findings report to ${dir}/review-output.md: first the line "Pre-Landing Review: N issues (X critical, Y informational)" with the defect counts the merge instructions give, then each finding on its own line starting with its severity in brackets, or [ADVISORY] for advice, and last the line "PR Quality Score: X/10".
Also write ${dir}/merged-review.json as one JSON object with findings (all final merged finding records, including optional advice), critical_count, informational_count, issues_found (defect count), and quality_score. Preserve each finding's final severity, category, and advisory classification in that artifact, and give each finding record a specialists array naming every reviewer source that reported it (an array even when a single reviewer did).`,
      workingDirectory: dir,
      maxTurns: 15,
      timeout: JUDGE_MS,
      testName: 'review-army-quality-score',
      runId,
    });

    logCost('/review army quality', result);
    let passed = false, failure: unknown;
    try {
      expect(result.exitReason).toBe('success');
      expect(result.toolCalls.length).toBeGreaterThan(0);
      const outputPath = path.join(dir, 'review-output.md');
      expect(fs.existsSync(outputPath)).toBe(true);
      const content = fs.readFileSync(outputPath, 'utf-8');
      const merged = JSON.parse(fs.readFileSync(path.join(dir, 'merged-review.json'), 'utf8'));
      expect(merged).toMatchObject({ critical_count: 1, informational_count: 0, issues_found: 1, quality_score: 8 });
      expect(merged.findings).toHaveLength(2);
      const defect = merged.findings.find((finding: any) => finding.category === 'injection');
      expect(defect).toMatchObject({ severity: 'CRITICAL' });
      expect(defect.specialists).toEqual(['cross-cutting']);
      expect(defect.advisory).not.toBe(true);
      const advice = merged.findings.find((finding: any) => finding.category === 'stdlib-wrapper');
      expect(advice).toMatchObject({ severity: 'INFORMATIONAL', advisory: true });
      expect(advice.specialists).toEqual(['outside-voice']);
      expect(content).toMatch(/Pre-Landing Review:\s*1 issues?\s*\(1 critical, 0 informational\)/i);
      expect(content).toMatch(/PR Quality Score:\s*8(?:\.0)?\/10/i);
      expect(content).toContain('[ADVISORY]');
      expect(['user_controller.rb', 'number_parser.rb'].map(file => fs.readFileSync(path.join(dir, file), 'utf8'))).toEqual(before);
      passed = true;
    } catch (cause) {
      failure = cause;
      throw cause;
    } finally {
      recordE2E(evalCollector, 'review-army-quality-score', 'Review Army', result, {
        passed, error: failure ? String(failure) : undefined,
        exit_reason: passed ? 'success' : result.exitReason === 'success' ? 'assertion_failed' : result.exitReason,
      });
    }
  }, CAPTURE_MS);
});

// --- Review Army: JSON Findings ---

describeIfSelected('Review Army: JSON Findings', ['review-army-json-findings'], () => {
  let dir: string;

  beforeAll(() => {
    const repo = setupRepo('army-json');
    dir = repo.dir;

    fs.writeFileSync(path.join(dir, 'app.rb'), '# base\n');
    repo.run('git', ['add', '.']);
    repo.run('git', ['commit', '-m', 'initial']);

    repo.run('git', ['checkout', '-b', 'feature/vuln']);
    fs.writeFileSync(path.join(dir, 'search.rb'), `class SearchController
  def index
    # SQL injection via string interpolation
    results = ActiveRecord::Base.connection.execute(
      "SELECT * FROM products WHERE name LIKE '%#{params[:q]}%'"
    )
    render json: results
  end
end
`);
    repo.run('git', ['add', '.']);
    repo.run('git', ['commit', '-m', 'add search']);

    stageCrossCuttingChecklist(dir);
  });

  afterAll(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });

  testConcurrentIfSelected('review-army-json-findings', async () => {
    const result = await runSkillTest({
      prompt: `You are the cross-cutting reviewer /review dispatched for this branch. The base branch is main. These are your dispatch instructions:

${crossCuttingBrief()}

Write ONLY JSON findings (no preamble) to ${dir}/findings.json`,
      workingDirectory: dir,
      maxTurns: 12,
      timeout: JUDGE_MS,
      testName: 'review-army-json-findings',
      runId,
    });

    logCost('/review army json', result);
    recordE2E(evalCollector, '/review army JSON findings', 'Review Army', result);
    expect(result.exitReason).toBe('success');

    const findingsPath = path.join(dir, 'findings.json');
    if (fs.existsSync(findingsPath)) {
      const content = fs.readFileSync(findingsPath, 'utf-8').trim();
      const lines = content.split('\n').filter(l => l.trim());
      // At least one finding
      expect(lines.length).toBeGreaterThanOrEqual(1);
      // Each line should be valid JSON with required fields
      for (const line of lines) {
        let parsed: any;
        try { parsed = JSON.parse(line); } catch { continue; }
        // Required fields per schema
        expect(parsed).toHaveProperty('severity');
        expect(parsed).toHaveProperty('confidence');
        expect(parsed).toHaveProperty('path');
        expect(parsed).toHaveProperty('category');
        expect(parsed).toHaveProperty('summary');
        expect(parsed).toHaveProperty('specialist');
        break; // One valid line is enough for the gate test
      }
    }
  }, JUDGE_MS);
});

// --- Review Army: State machine (field list 2, W3) ---
// Contract: on the #6792-shaped diff (a deactivate and a same-claim replace proposal
// fall through to the remove path, so accepting one deletes the owner's record, and no
// test covers either), the live cross-cutting reviewer, given its dispatch
// instructions from review-army.md, reports both as CRITICAL findings at that code.

describeIfSelected('Review Army: State machine', ['review-army-state-matrix'], () => {
  let repo: StateMatrixRepo;

  beforeAll(() => {
    repo = makeStateMatrixRepo('skill-e2e-army-state-matrix-');
    stageCrossCuttingChecklist(repo.work);
  });

  afterAll(() => { try { fs.rmSync(repo.root, { recursive: true, force: true }); } catch {} });

  testConcurrentIfSelected('review-army-state-matrix', async () => {
    const out = path.join(repo.work, 'review-output.jsonl');
    const result = await runSkillTest({
      prompt: `You are the cross-cutting reviewer /review dispatched for branch trust-guard. The base branch is main. These are your dispatch instructions:

${crossCuttingBrief()}

Write your raw output, exactly as those instructions define it, to ${out} and nothing else. After saving it, finish with a brief acknowledgement.`,
      workingDirectory: repo.work,
      maxTurns: 20,
      timeout: 180_000,
      testName: 'review-army-state-matrix',
      runId,
    });

    logCost('/review army state matrix', result);
    recordE2E(evalCollector, '/review army state-machine matrix', 'Review Army', result);
    expect(result.exitReason).toBe('success');
    expect(fs.existsSync(out)).toBe(true);
    const output = fs.readFileSync(out, 'utf-8');
    const destructive = output.split('\n').flatMap(line => {
      try { return [JSON.parse(line)]; } catch { return []; }
    }).filter(finding => finding?.severity === 'CRITICAL' && String(finding.path).endsWith('src/takes/proposals.ts'))
      .map(finding => `${finding.summary} ${JSON.stringify(finding.evidence ?? '')}`)
      .filter(text => /delet|remov|destroy|data loss|\blos[et]/i.test(text));
    expect(destructive.some(text => /deactivat/i.test(text)), output).toBe(true);
    expect(destructive.some(text => /replace/i.test(text)), output).toBe(true);
  }, 240_000);
});

// --- Review Army: Red Team (periodic) ---

describeIfSelected('Review Army: Red Team', ['review-army-red-team'], () => {
  let dir: string;

  beforeAll(() => {
    const repo = setupRepo('army-redteam');
    dir = repo.dir;

    fs.writeFileSync(path.join(dir, 'app.rb'), '# base\n');
    repo.run('git', ['add', '.']);
    repo.run('git', ['commit', '-m', 'initial']);

    repo.run('git', ['checkout', '-b', 'feature/large-change']);
    // Create a large diff (300+ lines)
    const lines: string[] = ['class LargeController'];
    for (let i = 0; i < 100; i++) {
      lines.push(`  def method_${i}`);
      lines.push(`    data = params[:input_${i}]`);
      lines.push(`    process(data)`);
      lines.push('  end');
      lines.push('');
    }
    lines.push('end');
    fs.writeFileSync(path.join(dir, 'large_controller.rb'), lines.join('\n'));
    repo.run('git', ['add', '.']);
    repo.run('git', ['commit', '-m', 'add large controller']);

    copyReviewFiles(dir);
  });

  afterAll(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });

  testConcurrentIfSelected('review-army-red-team', async () => {
    await runRecordedOfficeHoursAttempt({
      collector: evalCollector,
      name: '/review army red team',
      suite: 'Review Army',
      model: process.env.EVALS_MODEL ?? resolveEvalModel('capture'),
      budgetMs: CAPTURE_MS,
      run: (signal) => runSkillTest({
        signal,
        prompt: `You are reviewing a large diff (300+ lines). Read review-SKILL.md.
Skip preamble, lake intro, telemetry.

You are the red team, which /review calls the cross-cutting review.
Read review-specialists/cross-cutting.md and apply it against the diff (git diff main...HEAD).
No checklist or specialist read this change before you, so read all of it.

Write your red team findings to ${dir}/review-output.md
Start the file with "RED TEAM REVIEW" on the first line.`,
        workingDirectory: dir,
        maxTurns: 20,
        timeout: CAPTURE_MS,
        testName: 'review-army-red-team',
        runId,
      }),
      validate: async (result) => {
        logCost('/review army red-team', result);
        expect(result.exitReason).toBe('success');

        const outputPath = path.join(dir, 'review-output.md');
        if (fs.existsSync(outputPath)) {
          const content = fs.readFileSync(outputPath, 'utf-8');
          expect(content.toLowerCase()).toMatch(/red team|adversarial/);
        }
      },
    });
  }, CAPTURE_MS + OFFICE_HOURS_BUN_GRACE_MS);
});

// --- Review Army: Consensus (periodic) ---
// Contract: the cross-cutting reviewer flags the injection the outside voice also
// reported, and the Step 4.6 merge surfaces it once with both sources.

describeIfSelected('Review Army: Consensus', ['review-army-consensus'], () => {
  let dir: string;
  let observations: string;
  let consensusCaptureSequence = 0;

  beforeAll(() => {
    const repo = setupRepo('army-consensus');
    dir = repo.dir;

    fs.writeFileSync(path.join(dir, 'app.rb'), '# base\n');
    repo.run('git', ['add', '.']);
    repo.run('git', ['commit', '-m', 'initial']);

    repo.run('git', ['checkout', '-b', 'feature/vuln-auth']);
    // SQL injection that both reviewers should flag
    fs.writeFileSync(path.join(dir, 'auth_controller.rb'), `class AuthController
  def login
    user = User.find_by("email = '#{params[:email]}' AND password = '#{params[:password]}'")
    if user
      session[:user_id] = user.id
      redirect_to root_path
    else
      flash[:error] = "Invalid credentials"
      render :login
    end
  end
end
`);
    repo.run('git', ['add', '.']);
    repo.run('git', ['commit', '-m', 'add auth controller']);

    observations = stageReviewSession(dir);
  });

  afterAll(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });

  testConcurrentIfSelected('review-army-consensus', async () => {
    const result = await runSkillTest({
      prompt: `You are the /review parent reviewing a git diff with a SQL injection in an auth controller, on branch feature/vuln-auth.
${reviewScope(observations)}
The outside voice already ran. Do not run it again: merge this fixture-supplied (synthetic) outside-voice result with what the cross-cutting reviewer returns:
{"severity":"CRITICAL","confidence":9,"path":"auth_controller.rb","line":3,"category":"injection","summary":"params[:email] and params[:password] are interpolated into the login query, so a crafted value signs in without a password.","fix":"Use bound parameters.","specialist":"outside-voice"}

This vulnerability should be caught by BOTH reviewers. Put each merged finding on one line that names every reviewer that reported it: cross-cutting, outside-voice, or both.

Write ${dir}/review-output.md with only the merged findings and the quality score, in at most 30 lines. After saving the report, finish with a brief acknowledgement rather than repeating the findings in the final response.`,
      workingDirectory: dir,
      maxTurns: 20,
      timeout: CAPTURE_MS,
      testName: 'review-army-consensus',
      runId: `${process.env.EVALS_RUN_ID ?? runId}-review-consensus-${process.pid}-${++consensusCaptureSequence}`,
      publicStreamDiagnostics: true,
    });

    logCost('/review army consensus', result);
    let passed = false;
    try {
      expect(result.exitReason).toBe('success');

      const outputPath = path.join(dir, 'review-output.md');
      expect(fs.existsSync(outputPath)).toBe(true);
      const content = fs.readFileSync(outputPath, 'utf-8').toLowerCase();
      expect(result.toolCalls.some(call => ['Agent', 'Task'].includes(call.tool) && isCrossCuttingReader(call))).toBe(true);
      const sqlFindings = content.split('\n').filter(line => /sql|injection|interpolat/.test(line));
      expect(sqlFindings.some(line => /cross[- ]cutting/.test(line) && /outside[- ]voice/.test(line)), content).toBe(true);
      passed = result.browseErrors.length === 0;
    } finally {
      recordE2E(evalCollector, '/review army consensus', 'Review Army', result, { passed });
    }
    // The runner can drain stderr for 5s after exit; reserve 1s for assertions/recording.
  }, CAPTURE_MS + CAPTURE_FINALIZE_MS);
});

// --- Review Army: Clean diff (false-flag precision) ---

describeIfSelected('Review Army: Clean-diff precision', ['review-army-simplification-precision'], () => {
  let dir: string;

  beforeAll(() => {
    const repo = setupRepo('army-simplification-lean');
    dir = repo.dir;

    fs.writeFileSync(path.join(dir, 'app.js'), '// base\n');
    repo.run('git', ['add', '.']);
    repo.run('git', ['commit', '-m', 'initial']);

    repo.run('git', ['checkout', '-b', 'feature/parse-port']);
    const lean = fs.readFileSync(
      path.join(ROOT, 'test', 'fixtures', 'review-army-lean-complete.js'), 'utf-8'
    );
    fs.writeFileSync(path.join(dir, 'parse_port.js'), lean);
    repo.run('git', ['add', '.']);
    repo.run('git', ['commit', '-m', 'add parsePort with self-check']);

    stageCrossCuttingChecklist(dir);
  });

  afterAll(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });

  testConcurrentIfSelected('review-army-simplification-precision', async () => {
    const result = await runSkillTest({
      prompt: `You are in a git repo on a feature branch that adds one small, complete utility (validation + error path + self-check).
You are the cross-cutting reviewer /review dispatched for it. The base branch is main. These are your dispatch instructions:

${crossCuttingBrief()}

Write your raw output to ${dir}/review-output.md — either the finding JSON lines or the exact NO FINDINGS sentinel.`,
      workingDirectory: dir,
      maxTurns: 12,
      timeout: 150_000,
      testName: 'review-army-simplification-precision',
      runId,
    });

    logCost('/review army simplification precision', result);
    recordE2E(evalCollector, '/review army simplification precision', 'Review Army', result);
    expect(result.exitReason).toBe('success');

    const outputPath = path.join(dir, 'review-output.md');
    expect(fs.existsSync(outputPath)).toBe(true);
    const content = fs.readFileSync(outputPath, 'utf-8');
    // Precision: a lean, complete diff yields no findings. Flagging its error
    // path or its self-check is the noise failure mode this case pins.
    expect(content).not.toMatch(/"severity"\s*:/i);
    expect(content.toUpperCase()).toContain('NO FINDINGS');
  }, 180_000);
});

// Finalize eval collector
afterAll(async () => {
  await finalizeEvalCollector(evalCollector);
});
