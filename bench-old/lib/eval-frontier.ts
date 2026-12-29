import roster from './eval-frontier.json';

export type EvalSeat = keyof typeof roster.models;

export function evalFrontier(seat: EvalSeat): string {
  return roster.models[seat];
}
