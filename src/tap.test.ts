import { describe, expect, it } from 'vitest';
import { TapTempo } from './tap';

/** Tap at these times, and give what each tap reads (rounded). */
const run = (times: number[], tt = new TapTempo()) => times.map((t) => { const b = tt.tap(t); return b === null ? null : Math.round(b); });

// One tap = one thread, a quarter of a beat: taps 125 ms apart are 120 BPM, 500 ms apart 30.
describe('tap tempo', () => {
  it('reads from the third tap', () => {
    expect(run([1000, 1500, 2000, 2500])).toEqual([null, null, 30, 30]);
  });
  it('evens out unsteady taps', () => {
    const wobble = [0, 12, -10, 8, -12, 10, -6, 4];
    expect(Math.abs(run(wobble.map((w, i) => 1000 + i * 500 + w)).at(-1)! - 30)).toBeLessThanOrEqual(0.25);
  });
  it('is worth a decimal from the 16th tap, and never rounds by itself', () => {
    const tt = new TapTempo();
    const got = Array.from({ length: 16 }, (_, i) => tt.tap(1000 + i * (15000 / 93.4)));
    expect(got[14]).toBeCloseTo(93.4);
    expect(tt.fine).toBe(true);
    expect(got[15]).toBeCloseTo(93.4);
  });
  it('is no longer fine when the tempo moves, then settles on the new one', () => {
    const tt = new TapTempo();
    let t = 0;
    for (let i = 0; i < 24; i++) tt.tap(t += 125);
    expect(tt.fine).toBe(true);
    const got: (number | null)[] = [], fine: boolean[] = [];
    for (let i = 0; i < 24; i++) { got.push(tt.tap(t += 15000 / 110.5)); fine.push(tt.fine); }
    expect(fine).toContain(false);
    expect(got.at(-1)).toBeCloseTo(110.5);
  });
  it('starts again after a pause', () => {
    expect(run([0, 500, 1000, 4000, 4400, 4800])).toEqual([null, null, 30, null, null, 38]);
  });
  it('moves to a clearly different tempo within two gaps', () => {
    expect(run([0, 1000, 2000, 2400, 2800])).toEqual([null, null, 15, null, 38]);
  });
  it('gives no wrong tempo for a missed tap, and picks up again', () => {
    expect(run([0, 500, 1000, 2000, 2500, 3000])).toEqual([null, null, 30, null, null, 30]);
  });
  it('follows a drifting tempo', () => {
    const times = [0];
    for (let i = 0; i < 30; i++) times.push(times.at(-1)! + (i < 10 ? 600 : 500));
    expect(run(times).at(-1)).toBe(30);
  });
  it('forgets the run on reset', () => {
    const tt = new TapTempo();
    run([0, 500, 1000], tt);
    tt.reset();
    expect(tt.tap(1500)).toBeNull();
  });
});
