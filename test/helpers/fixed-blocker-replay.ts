/**
 * Replay of a case as main planned it while a fixed blocker still raised a light diff to standard. A new CRITICAL raises it to the
 * same readers, so the frozen grids keep their hashes. Only light-depth cases with a fixed blocker are touched.
 */
import { planReview, type PlanInput } from '../../lib/review-depth';

export const asMainWhenAFixRaised = <T extends PlanInput>(input: T): T =>
  input.history.fixedBlocking && planReview(input).depth === 'light' ? { ...input, criticalFound: true } : input;
