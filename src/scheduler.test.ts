import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Engine } from './audio';
import { newFabric } from './model';
import { Scheduler } from './scheduler';

// Starting on a given beat (Play held and let go): the first thread belongs to `when`.
describe('starting on a moment', () => {
  afterEach(() => vi.unstubAllGlobals());
  /** Start 8 threads at 30 BPM (half a second each) at audio time 10 with the first belonging to `when`; when each is booked for. */
  const booked = (when?: number) => {
    const ctx = { currentTime: 10 }, times: number[] = [];
    let wake = () => {};
    vi.stubGlobal('window', { setInterval: (f: () => void) => { wake = f; return 0; }, clearInterval: () => {} });
    const p = newFabric();
    p.bpm = 30;
    const s = new Scheduler({ ctx, resume() {}, play() {}, silence() {} } as unknown as Engine, () => p);
    s.onThread = (_, t) => times.push(t);
    s.start(undefined, 0, when);
    while (times.length < 8) { ctx.currentTime += 0.025; wake(); }
    return times;
  };
  const near = (got: number[], want: number[]) => got.forEach((t, i) => expect(t).toBeCloseTo(want[i], 5));

  it('starts straight away with no moment given, and keeps an even time', () => {
    near(booked(), [0, 1, 2, 3, 4, 5, 6, 7].map((i) => 10.06 + i * 0.5));
  });
  it('waits for a moment still to come', () => {
    near(booked(10.2), [0, 1, 2, 3, 4, 5, 6, 7].map((i) => 10.2 + i * 0.5));
  });
  it('sounds the first thread at once when its moment has gone by, then catches up', () => {
    // 165 ms late: threads 2 and 3 make up 100 and 65 ms, and from the third all are in place.
    near(booked(9.84), [10.005, 10.405, ...[2, 3, 4, 5, 6, 7].map((i) => 9.84 + i * 0.5)]);
  });
});
