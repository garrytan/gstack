/**
 * Who a record names: gstack itself, which can never approve or hold anything, or a person. And the ids public text never carries.
 */

/** A ruler gstack names for itself (the no-stop default's `gstack no-stop default (K1)`) is no owner. */
const GSTACK_ACTOR = /^gstack\b/i;

/**
 * A crew named after gstack, in its brand capitals with a capitalised word after it (`GStack Minder (GSTA-36)`), is a person's
 * crew: GSTACK_ACTOR's prefix match refused it as --by on every owner record. gstack writes each name of its own in lower case
 * (GSTACK_ACTOR_NAMES), so this exemption on top of the catch admits none of them.
 */
const GSTACK_NAMED_CREW = /^GStack [A-Z]/;

/** The names gstack itself writes as `by`, matched whole: `gstack-evals Captain` or `GStack Minder` is a person's crew, not gstack. */
const GSTACK_ACTOR_NAMES: readonly string[] = ['gstack', 'gstack no-stop default (K1)'];

export const isGstackActorName = (by: string) => GSTACK_ACTOR_NAMES.some(n => n.toLowerCase() === by.trim().toLowerCase());

export const isGstackActor = (by: string) => GSTACK_ACTOR.test(by.trim()) && !(GSTACK_NAMED_CREW.test(by.trim()) && !isGstackActorName(by));

/** Where a lane relays the owner's ruling from: `<thread code>:<message id or timestamp>`, a message a reader can look up. */
export const OWNER_REF = /^[A-Z][A-Z0-9]*-[1-9]\d*:[A-Za-z0-9][\w.:+-]*$/;

/**
 * A Capy thread or message id, which public text never carries: a `jam_`, `icm_` or `iev_` id, or OWNER_REF's shape with a message
 * part that is a Capy id, an ISO date or epoch seconds. `SHA-256:abc`, `UTF-8:x` and a file name such as `test/jam_fix.ts` are text.
 */
export const INTERNAL_ID = /\b(?:(?<!\/)|(?=(?:jam|icm|iev)_[A-Za-z0-9]{26}(?![A-Za-z0-9])))(?:jam|icm|iev)_[A-Za-z0-9]+|\b[A-Z][A-Z0-9]*-[1-9]\d*:(?=(?:jam|icm|iev)_[A-Za-z0-9]|\d{4}-\d\d-\d\d|\d{9,}(?!\w))[A-Za-z0-9][\w.:+-]*/;

/** What public text says in place of an INTERNAL_ID. */
const PRIVATE_REF = 'a private message';

export const redactInternalIds = (text: string) => text.replace(new RegExp(INTERNAL_ID.source, 'g'), PRIVATE_REF);

/** OWNER_REF in words, for the refusals and help that name it; a refusal never echoes the rejected ref, which may hold anything (#4718). */
export const OWNER_REF_SHAPE = '<thread code>:<message id or timestamp>, where the thread code is an uppercase letter, then uppercase letters or digits, a dash and a number from 1, and the message part starts with a letter or digit (GSTA-36:2026-11-19T12:29:59Z)';
