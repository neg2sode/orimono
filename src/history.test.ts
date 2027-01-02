import { expect, it } from 'vitest';
import { History } from './history';
import { fresh, setHit } from './model';

it('what changed along with a step is swapped back on undo and forth on redo, and only for that step', () => {
  const h = new History(fresh(), () => {});
  const hit = (ti: number) => setHit(h.current, ti, 'BD', { v: 1 });
  h.apply(hit(0));
  let tempo = 90, other = 72;
  h.apply(hit(1), () => { [tempo, other] = [other, tempo]; });
  h.apply(hit(2));
  h.undo(); expect(tempo).toBe(90);
  tempo = 95; // changed since: undo and redo bring that back, not the 90
  h.undo(); expect(tempo).toBe(72);
  h.undo(); expect(tempo).toBe(72);
  h.redo(); h.redo(); expect(tempo).toBe(95);
  h.redo(); expect(tempo).toBe(95);
});
