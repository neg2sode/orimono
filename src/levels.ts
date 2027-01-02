// Row levels: how loud each row is, and which are muted or soloed. They follow the same string as the
// tempo: a fabric tied to the table's thread sounds at the table's levels; one whose bow is cut has its
// own. They go with a fabric into copies, the drawer, the bin, links and files. (neg2sode, 2 Jan 2027)
// A set of levels is never changed in place, so several fabrics may safely hold the same one.

import { ROWS, type RowTag } from './constants';

/** A row's fader: level in dB (0 = the kit's own level), mute and solo. */
export interface RowMix { db: number; mute: boolean; solo: boolean }
/** Only rows that were touched; a missing row is at 0 dB. */
export type Mix = Partial<Record<RowTag, RowMix>>;

/** What a fabric has of its own when its bow is cut. */
export interface Own { bpm: number; mix: Mix }

export const DB_MIN = -24, DB_MAX = 12;
const FLAT: RowMix = { db: 0, mute: false, solo: false };
export const levelOf = (mix: Mix, tag: RowTag): RowMix => mix[tag] ?? FLAT;

/** Whether a row can be heard: not muted, and not left out by another row's solo. */
export function audible(mix: Mix, tag: RowTag): boolean {
  const m = levelOf(mix, tag);
  return !m.mute && (m.solo || !ROWS.some((t) => mix[t]?.solo));
}

/** Whether two sets of levels sound the same (to the fader's 0.1 dB). */
export const sameMix = (a: Mix, b: Mix) => ROWS.every((t) => {
  const x = levelOf(a, t), y = levelOf(b, t);
  return Math.round(x.db * 10) === Math.round(y.db * 10) && x.mute === y.mute && x.solo === y.solo;
});
