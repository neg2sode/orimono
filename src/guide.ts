// The first-time guide's two visuals (neg2sode, 16 Dec 2026):
//  - the cloud: a speech cloud with someone hidden behind it. Irregular, round-ish, its edge
//    breathing slowly while it floats; words pop out one at a time, each with a small sound.
//  - the camera: a screen-recording move over the whole interface. It pushes in on a corner,
//    pans, and pulls back out, as if someone were looking over the same screen.
// What the guide says and when lives in main.ts; this file only draws and moves.

const still = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

/** A tiny seeded random, so each cloud keeps its own irregular shape while it breathes. */
function seeded(seed: number) {
  let s = seed >>> 0 || 1;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

/** One bubble of the cloud: its element and the shape it is drawn to. */
interface Bubble {
  el: HTMLDivElement;
  words: HTMLParagraphElement;
  path: SVGPathElement;
  svg: SVGSVGElement;
  w: number;
  h: number;
  lobes: { size: number; phase: number }[];
}

/**
 * The speech cloud. Something new said replaces what was said before (it floats off). Within
 * one thing said, its parts are bubbles of their own, popping out one after another with a
 * beat's pause, like the cadence of speech: each stacks under the one before, a little over it
 * and to one side or the other, and the earlier ones dim.
 */
export class Cloud {
  readonly el: HTMLDivElement;
  private bubbles: Bubble[] = [];
  private raf = 0;
  private timers: number[] = [];
  private gone = true;
  private made = 0;
  static GAP = 3; // steps of silence between two sentences

  constructor() {
    this.el = document.createElement('div');
    this.el.id = 'cloud';
    this.el.hidden = true;
    this.el.setAttribute('role', 'status');
    document.body.append(this.el);
  }

  get showing() { return !this.gone; }

  /** How many steps something takes to say, pauses between its parts included. */
  static steps(parts: string | string[], gap = Cloud.GAP) {
    const ss = typeof parts === 'string' ? [parts] : parts;
    return ss.reduce((n, x) => n + x.split(/\s+/).length, 0) + (ss.length - 1) * gap;
  }

  /**
   * gap: steps of silence between two parts.
   * Say `text`, a sentence per bubble. Word k (counting pauses as steps) pops out at `at(k)` ms
   * from now, and `tick(k)` is called as it does (the small sound). Resolves when the last
   * word is out.
   */
  say(parts: string | string[], at: (k: number) => number, tick: (k: number) => void, gap = Cloud.GAP): Promise<void> {
    this.clearTimers();
    const old = this.bubbles; // what was said before floats off
    this.bubbles = [];
    old.forEach((b) => this.drop(b));
    const ss = typeof parts === 'string' ? [parts] : parts, text = ss.join(' ');
    this.gone = false;
    this.el.hidden = false;
    if (!this.raf) this.raf = requestAnimationFrame(this.frame);
    this.el.setAttribute('aria-label', text);
    return new Promise((done) => {
      let k = 0;
      if (!ss.length) return done();
      ss.forEach((sentence, si) => {
        const words = sentence.split(/\s+/);
        const first = k;
        this.timers.push(window.setTimeout(() => {
          const b = this.bubble(words);
          [...b.words.children].forEach((w, j) => {
            const pop = () => { w.classList.add('in'); tick(first + j); if (si === ss.length - 1 && j === words.length - 1) done(); };
            if (j === 0) pop();
            else this.timers.push(window.setTimeout(pop, Math.max(0, at(first + j) - at(first))));
          });
        }, Math.max(0, at(first))));
        k += words.length + gap;
      });
    });
  }

  /** A new bubble under the others. */
  private bubble(words: string[]): Bubble {
    const el = document.createElement('div');
    el.className = 'bubble';
    el.innerHTML = '<div class="bubble-float"><svg class="cloud-shape" aria-hidden="true"><path /></svg><p class="cloud-words"></p></div>';
    const p = el.querySelector('p')!;
    words.forEach((w, j) => {
      const s = document.createElement('span');
      s.className = 'w';
      s.textContent = w;
      p.append(s);
      if (j < words.length - 1) p.append(' ');
    });
    // Each one a little to one side or the other, and its own wiggle.
    const n = this.made++;
    el.style.setProperty('--side', `${n % 2 ? -18 : 0}px`);
    el.style.setProperty('--wig', `${2.6 + (n % 3) * 0.35}s`);
    el.style.setProperty('--wig-delay', `${-(n * 0.7)}s`);
    this.el.append(el);
    const rnd = seeded(7 + n * 13);
    const b: Bubble = {
      el, words: p, path: el.querySelector('path')!, svg: el.querySelector('svg')!, w: p.offsetWidth, h: p.offsetHeight,
      lobes: Array.from({ length: 24 }, () => ({ size: 0.8 + rnd() * 0.4, phase: rnd() * Math.PI * 2 })),
    };
    this.bubbles.push(b);
    // Earlier ones step back; past three, the oldest floats off.
    this.bubbles.forEach((x, i) => x.el.classList.toggle('earlier', i < this.bubbles.length - 1));
    this.draw(b, performance.now() / 1000);
    return b;
  }

  private drop(b: Bubble, delay = 0) {
    // Out of the stack's flow where it is, so what comes next takes its place at once.
    b.el.style.top = `${b.el.offsetTop}px`;
    b.el.classList.add('dropped');
    b.el.style.animationDelay = `${delay}s`;
    b.el.classList.add('leaving');
    window.setTimeout(() => b.el.remove(), still() ? 0 : 650 + delay * 1000);
  }

  /** Every bubble floats off, the oldest first, and the cloud goes. */
  leave(): Promise<void> {
    this.clearTimers();
    if (this.gone) return Promise.resolve();
    this.gone = true;
    const all = this.bubbles;
    this.bubbles = [];
    all.forEach((b, i) => this.drop(b, still() ? 0 : i * 0.12));
    return new Promise((done) => {
      window.setTimeout(() => {
        if (!this.gone) return done(); // speaking again meanwhile
        this.el.hidden = true;
        cancelAnimationFrame(this.raf);
        this.raf = 0;
        done();
      }, still() ? 0 : 700 + all.length * 120);
    });
  }

  private clearTimers() {
    this.timers.forEach((t) => window.clearTimeout(t));
    this.timers = [];
  }

  private frame = (now: number) => {
    this.raf = requestAnimationFrame(this.frame);
    for (const b of this.bubbles) this.draw(b, still() ? 0 : now / 1000);
  };

  /**
   * The pebble (chosen 16 Dec 2026): a soft rounded box around the words whose outline drifts a
   * little, in and out, around its steady shape, each part of the edge at its own slow pace (the
   * local moving within the global). The bubble itself stays put.
   */
  private draw(b: Bubble, t: number) {
    const { w, h } = b;
    const pts = around(w, h, Math.min(22, h / 2), 16).map((p, i) => {
      const d = wander(b.lobes, i, t) * 1.3;
      return { x: p.x + p.nx * d, y: p.y + p.ny * d };
    });
    b.path.setAttribute('d', smooth(pts));
    b.svg.setAttribute('width', String(w));
    b.svg.setAttribute('height', String(h));
  }
}

/** A slow wander for part i of an edge, between -1 and 1: two sines out of step. */
function wander(rnd: { size: number; phase: number }[], i: number, t: number) {
  const a = rnd[i % rnd.length], c = rnd[(i + 3) % rnd.length];
  return Math.sin(t * (0.45 + (a.size - 0.8) * 1.25) + i * 1.7) * 0.6 + Math.sin(t * (0.23 + (c.size - 0.8) * 0.75) + i * 0.9 + a.phase) * 0.4;
}

/** Points evenly spaced round a w × h box with corners of radius r, each with its outward direction. */
function around(w: number, h: number, r: number, step: number) {
  r = Math.min(r, w / 2, h / 2);
  const sw = w - 2 * r, sh = h - 2 * r, arc = (Math.PI / 2) * r;
  const total = 2 * sw + 2 * sh + 4 * arc, n = Math.max(8, Math.round(total / step));
  const corner = (cx: number, cy: number, a0: number, u: number) => {
    const a = a0 + u * (Math.PI / 2);
    return { x: cx + Math.cos(a) * r, y: cy + Math.sin(a) * r, nx: Math.cos(a), ny: Math.sin(a) };
  };
  const out: { x: number; y: number; nx: number; ny: number }[] = [];
  for (let k = 0; k < n; k++) {
    let d = (k / n) * total;
    if (d <= sw) { out.push({ x: r + d, y: 0, nx: 0, ny: -1 }); continue; } d -= sw;
    if (d <= arc) { out.push(corner(w - r, r, -Math.PI / 2, d / arc)); continue; } d -= arc;
    if (d <= sh) { out.push({ x: w, y: r + d, nx: 1, ny: 0 }); continue; } d -= sh;
    if (d <= arc) { out.push(corner(w - r, h - r, 0, d / arc)); continue; } d -= arc;
    if (d <= sw) { out.push({ x: w - r - d, y: h, nx: 0, ny: 1 }); continue; } d -= sw;
    if (d <= arc) { out.push(corner(r, h - r, Math.PI / 2, d / arc)); continue; } d -= arc;
    if (d <= sh) { out.push({ x: 0, y: h - r - d, nx: -1, ny: 0 }); continue; } d -= sh;
    out.push(corner(r, r, Math.PI, Math.min(1, d / arc)));
  }
  return out;
}

/** A smooth closed curve through the points (Catmull-Rom, as Béziers). */
function smooth(pts: { x: number; y: number }[]) {
  const n = pts.length, P = (i: number) => pts[(i + n) % n], f = (v: number) => v.toFixed(1);
  let d = `M${f(P(0).x)} ${f(P(0).y)}`;
  for (let i = 0; i < n; i++) {
    const p0 = P(i - 1), p1 = P(i), p2 = P(i + 1), p3 = P(i + 2);
    d += `C${f(p1.x + (p2.x - p0.x) / 6)} ${f(p1.y + (p2.y - p0.y) / 6)} ${f(p2.x - (p3.x - p1.x) / 6)} ${f(p2.y - (p3.y - p1.y) / 6)} ${f(p2.x)} ${f(p2.y)}`;
  }
  return d + 'Z';
}

/**
 * The camera: moves a few elements as one picture. It keeps screen point B where it is and
 * shows the original screen's point A there, magnified s times: p → B + s·(p − A).
 * At s = 1 with A = B nothing has moved.
 */
export class Camera {
  private base = new Map<HTMLElement, { L: number; T: number }>();
  s = 1;
  ax = 0;
  ay = 0;
  private bx = 0;
  private by = 0;
  private anim = 0;
  active = false;

  constructor(private els: () => HTMLElement[]) {}

  /** Start filming, holding screen point (bx, by) still. */
  begin(bx: number, by: number) {
    this.reset();
    for (const el of this.els()) {
      const r = el.getBoundingClientRect();
      this.base.set(el, { L: r.left, T: r.top });
    }
    this.bx = this.ax = bx;
    this.by = this.ay = by;
    this.s = 1;
    this.active = true;
    document.body.classList.add('filming');
  }

  /** Glide to magnification s on original point (ax, ay), over ms. */
  go(s: number, ax: number, ay: number, ms: number): Promise<void> {
    cancelAnimationFrame(this.anim);
    if (!this.active) return Promise.resolve();
    const from = { s: this.s, ax: this.ax, ay: this.ay };
    const t0 = performance.now();
    const ease = (u: number) => (u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2);
    return new Promise((done) => {
      const step = (now: number) => {
        if (!this.active) return done();
        const u = ms <= 0 ? 1 : Math.min(1, (now - t0) / ms), e = ease(u);
        this.s = from.s + (s - from.s) * e;
        this.ax = from.ax + (ax - from.ax) * e;
        this.ay = from.ay + (ay - from.ay) * e;
        this.apply();
        if (u < 1) this.anim = requestAnimationFrame(step);
        else done();
      };
      this.anim = requestAnimationFrame(step);
    });
  }

  /** Back to the plain screen: glide (ms), then let go of everything. */
  async out(ms: number) {
    if (!this.active) return;
    await this.go(1, this.bx, this.by, ms);
    this.reset();
  }

  /** Put everything back at once. */
  reset() {
    cancelAnimationFrame(this.anim);
    for (const el of this.base.keys()) { el.style.transform = ''; el.style.transformOrigin = ''; }
    this.base.clear();
    this.s = 1;
    this.active = false;
    document.body.classList.remove('filming');
  }

  private apply() {
    const { s, ax, ay, bx, by } = this;
    for (const [el, { L, T }] of this.base) {
      // translate t so that L + t + s·(p − L) = B + s·(p − A): t = B − s·A − (1 − s)·L
      const tx = bx - s * ax - (1 - s) * L, ty = by - s * ay - (1 - s) * T;
      el.style.transformOrigin = '0 0';
      el.style.transform = `translate(${tx.toFixed(2)}px, ${ty.toFixed(2)}px) scale(${s.toFixed(4)})`;
    }
  }
}
