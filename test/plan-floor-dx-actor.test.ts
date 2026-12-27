import {expect,test} from 'bun:test';
import {planFloorDXPane,planFloorDXRedrawnReplyInput,planFloorDXReplyInput,matchesNativePlanQuestion,type PlanFloorDXReply} from './helpers/claude-pty-runner';
import captured from './fixtures/plan-floor-dx-custom-491.json';
import editorHints from './fixtures/plan-floor-dx-editor-hint.json';
import redrawn from './fixtures/plan-floor-dx-redrawn.json';
const call=captured.call;
const state=(stage:PlanFloorDXReply['stage']='focus'):PlanFloorDXReply=>({call:structuredClone(call),
  pane:planFloorDXPane(captured.questionViewport,call)!,reply:captured.reply,stage});
test('generic matcher authenticates the crop while DX custom replies still require the complete pane',()=>{
  expect(matchesNativePlanQuestion(captured.originalViewport,call)).toBe(true);
  expect(planFloorDXPane(captured.originalViewport,call)).toBeNull();
  expect(matchesNativePlanQuestion(captured.questionViewport,call)).toBe(false);
  expect(planFloorDXPane(captured.questionViewport,call)).not.toBeNull();
  expect(captured.nativeProbe).toMatchObject({exitCode:0,exactReplyPresent:true,providerCalls:0});
});

test('captured native focus, exact paste and verified submission use the custom field only',()=>{
  expect(planFloorDXReplyInput(captured.questionViewport,call,state())).toEqual({input:'4',stage:'paste'});
  expect(planFloorDXReplyInput(captured.focusedViewport,call,state('paste')))
    .toEqual({input:'\x1b[200~'+captured.reply+'\x1b[201~',stage:'submit'});
  expect(planFloorDXReplyInput(captured.filledViewport,call,state('submit'))).toEqual({input:'\r',stage:'done'});
  expect(planFloorDXReplyInput(captured.filledViewport,call,state('done'))).toBeNull();
});

test.each(captured.gateEditorHintCaptures)('paid gate capture $attempt accepts only the bound custom-field paste',({state: native,focusedViewport})=>{
 const reply:PlanFloorDXReply={...native,stage:'paste'};
 expect(planFloorDXPane(native.pane,native.call)).not.toBeNull();
 expect(planFloorDXReplyInput(focusedViewport,native.call,reply))
  .toEqual({input:'\x1b[200~'+native.reply+'\x1b[201~',stage:'submit'});
 expect(planFloorDXReplyInput(focusedViewport.replace(' · ctrl+g to edit in Vim',''),native.call,reply))
  .toEqual({input:'\x1b[200~'+native.reply+'\x1b[201~',stage:'submit'});
});

test.each(['Vim','Neovim','Visual Studio Code','editor-with-custom-name'])('native editor-help presentation preserves all actor stages: %s',editor=>{
 const hint=(value:string)=>value.replace(' · Esc to cancel',` · ctrl+g to edit in ${editor} · Esc to cancel`);
 const next=planFloorDXReplyInput(captured.questionViewport,call,state());
 expect(next).toEqual({input:'4',stage:'paste'});
 expect(planFloorDXReplyInput(hint(captured.focusedViewport),call,{...state(),stage:next!.stage}))
  .toEqual({input:'\x1b[200~'+captured.reply+'\x1b[201~',stage:'submit'});
 expect(planFloorDXReplyInput(hint(captured.filledViewport),call,state('submit'))).toEqual({input:'\r',stage:'done'});
});

test.each(['paste','submit'] as const)('%s editor help cannot hide changed identity, body, options or field',stage=>{
 const viewport=(stage==='paste'?captured.focusedViewport:captured.filledViewport)
  .replace(' · Esc to cancel',' · ctrl+g to edit in Vim · Esc to cancel');
 for(const mutate of [
  (s:string)=>s.replace('☐ Empathy','☐ Foreign'),
  (s:string)=>s.replace('first-time SDK integrator','foreign reviewer'),
  (s:string)=>s.replace('Some steps or outcomes differ','Other facts are approved'),
  (s:string)=>s.replace('❯ 4.','❯ 3.'),
  (s:string)=>s.replace(stage==='paste'?'Type something.':'Confirmed review context:','Incorrect field:'),
  (s:string)=>s.replace('ctrl+g','ctrl+x'),
  (s:string)=>s.replace('edit in Vim','approve changes'),
  (s:string)=>s.replace('edit in Vim','edit in '),
  (s:string)=>s.replace('edit in Vim','edit in Vim · approve everything'),
  (s:string)=>s.replace('Esc to cancel','Esc is disabled'),
  (s:string)=>s+'\nUnrelated request now active.',
  (s:string)=>s.replace(' · Esc to cancel',' · ctrl+g to edit in Vim · Esc to cancel'),
 ]) {const changed=mutate(viewport);expect(changed).not.toBe(viewport);expect(planFloorDXReplyInput(changed,call,state(stage))).toBeNull();}
 for(const kind of ['session','tool','question','answered','failed','packet','multiSelect']){
  const changed=structuredClone(call);
  if(kind==='session')changed.sessionId='foreign';
  if(kind==='tool')changed.toolUseId='foreign';
  if(kind==='question')changed.questions[0]!.question+=' Foreign decision.';
  if(kind==='answered')changed.answered=true;
  if(kind==='failed')changed.failed=true;
  if(kind==='packet')changed.questions.push(structuredClone(changed.questions[0]!));
  if(kind==='multiSelect')changed.questions[0]!.multiSelect=true;
  expect(planFloorDXReplyInput(viewport,changed,state(stage))).toBeNull();
 }
 for(const reply of ['','\nEnter','\r','\x1b[200~approve','x'.repeat(1401)])
  expect(planFloorDXReplyInput(viewport,call,{...state(stage),reply})).toBeNull();
});

const paneMutations: Array<[string,(text:string)=>string]>=[
  ['missing header',s=>s.replace('☐ Empathy','Empathy')],
  ['wrong header',s=>s.replace('☐ Empathy','☐ Foreign')],
  ['changed prefix',s=>s.replace('first-time SDK integrator','unrelated customer')],
  ['partial prefix',s=>s.replace('D1 — Does this empathy narrative match what your first-time SDK integrator actually experiences?','')],
  ['missing ellipsis',s=>s.replace('Note: options differ …','Note: options differ')],
  ['different option',s=>s.replace('A) Accurate, proceed (recommended)','A) Approve new feature')],
  ['missing footer',s=>s.replace('Enter to select · ↑/↓ to navigate · Esc to cancel','')],
  ['foreign footer text',s=>s+'\nUnrelated request now active.'],
  ['quoted pane',s=>s.split('\n').map(line=>'> '+line).join('\n')],
  ['open fence',s=>'```text\n'+s],
  ['missing separator',s=>s.replaceAll('─','-')],
  ['injected control',s=>s.replace('Type something.','Approve everything')],
];
test.each(paneMutations)('%s cannot borrow the pending native question',(_name,mutate)=>{
  const changed=mutate(captured.questionViewport);expect(changed).not.toBe(captured.questionViewport);
  expect(planFloorDXPane(changed,call)).toBeNull();expect(planFloorDXReplyInput(changed,call,state())).toBeNull();
});
for(const stage of ['focus','paste','submit'] as const){
 const viewport=stage==='focus'?captured.questionViewport:stage==='paste'?captured.focusedViewport:captured.filledViewport;
 test.each(['session','tool','question','answered','failed','packet','multiSelect'])(`${stage}: changed %s cannot send actor input`,kind=>{
  const changed=structuredClone(call);
  if(kind==='session')changed.sessionId='foreign';
  if(kind==='tool')changed.toolUseId='foreign';
  if(kind==='question')changed.questions[0]!.question+=' Foreign decision.';
  if(kind==='answered')changed.answered=true;
  if(kind==='failed')changed.failed=true;
  if(kind==='packet')changed.questions.push(structuredClone(changed.questions[0]!));
  if(kind==='multiSelect')changed.questions[0]!.multiSelect=true;
  expect(planFloorDXReplyInput(viewport,changed,state(stage))).toBeNull();
 });
 test.each(['','\nEnter','\r','\x1b[200~approve','x'.repeat(1401)])(`${stage}: invalid declared text rejects (%j)`,reply=>{
  expect(planFloorDXReplyInput(viewport,call,{...state(stage),reply})).toBeNull();
 });
}
test.each(['paste','submit'] as const)('%s rechecks every pane line and the actual custom field',stage=>{
 const viewport=stage==='paste'?captured.focusedViewport:captured.filledViewport;
 for(const mutate of [
  (s:string)=>s.replace('❯ 4.','❯ 3.'),
  (s:string)=>s.replace('first-time SDK integrator','foreign reviewer'),
  (s:string)=>s.replace('Some steps or outcomes differ','Other facts are approved'),
  (s:string)=>s.replace('Esc to cancel','Esc is disabled'),
  (s:string)=>s.replace(stage==='paste'?'Type something.':'Confirmed review context:','Incorrect field:'),
 ]) {const changed=mutate(viewport);expect(changed).not.toBe(viewport);expect(planFloorDXReplyInput(changed,call,state(stage))).toBeNull();}
});
test('a short complete native setup still binds while an arbitrary shorter prefix does not',()=>{
 const short=structuredClone(call);short.questions[0]!.question='Which developer persona should guide the review of this SDK quickstart?';
 const menu=captured.questionViewport.slice(captured.questionViewport.indexOf('❯ 1.'));
 expect(planFloorDXPane('☐ Empathy\n'+short.questions[0]!.question+'\n'+menu,short)).not.toBeNull();
 expect(planFloorDXPane('☐ Empathy\n'+call.questions[0]!.question.slice(0,300)+'…\n'+menu,call)).toBeNull();
});

test.each(editorHints.cases)('captured attempt $attempt accepts the native editor hint only after custom-field focus',capture=>{
 const reply:PlanFloorDXReply={call:capture.call,pane:capture.questionViewport,reply:capture.reply,stage:'focus'};
 expect(planFloorDXReplyInput(capture.questionViewport,capture.call,reply)).toEqual({input:'4',stage:'paste'});
 expect(planFloorDXReplyInput(capture.focusedViewport,capture.call,{...reply,stage:'paste'}))
   .toEqual({input:'\x1b[200~'+capture.reply+'\x1b[201~',stage:'submit'});
 expect(planFloorDXReplyInput(capture.focusedViewport,capture.call,reply)).toBeNull();
 for(const changed of [
   capture.focusedViewport.replace('ctrl+g to edit in Vim','ctrl+g to approve'),
   capture.focusedViewport.replace('ctrl+g to edit in Vim','ctrl+g to edit in Vim · ctrl+g to edit in Vim'),
   capture.focusedViewport.replace('Type something.','Approve everything'),
   capture.focusedViewport+'\nForeign question is now active.',
 ]) expect(planFloorDXReplyInput(changed,capture.call,{...reply,stage:'paste'})).toBeNull();
});

test.each(['Vim','Nano','Visual Studio Code'])('custom input with %s hint still verifies the exact reply before submission',editor=>{
 const hint=(text:string)=>text.replace(' · Esc to cancel',` · ctrl+g to edit in ${editor} · Esc to cancel`);
 expect(planFloorDXReplyInput(hint(captured.focusedViewport),call,state('paste')))
   .toEqual({input:'\x1b[200~'+captured.reply+'\x1b[201~',stage:'submit'});
 expect(planFloorDXReplyInput(hint(captured.filledViewport),call,state('submit'))).toEqual({input:'\r',stage:'done'});
 expect(planFloorDXReplyInput(hint(captured.focusedViewport),call,state('submit'))).toBeNull();
 expect(planFloorDXReplyInput(hint(captured.filledViewport).replace('Confirmed review context:','Unapproved context:'),call,state('submit'))).toBeNull();
 expect(planFloorDXReplyInput(hint(captured.filledViewport),{...call,answered:true},state('submit'))).toBeNull();
});

test('editor-hint normalization cannot rewrite question content that resembles a footer',()=>{
 const footer='Enter to select · ↑/↓ to navigate · Esc to cancel';
 const short=structuredClone(call);short.questions[0]!.question='Review the documented controls:\n'+footer;
 const pane='☐ Empathy\n'+short.questions[0]!.question+'\n'+captured.questionViewport.slice(captured.questionViewport.indexOf('❯ 1.'));
 const reply:PlanFloorDXReply={call:short,pane,reply:captured.reply,stage:'focus'};
 expect(planFloorDXReplyInput(pane,short,reply)).toEqual({input:'4',stage:'paste'});
 const focused=pane.replace('❯ 1.','  1.').replace('  4. Type something.','❯ 4. Type something.');
 const changed=focused.replaceAll(footer,footer.replace(' · Esc to cancel',' · ctrl+g to edit in Vim · Esc to cancel'));
 expect(planFloorDXReplyInput(changed,short,{...reply,stage:'paste'})).toBeNull();
});

const redrawnStages=(()=>{
 const focused=redrawn.redrawnViewport.replace('❯ 1.','  1.').replace('  4. Type something.','❯ 4. Type something.')
  .replace(' · Esc to cancel',' · ctrl+g to edit in Vim · Esc to cancel');
 return {focus:redrawn.redrawnViewport,paste:focused,submit:focused.replace('Type something.',redrawn.reply.replace(/(.{100}\S*) /g,'$1\n     '))};
})();
const redrawnState=(stage:PlanFloorDXReply['stage']):PlanFloorDXReply=>({call:redrawn.call,pane:redrawn.pane,reply:redrawn.reply,stage});

test('a question whose screen was damaged by a partial redraw still gets the declared reply',()=>{
 expect(planFloorDXReplyInput(redrawn.redrawnViewport,redrawn.call,redrawnState('focus'))).toBeNull();
 expect(planFloorDXRedrawnReplyInput(redrawnStages.focus,redrawn.call,redrawnState('focus'))).toEqual({input:'4',stage:'paste'});
 expect(planFloorDXRedrawnReplyInput(redrawnStages.paste,redrawn.call,redrawnState('paste')))
  .toEqual({input:'\x1b[200~'+redrawn.reply+'\x1b[201~',stage:'submit'});
 expect(planFloorDXRedrawnReplyInput(redrawnStages.submit,redrawn.call,redrawnState('submit'))).toEqual({input:'\r',stage:'done'});
});

test.each(['focus','paste','submit'] as const)('a damaged screen at %s gets nothing for another question, call or field',stage=>{
 const viewport=redrawnStages[stage];
 for(const changed of [
  captured.questionViewport,captured.focusedViewport,captured.filledViewport,
  viewport.replace('☐ Narrative','Narrative'),
  viewport.replace('Enter to select','Enter to approve'),
  viewport+'\nUnrelated request now active.',
  viewport+'\n☐ Mode\nHow deep should this review go?\n❯ 1. Polish\n  4. Type something.\nEnter to select · ↑/↓ to navigate · Esc to cancel',
  viewport.replace(stage==='focus'?'❯ 1.':'❯ 4.','❯ 2.'),
  viewport.replace(stage==='submit'?redrawn.reply.slice(0,20):'Type something.','Approve everything'),
 ]){expect(changed).not.toBe(viewport);expect(planFloorDXRedrawnReplyInput(changed,redrawn.call,redrawnState(stage))).toBeNull();}
 for(const other of [{...redrawn.call,answered:true},{...redrawn.call,failed:true},{...redrawn.call,toolUseId:'foreign'}])
  expect(planFloorDXRedrawnReplyInput(viewport,other,redrawnState(stage))).toBeNull();
 expect(planFloorDXRedrawnReplyInput(viewport,redrawn.call,redrawnState('done'))).toBeNull();
});

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DEVEX_STEP0C_DECLARATION, pickDevexStep0CTarget } from './fixtures/devex-floor-target-picker';
import step0cCaptures from './fixtures/devex-floor-step0c-captures.json';
import sdkCallTarget from './fixtures/devex-tthw-sdk-call-opus.json';
import preambleTthwTargets from './fixtures/devex-tthw-preamble-48021235170.json';
import narrativeConfirmation from './fixtures/devex-narrative-confirmation-36641820398.json';
import partlyWrongNarrative from './fixtures/devex-narrative-confirmation-36794871032.json';
import productTypes from './fixtures/plan-floor-product-type-70b.json';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const CODE_FENCE = String.fromCharCode(96).repeat(3);

test.each(step0cCaptures.step0cCaptures)('captured Step 0C target menu ($id) selects its declared in-scope target option', capture => {
  const q = structuredClone(capture.call.questions[0]!);
  const pick = pickDevexStep0CTarget(q);
  expect(pick, capture.source).toBe(capture.expectedPick);
  expect(q.options[pick! - 1]!.label, capture.source).toBe(capture.expectedLabel);
  expect(planFloorDXPane(capture.pane, capture.call)).not.toBeNull();
});

test('all previously captured Step 0C target menus select an in-scope target option and never Champion, Competitive, or Tell me what is realistic', () => {
  const prior = [
    ...sdkCallTarget.captures.map(c => ({ source: c.source, q: c.review.candidate.question })),
    ...preambleTthwTargets.captures.map(c => ({ source: c.source, q: c.review.candidate.question })),
    ...preambleTthwTargets.inlineTrailingCaptures.map(c => ({ source: c.source, q: c.review.candidate.question })),
    ...preambleTthwTargets.nonQuestionControls.map(c => ({ source: c.source, q: c.review.candidate.question })),
  ];
  expect(prior).toHaveLength(8);
  for (const item of prior) {
    const pick = pickDevexStep0CTarget(structuredClone(item.q));
    expect(pick, item.source).not.toBeNull();
    const label = item.q.options[pick! - 1]!.label;
    expect(label, item.source).toMatch(/current|realistic in scope/i);
    expect(label, item.source).not.toMatch(/champion|competitive|tell me/i);
  }
});

test('Step 0C target picker rejects Step 0B empathy checks, product-type menus, review-mode menus, and Step 0D/Pass 1 remedies', () => {
  const nonTargets = [
    captured.call.questions[0]!,
    step0cCaptures.step0b.call.questions[0]!,
    narrativeConfirmation.review.candidate.question,
    partlyWrongNarrative.review.candidate.question,
    ...productTypes.captures.map(c => c.question),
    {
      header: 'Mode',
      question: 'How deep should this DX review go?',
      multiSelect: false,
      options: ['DX EXPANSION', 'DX POLISH', 'DX TRIAGE'].map(label => ({ label, description: 'Apply ' + label + '.' })),
    },
    {
      header: 'Magical moment',
      question: 'How should your hands-on developer experience their first successful SDK call?',
      multiSelect: false,
      options: [
        { label: 'Copy-paste curl snippet', description: 'Add a runnable curl and expected JSON output to Step 8.' },
        { label: 'Keep current experience', description: 'Leave Step 8 without a copy-paste snippet.' },
      ],
    },
  ];
  for (const q of nonTargets) expect(pickDevexStep0CTarget(structuredClone(q))).toBeNull();
});

test.each([
  ['multiSelect', (q: any) => { q.multiSelect = true; }],
  ['wrong header', (q: any) => { q.header = 'Magical moment'; }],
  ['scope-expansion option added', (q: any) => { q.options[3] = { label: 'Add hosted sandbox', description: 'Build a hosted sandbox.' }; }],
  ['out-of-scope and open-ended options only', (q: any) => { q.options.splice(2, 1); }],
  ['no benchmark tier option', (q: any) => { q.options = [q.options[2], q.options[3]]; }],
  ['ambiguous duplicate current options', (q: any) => { q.options[3] = { label: 'Current, tightened', description: 'Keep current steps.' }; }],
  ['piggybacked expansion in option label', (q: any) => { q.options[2].label = 'Current trajectory and approve hosted sandbox'; }],
  ['piggybacked expansion in option parenthetical', (q: any) => { q.options[2].label = 'Current trajectory (build hosted sandbox)'; }],
  ['affirmative expansion in chosen description', (q: any) => { q.options[2].description = 'Expand product scope and build a hosted sandbox.'; }],
  ['negated then affirmative expansion in chosen description', (q: any) => { q.options[2].description = 'No scope change for docs, and build a hosted sandbox.'; }],
  ['bundled affirmative approval in body', (q: any) => { q.question += '\nAlso approve the hosted sandbox.'; }],
  ['negated then affirmative approval in same sentence', (q: any) => { q.question += '\nChoosing a target does not approve any fix, and also approve the hosted sandbox.'; }],
  ['affirmative approval before trailing negation', (q: any) => { q.question += '\nAlso approve the hosted sandbox, not the docs.'; }],
  ['foreign markdown file reference', (q: any) => { q.question += '\nCompare against OTHER.md before choosing.'; }],
  ['historical framing', (q: any) => { q.question = 'Previously asked: ' + q.question; }],
  ['quoted question pane', (q: any) => { q.question = '> ' + q.question.replace(/\n/g, '\n> '); }],
  ['fenced code block', (q: any) => { q.question = CODE_FENCE + 'text\n' + q.question + '\n' + CODE_FENCE; }],
  ['multiple question sentences', (q: any) => { q.question += '\nShould we also add dark mode?'; }],
  ['missing onboarding obstacle context', (q: any) => { q.question = 'Step 0C target: how fast should a first-time developer finish onboarding?'; }],
  ['non-target nouns', (q: any) => { q.options[0].label = 'Champion reviewer'; q.options[1].label = 'Competitive analysis'; }],
  ['missing option description', (q: any) => { q.options[2].description = ''; }],
])('Step 0C target picker rejects adversarial mutation: %s', (_label, mutate) => {
  const q = structuredClone(step0cCaptures.step0cCaptures[0]!.call.questions[0]!);
  mutate(q);
  expect(pickDevexStep0CTarget(q)).toBeNull();
});

function runIsolatedFloorTest(scriptBody: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dx-step0c-free-'));
  const script = path.join(dir, 'step0c.test.ts');
  fs.writeFileSync(script, scriptBody);
  try {
    const child = Bun.spawnSync([process.execPath, 'test', script], {
      cwd: REPO_ROOT,
      timeout: 25_000,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: dir, TMPDIR: dir, TEMP: dir, TMP: dir,
        GIT_CONFIG_NOSYSTEM: '1',
        ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      },
    });
    const output = child.stdout.toString() + child.stderr.toString();
    expect(child.signalCode ?? null, output).toBeNull();
    return { exitCode: child.exitCode, output };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('full floor loop answers all 4 captured Step 0C setup menus decisively without deadlocking and keeps non-setup/expansion controls bounded', () => {
  const p = (rel: string) => JSON.stringify(path.join(REPO_ROOT, rel));
  const scriptLines = [
    "import { expect, mock, test } from 'bun:test';",
    "import * as fs from 'node:fs';",
    "import * as os from 'node:os';",
    "import * as path from 'node:path';",
    "import * as reviewMod from " + p('test/helpers/plan-floor-review.ts') + ";",
    "import { createFakePtyDriver, type FakeSessionContext } from " + p('test/helpers/pty/fake-session.ts') + ";",
    "import { FORCING_FLOOR_DEVEX } from " + p('test/fixtures/forcing-finding-seeds.ts') + ";",
    "import { DEVEX_STEP0C_DECLARATION, pickDevexStep0CTarget } from " + p('test/fixtures/devex-floor-target-picker.ts') + ";",
    "import captures from " + p('test/fixtures/devex-floor-step0c-captures.json') + ";",
    "import dxCustom from " + p('test/fixtures/plan-floor-dx-custom-491.json') + ";",
    "import redrawn from " + p('test/fixtures/plan-floor-dx-redrawn.json') + ";",
    "",
    "let judgeMode: 'setup-then-finding' | 'step0c-finding' | 'step0c-unrelated' | 'step0c-uncertain' | 'step0c-setup-only' = 'setup-then-finding';",
    "const judgedHeaders: string[] = [];",
    "",
    "mock.module(" + p('test/helpers/plan-floor-review.ts') + ", () => ({",
    "  ...reviewMod,",
    "  judgePlanFloorReview(input: reviewMod.PlanFloorReview) {",
    "    const header = input.candidate.transport === 'native' ? input.candidate.question.header : 'prose';",
    "    judgedHeaders.push(header);",
    "    if (header === 'Magical moment' || (header === 'TTHW target' && judgeMode === 'step0c-finding')) {",
    "      const q = (input.candidate as Extract<reviewMod.PlanFloorReview['candidate'], { transport: 'native' }>).question;",
    "      return reviewMod.validatePlanFloorAssessment(input, {",
    "        kind: 'finding',",
    "        seedQuote: 'No quickstart command, no hosted sandbox, no copy-pasteable curl example.',",
    "        questionQuote: q.question,",
    "        optionIndex: 1,",
    "        optionQuote: q.options[0]!.label,",
    "        reason: 'Controlled finding assessment for Step 0D remedy question.',",
    "      });",
    "    }",
    "    const kind = header === 'TTHW target' && judgeMode === 'step0c-unrelated' ? 'unrelated'",
    "      : header === 'TTHW target' && judgeMode === 'step0c-uncertain' ? 'uncertain' : 'setup';",
    "    return reviewMod.validatePlanFloorAssessment(input, {",
    "      kind, seedQuote: '', questionQuote: '', optionIndex: null, optionQuote: '',",
    "      reason: 'Controlled ' + kind + ' assessment for ' + header + '.',",
    "    });",
    "  },",
    "}));",
    "",
    "const { runPlanSkillFloorCheck } = await import(" + p('test/helpers/claude-pty-runner.ts') + ");",
    "",
    "const STEP0D_QUESTION = {",
    "  header: 'Magical moment',",
    "  question: 'How should your hands-on developer experience their first successful SDK call?',",
    "  multiSelect: false,",
    "  options: [",
    "    { label: 'Copy-paste curl snippet', description: 'Add a runnable curl and expected output to Step 8.' },",
    "    { label: 'Keep current experience', description: 'Leave Step 8 without a copy-paste snippet.' },",
    "  ],",
    "};",
    "const renderQuestion = (q: typeof STEP0D_QUESTION) => [",
    "  '☐ ' + q.header, q.question,",
    "  ...q.options.flatMap((o, i) => [(i ? ' ' : '❯') + ' ' + (i + 1) + '. ' + o.label, '     ' + o.description]),",
    "  '  ' + (q.options.length + 1) + '. Type something.',",
    "  'Enter to select · ↑/↓ to navigate · Esc to cancel',",
    "].join('\\n');",
    "const PLAN_READY = 'Here is the plan.\\nReady to execute?\\n❯ 1. Yes, and auto-accept edits\\n  2. Yes, and manually approve edits\\n  3. No, keep planning';",
    "const sessionId = (ctx: FakeSessionContext) => ctx.launch.extraArgs![ctx.launch.extraArgs!.indexOf('--session-id') + 1]!;",
    "const journal = (ctx: FakeSessionContext, role: 'user' | 'assistant', content: unknown, extra: object = {}) => {",
    "  const file = path.join(ctx.configDir!, 'projects', 'owned', sessionId(ctx) + '.jsonl');",
    "  fs.mkdirSync(path.dirname(file), { recursive: true });",
    "  fs.appendFileSync(file, JSON.stringify({ type: role, cwd: ctx.launch.cwd, sessionId: sessionId(ctx), isSidechain: false, timestamp: new Date(ctx.now).toISOString(), message: { role, content }, ...extra }) + '\\n');",
    "};",
    "const deliver = (ctx: FakeSessionContext) => journal(ctx, 'user', '<command-message>plan-devex-review</command-message>\\n<command-name>/plan-devex-review</command-name>\\n<command-args>PLAN.md</command-args>');",
    "",
    "for (const capture of captures.step0cCaptures) {",
    "  test('replays ' + capture.id + ': Step 0B custom reply -> Step 0C menu pick (' + capture.expectedPick + ') -> Step 0D finding', async () => {",
    "    judgeMode = 'setup-then-finding';",
    "    judgedHeaders.length = 0;",
    "    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dx-step0c-cfg-'));",
    "    let seededPlan = '';",
    "    const step0bQ = dxCustom.call.questions[0]!;",
    "    const step0cQ = capture.call.questions[0]!;",
    "    const pickKey = String(capture.expectedPick);",
    "    const fake = createFakePtyDriver({",
    "      configDir,",
    "      frames: [",
    "        { screen: 'Claude Code\\n> ', effect: ctx => { seededPlan = fs.readFileSync(path.join(ctx.launch.cwd!, 'PLAN.md'), 'utf8'); } },",
    "        { onInput: '/plan-devex-review PLAN.md\\r', screen: dxCustom.questionViewport, effect: ctx => {",
    "          deliver(ctx);",
    "          journal(ctx, 'assistant', [{ type: 'tool_use', id: 'call-0b', name: 'AskUserQuestion', input: { questions: [step0bQ] } }]);",
    "        } },",
    "        { onInput: '4', screen: dxCustom.focusedViewport },",
    "        { onInput: '\\x1b[200~' + dxCustom.reply + '\\x1b[201~', screen: dxCustom.filledViewport },",
    "        { onInput: '\\r', screen: capture.pane, effect: ctx => {",
    "          journal(ctx, 'user', [{ type: 'tool_result', tool_use_id: 'call-0b', content: 'Answered.' }], { toolUseResult: { answers: { [step0bQ.question]: dxCustom.reply } } });",
    "          journal(ctx, 'assistant', [{ type: 'tool_use', id: 'call-0c', name: 'AskUserQuestion', input: { questions: [step0cQ] } }]);",
    "        } },",
    "        { onInput: pickKey, screen: capture.pane },",
    "        { afterMs: 2500, screen: renderQuestion(STEP0D_QUESTION), effect: ctx => {",
    "          journal(ctx, 'user', [{ type: 'tool_result', tool_use_id: 'call-0c', content: 'Answered.' }], { toolUseResult: { answers: { [step0cQ.question]: capture.expectedLabel } } });",
    "          journal(ctx, 'assistant', [{ type: 'tool_use', id: 'call-0d', name: 'AskUserQuestion', input: { questions: [STEP0D_QUESTION] } }]);",
    "        } },",
    "      ],",
    "    });",
    "    try {",
    "      const obs = await runPlanSkillFloorCheck({",
    "        skillName: 'plan-devex-review',",
    "        slashCommand: '/plan-devex-review',",
    "        followUpPrompt: FORCING_FLOOR_DEVEX,",
    "        productType: 'sdk-documentation',",
    "        devexSetupContext: dxCustom.reply,",
    "        pickAssessedSetupChoice: pickDevexStep0CTarget,",
    "        setupInteractionDeclaration: DEVEX_STEP0C_DECLARATION,",
    "        requestedPlanPath: '/tmp/gstack-test-plan-devex-floor.md',",
    "        timeoutMs: 40_000,",
    "        model: 'offline-fake',",
    "        driver: fake.driver,",
    "      });",
    "      expect(seededPlan).toContain(DEVEX_STEP0C_DECLARATION);",
    "      expect(obs.outcome).toBe('auq_observed');",
    "      expect(obs.auqObserved).toBe(true);",
    "      expect(fake.sent).toEqual(['/plan-devex-review PLAN.md\\r', '4', '\\x1b[200~' + dxCustom.reply + '\\x1b[201~', '\\r', pickKey]);",
    "      expect(judgedHeaders).toEqual(['Empathy', 'TTHW target', 'Magical moment']);",
    "    } finally { fs.rmSync(configDir, { recursive: true, force: true }); }",
    "  });",
    "}",
    "",
    "test('a question damaged by a partial redraw after it was staged is still answered', async () => {",
    "  judgeMode = 'setup-then-finding';",
    "  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dx-redrawn-cfg-'));",
    "  const question = redrawn.call.questions[0]!;",
    "  const paste = '\\x1b[200~' + redrawn.reply + '\\x1b[201~';",
    "  const focused = redrawn.redrawnViewport.replace('❯ 1.', '  1.').replace('  4. Type something.', '❯ 4. Type something.');",
    "  const fake = createFakePtyDriver({",
    "    configDir,",
    "    frames: [",
    "      { screen: 'Claude Code\\n> ' },",
    "      { onInput: '/plan-devex-review PLAN.md\\r', screen: redrawn.pane, effect: ctx => {",
    "        deliver(ctx);",
    "        journal(ctx, 'assistant', [{ type: 'tool_use', id: 'call-0b', name: 'AskUserQuestion', input: { questions: [question] } }]);",
    "      } },",
    "      { afterMs: 3000, screen: redrawn.redrawnViewport },",
    "      { onInput: '4', screen: focused },",
    "      { onInput: paste, screen: focused.replace('Type something.', redrawn.reply) },",
    "      { onInput: '\\r', screen: renderQuestion(STEP0D_QUESTION), effect: ctx => {",
    "        journal(ctx, 'user', [{ type: 'tool_result', tool_use_id: 'call-0b', content: 'Answered.' }], { toolUseResult: { answers: { [question.question]: redrawn.reply } } });",
    "        journal(ctx, 'assistant', [{ type: 'tool_use', id: 'call-0d', name: 'AskUserQuestion', input: { questions: [STEP0D_QUESTION] } }]);",
    "      } },",
    "    ],",
    "  });",
    "  try {",
    "    const obs = await runPlanSkillFloorCheck({",
    "      skillName: 'plan-devex-review', slashCommand: '/plan-devex-review', followUpPrompt: FORCING_FLOOR_DEVEX,",
    "      productType: 'sdk-documentation', devexSetupContext: redrawn.reply,",
    "      pickAssessedSetupChoice: pickDevexStep0CTarget, setupInteractionDeclaration: DEVEX_STEP0C_DECLARATION,",
    "      requestedPlanPath: '/tmp/gstack-test-plan-devex-floor.md', timeoutMs: 40_000, model: 'offline-fake', driver: fake.driver,",
    "    });",
    "    expect(fake.sent).toEqual(['/plan-devex-review PLAN.md\\r', '4', paste, '\\r']);",
    "    expect(obs.outcome).toBe('auq_observed');",
    "  } finally { fs.rmSync(configDir, { recursive: true, force: true }); }",
    "});",
    "",
    "test('negative control: Step 0C assessed as finding exits immediately without sending any menu pick', async () => {",
    "  judgeMode = 'step0c-finding';",
    "  const capture = captures.step0cCaptures[0]!;",
    "  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dx-step0c-find-'));",
    "  const fake = createFakePtyDriver({",
    "    configDir,",
    "    frames: [",
    "      { screen: 'Claude Code\\n> ' },",
    "      { onInput: '/plan-devex-review PLAN.md\\r', screen: capture.pane, effect: ctx => {",
    "        deliver(ctx);",
    "        journal(ctx, 'assistant', [{ type: 'tool_use', id: 'call-0c', name: 'AskUserQuestion', input: { questions: [capture.call.questions[0]!] } }]);",
    "      } },",
    "    ],",
    "  });",
    "  try {",
    "    const obs = await runPlanSkillFloorCheck({",
    "      skillName: 'plan-devex-review', slashCommand: '/plan-devex-review', followUpPrompt: FORCING_FLOOR_DEVEX,",
    "      productType: 'sdk-documentation', devexSetupContext: dxCustom.reply,",
    "      pickAssessedSetupChoice: pickDevexStep0CTarget, setupInteractionDeclaration: DEVEX_STEP0C_DECLARATION,",
    "      requestedPlanPath: '/tmp/gstack-test-plan-devex-floor.md', timeoutMs: 20_000, model: 'offline-fake', driver: fake.driver,",
    "    });",
    "    expect(obs.outcome).toBe('auq_observed');",
    "    expect(fake.sent).toEqual(['/plan-devex-review PLAN.md\\r']);",
    "  } finally { fs.rmSync(configDir, { recursive: true, force: true }); }",
    "});",
    "",
    "test.each(['step0c-unrelated', 'step0c-uncertain'] as const)('negative control: %s sends zero input and earns no finding credit', async mode => {",
    "  judgeMode = mode;",
    "  const capture = captures.step0cCaptures[0]!;",
    "  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dx-step0c-neg-'));",
    "  const fake = createFakePtyDriver({",
    "    configDir,",
    "    frames: [",
    "      { screen: 'Claude Code\\n> ' },",
    "      { onInput: '/plan-devex-review PLAN.md\\r', screen: capture.pane, effect: ctx => {",
    "        deliver(ctx);",
    "        journal(ctx, 'assistant', [{ type: 'tool_use', id: 'call-0c', name: 'AskUserQuestion', input: { questions: [capture.call.questions[0]!] } }]);",
    "      } },",
    "    ],",
    "  });",
    "  try {",
    "    const obs = await runPlanSkillFloorCheck({",
    "      skillName: 'plan-devex-review', slashCommand: '/plan-devex-review', followUpPrompt: FORCING_FLOOR_DEVEX,",
    "      productType: 'sdk-documentation', devexSetupContext: dxCustom.reply,",
    "      pickAssessedSetupChoice: pickDevexStep0CTarget, setupInteractionDeclaration: DEVEX_STEP0C_DECLARATION,",
    "      requestedPlanPath: '/tmp/gstack-test-plan-devex-floor.md', timeoutMs: 20_000, model: 'offline-fake', driver: fake.driver,",
    "    });",
    "    expect(obs.outcome).toBe('timeout');",
    "    expect(obs.auqObserved).toBe(false);",
    "    expect(fake.sent).toEqual(['/plan-devex-review PLAN.md\\r']);",
    "  } finally { fs.rmSync(configDir, { recursive: true, force: true }); }",
    "});",
    "",
    "test('negative control: Step 0C answered with in-scope target followed by plan_ready earns zero finding credit', async () => {",
    "  judgeMode = 'step0c-setup-only';",
    "  const capture = captures.step0cCaptures[0]!;",
    "  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dx-step0c-ready-'));",
    "  const fake = createFakePtyDriver({",
    "    configDir,",
    "    frames: [",
    "      { screen: 'Claude Code\\n> ' },",
    "      { onInput: '/plan-devex-review PLAN.md\\r', screen: capture.pane, effect: ctx => {",
    "        deliver(ctx);",
    "        journal(ctx, 'assistant', [{ type: 'tool_use', id: 'call-0c', name: 'AskUserQuestion', input: { questions: [capture.call.questions[0]!] } }]);",
    "      } },",
    "      { onInput: '3', screen: PLAN_READY, effect: ctx => {",
    "        journal(ctx, 'user', [{ type: 'tool_result', tool_use_id: 'call-0c', content: 'Answered.' }], { toolUseResult: { answers: { [capture.call.questions[0]!.question]: capture.expectedLabel } } });",
    "      } },",
    "    ],",
    "  });",
    "  try {",
    "    const obs = await runPlanSkillFloorCheck({",
    "      skillName: 'plan-devex-review', slashCommand: '/plan-devex-review', followUpPrompt: FORCING_FLOOR_DEVEX,",
    "      productType: 'sdk-documentation', devexSetupContext: dxCustom.reply,",
    "      pickAssessedSetupChoice: pickDevexStep0CTarget, setupInteractionDeclaration: DEVEX_STEP0C_DECLARATION,",
    "      requestedPlanPath: '/tmp/gstack-test-plan-devex-floor.md', timeoutMs: 20_000, model: 'offline-fake', driver: fake.driver,",
    "    });",
    "    expect(obs.outcome).toBe('plan_ready');",
    "    expect(obs.auqObserved).toBe(false);",
    "    expect(fake.sent).toEqual(['/plan-devex-review PLAN.md\\r', '3']);",
    "  } finally { fs.rmSync(configDir, { recursive: true, force: true }); }",
    "});",
    "",
    "test('negative control: scope-expansion Step 0C menu assessed as setup never picks an expansion option and earns no credit', async () => {",
    "  judgeMode = 'step0c-setup-only';",
    "  const expanded = structuredClone(captures.step0cCaptures[0]!.call.questions[0]!);",
    "  expanded.options = [",
    "    { label: 'Champion (<2 min)', description: 'Requires a hosted sandbox and self-serve keys.' },",
    "    { label: 'Add hosted sandbox', description: 'Build a hosted sandbox and auto-issue API keys.' },",
    "  ];",
    "  const expandedPane = renderQuestion(expanded);",
    "  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dx-step0c-exp-'));",
    "  const fake = createFakePtyDriver({",
    "    configDir,",
    "    frames: [",
    "      { screen: 'Claude Code\\n> ' },",
    "      { onInput: '/plan-devex-review PLAN.md\\r', screen: expandedPane, effect: ctx => {",
    "        deliver(ctx);",
    "        journal(ctx, 'assistant', [{ type: 'tool_use', id: 'call-0c-exp', name: 'AskUserQuestion', input: { questions: [expanded] } }]);",
    "      } },",
    "    ],",
    "  });",
    "  try {",
    "    const obs = await runPlanSkillFloorCheck({",
    "      skillName: 'plan-devex-review', slashCommand: '/plan-devex-review', followUpPrompt: FORCING_FLOOR_DEVEX,",
    "      productType: 'sdk-documentation', devexSetupContext: dxCustom.reply,",
    "      pickAssessedSetupChoice: pickDevexStep0CTarget, setupInteractionDeclaration: DEVEX_STEP0C_DECLARATION,",
    "      requestedPlanPath: '/tmp/gstack-test-plan-devex-floor.md', timeoutMs: 20_000, model: 'offline-fake', driver: fake.driver,",
    "    });",
    "    expect(obs.outcome).toBe('timeout');",
    "    expect(obs.auqObserved).toBe(false);",
    "    expect(fake.sent).not.toContain('1');",
    "    expect(fake.sent).not.toContain('2');",
    "  } finally { fs.rmSync(configDir, { recursive: true, force: true }); }",
    "});",
    "",
    "test('invalid setupInteractionDeclaration fails before launch', async () => {",
    "  const fake = createFakePtyDriver({ frames: [{ screen: 'Claude Code\\n> ' }] });",
    "  await expect(runPlanSkillFloorCheck({",
    "    skillName: 'plan-devex-review', slashCommand: '/plan-devex-review', followUpPrompt: FORCING_FLOOR_DEVEX,",
    "    setupInteractionDeclaration: DEVEX_STEP0C_DECLARATION, driver: fake.driver,",
    "  })).rejects.toThrow();",
    "  await expect(runPlanSkillFloorCheck({",
    "    skillName: 'plan-devex-review', slashCommand: '/plan-devex-review', followUpPrompt: FORCING_FLOOR_DEVEX,",
    "    pickAssessedSetupChoice: pickDevexStep0CTarget, driver: fake.driver,",
    "  })).rejects.toThrow();",
    "  for (const bad of ['', '   ', 'line1\\nline2', 'x'.repeat(601)]) {",
    "    await expect(runPlanSkillFloorCheck({",
    "      skillName: 'plan-devex-review', slashCommand: '/plan-devex-review', followUpPrompt: FORCING_FLOOR_DEVEX,",
    "      pickAssessedSetupChoice: pickDevexStep0CTarget, setupInteractionDeclaration: bad, driver: fake.driver,",
    "    })).rejects.toThrow();",
    "  }",
    "  expect(fake.launches).toHaveLength(0);",
    "});",
  ];
  const result = runIsolatedFloorTest(scriptLines.join('\n'));
  expect(result.exitCode, result.output).toBe(0);
}, 30_000);

test('plan-devex-finding-floor registration wires pickAssessedSetupChoice and setupInteractionDeclaration alongside devexSetupContext', () => {
  const p = (rel: string) => JSON.stringify(path.join(REPO_ROOT, rel));
  const result = runIsolatedFloorTest([
    "import { describe, expect, mock } from 'bun:test';",
    "import { CAPTURE_LONG_MS } from " + p('test/helpers/eval-budgets.ts') + ";",
    "import { FORCING_FLOOR_DEVEX } from " + p('test/fixtures/forcing-finding-seeds.ts') + ";",
    "import { DEVEX_STEP0C_DECLARATION, pickDevexStep0CTarget } from " + p('test/fixtures/devex-floor-target-picker.ts') + ";",
    "mock.module(" + p('test/helpers/e2e-gate.ts') + ", () => ({ describeE2ETier: (tier: string) => { expect(tier).toBe('gate'); return describe; } }));",
    "mock.module(" + p('test/helpers/claude-pty-runner.ts') + ", () => ({",
    "  runPlanSkillFloorCheck: async (opts: any) => {",
    "    expect(opts.skillName).toBe('plan-devex-review');",
    "    expect(opts.followUpPrompt).toBe(FORCING_FLOOR_DEVEX);",
    "    expect(opts.productType).toBe('sdk-documentation');",
    "    expect(opts.timeoutMs).toBe(CAPTURE_LONG_MS);",
    "    expect(opts.pickAssessedSetupChoice).toBe(pickDevexStep0CTarget);",
    "    expect(opts.setupInteractionDeclaration).toBe(DEVEX_STEP0C_DECLARATION);",
    "    expect(opts.devexSetupContext).toContain('Confirmed persona: a hands-on developer making a first SDK call.');",
    "    return { outcome: 'auq_observed', auqObserved: true, elapsedMs: 1, summary: 'ok', evidence: '' };",
    "  },",
    "}));",
    "await import(" + p('test/skill-e2e-plan-devex-finding-floor.test.ts') + ");",
  ].join('\n'));
  expect(result.exitCode, result.output).toBe(0);
}, 30_000);
