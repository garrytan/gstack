/**
 * W2 calibration request configurations, keyed by distinct request (prompt
 * builder, model, max_tokens, stream, effort, thresholds), not by test case.
 * Each config builds prompts through the same builder the eval sends; "old" is
 * today's request and "new" adds only the JSON schema (comparison 1). `arm` is
 * the finished Fable 5.1 run (analysis only); the live config draws the same
 * corpus with today's judge under its own id.
 */
import { ARM_CALIBRATED_JUDGE_MODEL, ARM_JUDGE_MODEL, ARM_JUDGE_SCHEMA, armCalibrationId, buildArmJudgePrompt, parseArmJudgeResponse } from '../../test/helpers/llm-judge';
import type { CalibrationConfig } from '../../scripts/judge-calibration';

const ARM_CALIBRATION: CalibrationConfig = {
  id: 'arm', priority: 1, cases: ['arm-benchmark (skill-e2e-arm-benchmark.test.ts)'], model: ARM_CALIBRATED_JUDGE_MODEL, historical: true,
  build: inputs => buildArmJudgePrompt(inputs.task!.trimEnd(), inputs.diff!),
  oldOptions: {},
  newOptions: { jsonSchema: ARM_JUDGE_SCHEMA },
  validate: value => { parseArmJudgeResponse(value); },
  verdict: samples => {
    const scores = samples.map(sample => parseArmJudgeResponse(sample).over_engineering).sort((a, b) => a - b);
    return scores[Math.floor(scores.length / 2)]! <= 1 ? 'pass' : 'fail';
  },
  estimatedOutputTokens: 300,
};

export const CALIBRATION_CONFIGS: CalibrationConfig[] = [
  ARM_CALIBRATION,
  { ...ARM_CALIBRATION, id: armCalibrationId('arm', ARM_JUDGE_MODEL), corpus: 'arm', priority: 2, model: ARM_JUDGE_MODEL, historical: false },
];
