// Where Orimono keeps the table, the drawer and settings: the browser's localStorage. Some
// browsers won't allow it (a setting that blocks website data makes even reading it fail, which
// would stop Orimono from starting at all), and a device's storage can be full. Then everything
// goes on working from memory, and the page says plainly that nothing will be kept (main.ts).

import { firstVisit } from './firstvisit';

export type StorageProblem = 'blocked' | 'full';

const memory = new Map<string, string>();
let real: Storage | null = null;
let problem: StorageProblem | null = null;
let onProblem: ((p: StorageProblem) => void) | null = null;

// (A pretend first visit works from memory on purpose: nothing read, nothing kept, nothing said.)
if (!firstVisit) try {
  real = window.localStorage;
  real.setItem('orimono.probe', '1');
  real.removeItem('orimono.probe');
} catch (err) {
  // Full already at the start still allows reading what's there.
  if (real && isFull(err)) problem = 'full';
  else { real = null; problem = 'blocked'; }
}

function isFull(err: unknown) {
  return err instanceof DOMException && (err.name === 'QuotaExceededError' || err.code === 22);
}

function report(p: StorageProblem) {
  if (problem === 'blocked') return;
  problem = p;
  onProblem?.(p);
}

export const store = {
  getItem(key: string): string | null {
    if (memory.has(key)) return memory.get(key)!;
    try { return real?.getItem(key) ?? null; } catch { return null; }
  },
  setItem(key: string, value: string) {
    memory.set(key, value);
    if (!real) return;
    try {
      real.setItem(key, value);
      memory.delete(key); // kept for real: read it back from there
    } catch (err) {
      report(isFull(err) ? 'full' : 'blocked');
    }
  },
  removeItem(key: string) {
    memory.delete(key);
    try { real?.removeItem(key); } catch { /* nothing to undo */ }
  },
};

/** Whether things can't be kept, and why (null: all is well). */
export const storageProblem = () => problem;
/** Called when saving starts failing after the start (the device fills up). */
export function whenStorageFails(fn: (p: StorageProblem) => void) { onProblem = fn; }
