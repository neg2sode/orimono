import { describe, expect, it } from 'vitest';
import { TapTempo } from './tap';

/** Tap at these times, and give what each tap reads (rounded). */
const run = (times: number[], tt = new TapTempo()) => times.map((t) => { const b = tt.tap(t); return b === null ? null : Math.round(b); });

describe('tap tempo', () => {
  it('reads from the third tap', () => {
    expect(run([1000, 1500, 2000, 2500])).toEqual([null, null, 120, 120]);
  });
  it('evens out unsteady taps', () => {
    const wobble = [0, 12, -10, 8, -12, 10, -6, 4];
    expect(Math.abs(run(wobble.map((w, i) => 1000 + i * 500 + w)).at(-1)! - 120)).toBeLessThanOrEqual(1);
  });
  it('starts again after a pause', () => {
    expect(run([0, 500, 1000, 4000, 4400, 4800])).toEqual([null, null, 120, null, null, 150]);
  });
  it('moves to a clearly different tempo within two gaps', () => {
    expect(run([0, 1000, 2000, 2400, 2800])).toEqual([null, null, 60, null, 150]);
  });
  it('gives no wrong tempo for a missed tap, and picks up again', () => {
    expect(run([0, 500, 1000, 2000, 2500, 3000])).toEqual([null, null, 120, null, null, 120]);
  });
  it('follows a drifting tempo', () => {
    const times = [0];
    for (let i = 0; i < 30; i++) times.push(times.at(-1)! + (i < 10 ? 600 : 500));
    expect(run(times).at(-1)).toBe(120);
  });
  it('forgets the run on reset', () => {
    const tt = new TapTempo();
    run([0, 500, 1000], tt);
    tt.reset();
    expect(tt.tap(1500)).toBeNull();
  });
});
