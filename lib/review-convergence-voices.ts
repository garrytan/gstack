/** Which reviewer a log row came from, and whether a recorded stop still holds. */
import { fromRecordedRefusal, isHardPermanentStopLock, isPermanentStopLock, type PermanentStopLike } from "./review-convergence-types";

export type CanonicalVoiceClass = "step9" | "adversarial-native" | "outside-voice" | "targeted" | "fix-check";

export function voiceClassFromLogRow(v: {
  skill: string;
  source?: string | null;
  outsideProvider?: string | null;
  outsideStatus?: string | null;
}): CanonicalVoiceClass {
  const isNative = v.source === "in-host" || v.source === "claude";
  const isOutside = !isNative && (v.skill === "codex-review" || Boolean(v.source) || Boolean(v.outsideProvider) || Boolean(v.outsideStatus));
  if (isOutside) return "outside-voice";
  if (v.skill === "adversarial-review" || v.skill === "edge-case-audit") return "adversarial-native";
  return "step9";
}

export interface LocalStopMatchLike extends PermanentStopLike {
  head?: string;
  tree?: string;
  run?: string;
}

export function isStopPermanentWithLedger(stop: LocalStopMatchLike, localStops?: readonly LocalStopMatchLike[]): boolean {
  return isPermanentStopLock(fromRecordedRefusal(stop, localStops));
}

export function isReceiptStopPermanentWithLedger(r: LocalStopMatchLike, localStops?: readonly LocalStopMatchLike[]): boolean {
  return r.mark === "stop" && isStopPermanentWithLedger({ ...r, source: "stop" }, localStops);
}

export const isHardReceiptStop = (r: LocalStopMatchLike & { mark?: string }, localStops?: readonly LocalStopMatchLike[]): boolean =>
  r.mark === "stop" && isHardPermanentStopLock(fromRecordedRefusal({ ...r, source: "stop" }, localStops));
