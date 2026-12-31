// Tap tempo: the times of a run of taps in, the tempo they were counting out. One tap = one thread (a quarter
// of a beat), so the taps fall exactly as the threads will. (neg2sode, 29 Dec 2026; one tap was one beat before)

/** A pause longer than this ends the run (so the slowest that can be tapped is 7.5 BPM, under the knob's own lowest). */
const PAUSE_MS = 2000;
/** The tempo is set from the third tap: two may be a stray double-tap, and the tempo has no undo. */
const ENOUGH = 3;
/** From this many steady taps the tempo shows to 0.1 BPM. One tap is one thread, so the
 *  reading is a quarter of a song's BPM, and by the 8th tap rounding it to whole BPM is the bigger error.
 *  (31 Dec 2026; it was the 16th) */
const FINE = 8;
/** At most this many of the latest taps count. */
const KEEP = 32;
/** The latest few always count; an older one only while it still lies on the line through the rest (within
 *  STRAY of a gap), so a tempo that drifts is followed. */
const RECENT = 8;
const STRAY = 0.06;
/** A gap this many times longer or shorter than the run's own is a new tempo, or a missed tap. */
const OFF = 1.5;

export class TapTempo {
  private times: number[] = [];

  /** Whether the run is long and steady enough to be read to 0.1 BPM. */
  get fine() { return this.times.length >= FINE; }

  /** Take a tap at `t` (ms). Gives the tempo in BPM, unrounded (it may be multiplied before it is shown), or null while there are too few taps to tell. */
  tap(t: number): number | null {
    const last = this.times.at(-1);
    if (last !== undefined) {
      const gap = t - last;
      if (gap <= 0 || gap > PAUSE_MS) this.times = [];
      else if (this.times.length > 1) {
        const ratio = gap / this.gap();
        // Start again from this gap: the next tap settles it.
        if (ratio > OFF || ratio < 1 / OFF) this.times = [last];
      }
    }
    this.times.push(t);
    if (this.times.length > KEEP) this.times.shift();
    while (this.times.length > RECENT && this.oldestStrays()) this.times.shift();
    if (this.times.length < ENOUGH) return null;
    return 60000 / this.gap() / 4;
  }

  reset() { this.times = []; }

  /** Whether the oldest tap is off the line through them all: it belongs to a tempo since left behind. */
  private oldestStrays() {
    const n = this.times.length, first = this.times[0], step = this.gap();
    const mean = this.times.reduce((sum, t) => sum + (t - first), 0) / n;
    return Math.abs(mean - step * (n - 1) / 2) > STRAY * step;
  }

  /** The time from one tap to the next in ms: the best straight line through the taps, so no single uneven one counts for much. */
  private gap() {
    const n = this.times.length, mid = (n - 1) / 2;
    let top = 0, bottom = 0;
    this.times.forEach((t, i) => { top += (i - mid) * (t - this.times[0]); bottom += (i - mid) ** 2; });
    return top / bottom;
  }
}
