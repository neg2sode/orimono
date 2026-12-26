// Tap tempo: the times of a run of taps in, the tempo they were counting out. One tap = one beat.

/** A pause longer than this ends the run (so the slowest tempo that can be tapped is 30 BPM). */
const PAUSE_MS = 2000;
/** The tempo is set from the third tap: two may be a stray double-tap, and the tempo has no undo. */
const ENOUGH = 3;
/** Only the latest taps count, so a tempo that drifts is followed. */
const KEEP = 8;
/** A gap this many times longer or shorter than the run's own is a new tempo, or a missed tap. */
const OFF = 1.5;

export class TapTempo {
  private times: number[] = [];

  /** Take a tap at `t` (ms). Gives the tempo in BPM, or null while there are too few taps to tell. */
  tap(t: number): number | null {
    const last = this.times.at(-1);
    if (last !== undefined) {
      const gap = t - last;
      if (gap <= 0 || gap > PAUSE_MS) this.times = [];
      else if (this.times.length > 1) {
        const ratio = gap / this.beat();
        // Start again from this gap: the next tap settles it.
        if (ratio > OFF || ratio < 1 / OFF) this.times = [last];
      }
    }
    this.times.push(t);
    if (this.times.length > KEEP) this.times.shift();
    return this.times.length < ENOUGH ? null : 60000 / this.beat();
  }

  reset() { this.times = []; }

  /** The length of a beat in ms: the best straight line through the taps, so no single uneven one counts for much. */
  private beat() {
    const n = this.times.length, mid = (n - 1) / 2;
    let top = 0, bottom = 0;
    this.times.forEach((t, i) => { top += (i - mid) * (t - this.times[0]); bottom += (i - mid) ** 2; });
    return top / bottom;
  }
}
