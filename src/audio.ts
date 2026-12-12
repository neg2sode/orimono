// Sample playback (§10.4): velocity picks the closest recorded strength, takes alternate at
// random (never the same twice in a row), sounds ring past their cell, and each row
// chokes its own previous sound. A closed or pedal hat also chokes the open hat.

import type { RowTag } from './constants';

/** A take: its FLAC (`file`, fingerprint `v`) and its Opus copy (`opus`, `ov`). */
interface TakeDef { file: string; leadMs: number; v?: string; opus?: string; ov?: string }
interface LayerDef { loudDb: number; takes: TakeDef[] }
interface RowDef { tag: RowTag; name: string; gainDb: number; floorMs: number; chokes: RowTag[]; layers: LayerDef[] }
interface Manifest { rows: RowDef[] }

interface Take { buffer: AudioBuffer; lead: number }
interface Layer { loudDb: number; takes: Take[] }
interface Row { def: RowDef; layers: Layer[]; lastTake: Take | null }
/** A sounding hit. `at`: the moment it was played for (its beat, before any lead-in). */
interface Voice { src: AudioBufferSourceNode; gain: GainNode; base: number; at: number }

/** A row's fader: level in dB (0 = the kit's own level), mute and solo. */
export interface RowMix { db: number; mute: boolean; solo: boolean }

/** Where the kit is kept on the device between visits. */
const KIT_CACHE = 'orimono-kit';
/** The cymbals, in the order they load after everything else (open hat first: most beats use it). */
const LATER: RowTag[] = ['OH', 'RD', 'CR'];

const CHOKE_FADE = 0.004; // seconds: short enough to feel instant, long enough not to click

type Session = { type: string };
const session = () => (navigator as Navigator & { audioSession?: Session }).audioSession;

export class Engine {
  // The sound output. It can be replaced (renew) when the phone hands it back broken after the
  // screen was off: on iPhones it comes back late (~1.5 s) or obeying the silent switch again.
  // The decoded sounds are kept and reused by the new output.
  // (An engine made for rendering works on an offline context; it never uses the live-only calls.)
  private _ctx!: BaseAudioContext;
  get ctx() { return this._ctx as AudioContext; }
  private master!: GainNode;
  private rows = new Map<RowTag, Row>();
  private voices = new Map<RowTag, Voice>();
  /** Every booked or sounding voice, so Stop can silence hits that haven't started yet. */
  private live = new Set<Voice>();
  private buses = new Map<RowTag, GainNode>();
  private mixState: Partial<Record<RowTag, RowMix>> = {};
  /** How many times the output has been replaced (shown by orimonoSound()). */
  renewals = 0;

  constructor(offline?: { ctx: OfflineAudioContext; from: Engine }) {
    if (offline) {
      this._ctx = offline.ctx;
      this.rows = offline.from.rows;
      this.mixState = offline.from.mixState;
      this.graph();
      return;
    }
    this.claimSession(false);
    this.build();
  }

  // An instrument, not a notification: on iPhones that allow it (iOS 17 and later), ask to
  // sound even when the silent switch is on. Elsewhere this does nothing. After the screen has
  // been off iOS can forget the request, so `again` withdraws it and asks afresh.
  private claimSession(again: boolean) {
    try {
      const s = session();
      if (!s) return;
      if (again) s.type = 'auto';
      s.type = 'playback';
    } catch { /* not supported: the silent switch decides */ }
  }

  private build() {
    this._ctx = new AudioContext({ latencyHint: 'interactive' });
    this.graph();
  }

  private graph() {
    const limiter = this.ctx.createDynamicsCompressor();
    limiter.threshold.value = -6;
    limiter.knee.value = 6;
    limiter.ratio.value = 8;
    limiter.attack.value = 0.002;
    limiter.release.value = 0.15;
    this.master = this.ctx.createGain();
    this.master.gain.value = 0.9;
    this.master.connect(limiter).connect(this.ctx.destination);
    this.buses.clear();
    for (const tag of this.rows.keys()) this.addBus(tag);
    this.applyMix();
  }

  private addBus(tag: RowTag) {
    const bus = this.ctx.createGain();
    bus.connect(this.master);
    this.buses.set(tag, bus);
  }

  /** Throw the sound output away and make a fresh one, keeping the loaded sounds. Only while
   *  nothing is playing: the new output's clock starts again from zero. */
  renew() {
    const old = this._ctx;
    this.live.clear();
    this.voices.clear();
    this.claimSession(true);
    this.build();
    this.renewals++;
    void (old as AudioContext).close().catch(() => { /* already closed */ });
  }

  /** Let the sound output rest while the page is out of sight and nothing plays. */
  rest() {
    if (this.ctx.state === 'running') void this.ctx.suspend().catch(() => {});
  }

  /** The longest any sound rings, in seconds (how far a render must start early). */
  get longestRing() {
    let s = 0;
    for (const r of this.rows.values()) for (const l of r.layers) for (const t of l.takes) s = Math.max(s, t.buffer.duration);
    return s;
  }

  /**
   * Render hits into a seamless loop of `seconds` (Export WAV). Hits are given in loop time
   * (0 to `seconds`). The render starts early by the longest ring, booking the end of the loop
   * before 0 as well, so the loop's first moments carry the previous time round's ringing tails,
   * and books the next time round's start, so sounds that swell before their beat are in too.
   */
  async render(hits: { row: RowTag; v: number; time: number }[], seconds: number): Promise<AudioBuffer> {
    const pre = Math.ceil(this.longestRing * 10) / 10;
    const rate = this.ctx.sampleRate;
    const ctx = new OfflineAudioContext(2, Math.ceil((pre + seconds) * rate), rate);
    const e = new Engine({ ctx, from: this });
    const booked: typeof hits = [];
    for (let k = -Math.ceil(pre / seconds); k <= 1; k++) {
      for (const h of hits) {
        const time = pre + k * seconds + h.time;
        if (time > -pre && time < pre + seconds + 0.2) booked.push({ ...h, time });
      }
    }
    booked.sort((a, b) => a.time - b.time); // in time order: each hit chokes what its row booked before
    // Book a second at a time, just ahead of the render: booked all at once, every note sits in
    // the graph from the start and the render slows down sharply as notes are added.
    const STEP = 1, total = pre + seconds;
    let next = 0;
    const bookUntil = (t: number) => { while (next < booked.length && booked[next].time - 0.15 < t) { const h = booked[next++]; e.play(h.row, h.v, h.time); } };
    bookUntil(STEP);
    for (let t = STEP; t < total; t += STEP) {
      const at = t;
      void ctx.suspend(at).then(() => { bookUntil(at + STEP); void ctx.resume(); });
    }
    const all = await ctx.startRendering();
    const from = Math.round(pre * rate), n = Math.round(seconds * rate);
    const out = new AudioBuffer({ numberOfChannels: 2, length: n, sampleRate: rate });
    for (let c = 0; c < 2; c++) out.copyToChannel(all.getChannelData(c).subarray(from, from + n), c);
    return out;
  }

  /** For orimonoSound(): what the phone or browser says about the output. */
  info() {
    const c = this.ctx as AudioContext & { outputLatency?: number };
    return { session: session()?.type ?? 'n/a', baseLatency: c.baseLatency, outputLatency: c.outputLatency, renewals: this.renewals };
  }

  private ready = false;
  // Settled by load(): there from the start, so it can be waited on before loading begins.
  private settle!: { resolve: () => void; reject: (err: unknown) => void };
  private everything = new Promise<void>((resolve, reject) => { this.settle = { resolve, reject }; });

  /**
   * Fetch and decode the kit. `first`: the rows the opening fabric uses (a shared link, or the
   * beat left on the table), loaded before anything else. Resolves once those have one take of
   * every strength (with none given, every row but the cymbals), so Play can start; the rest
   * follows, each row joining in as it arrives (see the order below).
   * `complete` resolves when all of it is in, or rejects if any of it failed.
   * Sounds are kept on the device (Cache Storage) after the first visit, keyed by each file's
   * fingerprint, so later visits load from the device instead of the network.
   */
  async load(
    base = `${import.meta.env.BASE_URL}kit/`,
    onProgress?: (p: { done: number; total: number; playable: boolean }) => void,
    first: RowTag[] = [],
  ) {
    let cache: Cache | null = null;
    try { cache = await caches.open(KIT_CACHE); } catch { /* no Cache Storage (private window, old browser): fetch every time */ }
    // A dropped request on a phone is common; try each file a few times before giving up.
    const fetchTrying = async (url: string, init?: RequestInit) => {
      for (let tries = 0; ; tries++) {
        try {
          const res = await fetch(url, init);
          if (!res.ok) throw new Error(`${url}: ${res.status} ${res.statusText}`);
          return res;
        } catch (err) {
          if (tries >= 3) throw err;
          await new Promise((r) => setTimeout(r, 600 * 2 ** tries));
        }
      }
    };
    // A sound file: from the device if it's there (its fingerprint is in its address, so a
    // kept copy is always the right one), otherwise from the network, then kept.
    const getKept = async (url: string) => {
      const kept = await cache?.match(url).catch(() => undefined);
      if (kept) return kept;
      const res = await fetchTrying(url);
      void cache?.put(url, res.clone()).catch(() => { /* device full: just not kept */ });
      return res;
    };
    // The manifest says which sounds are current: always asked for afresh, with the kept copy
    // used only when the network fails (so a kit that was loaded once loads offline too).
    const manifestUrl = `${base}manifest.json`;
    let manifest: Manifest;
    try {
      const res = await fetchTrying(manifestUrl, { cache: 'no-cache' });
      void cache?.put(manifestUrl, res.clone()).catch(() => {});
      manifest = await res.json();
    } catch (err) {
      const kept = await cache?.match(manifestUrl).catch(() => undefined);
      if (!kept) throw err;
      manifest = await kept.json();
    }
    const flacUrl = (t: TakeDef) => `${base}${t.file}${t.v ? `?v=${t.v}` : ''}`;
    const opusUrl = (t: TakeDef) => `${base}${t.opus}?v=${t.ov}`;

    // Decoded on a context of their own: the live output can be replaced (renew) while the
    // sounds are still loading, if the page goes out of sight, and closing it would break
    // every decode still under way. Buffers are not tied to the context that made them.
    const decoder = new OfflineAudioContext(1, 1, this.ctx.sampleRate);
    const fetchDecode = async (url: string) => decoder.decodeAudioData(await (await getKept(url)).arrayBuffer());
    // Opus (a fifth of the size) where the device can decode it, FLAC where it can't. The first
    // Opus file asked for settles which: null if it downloaded but wouldn't decode. A download
    // that fails is a failure either way, not a reason to switch.
    let probe: { take: TakeDef; buffer: Promise<AudioBuffer | null> } | undefined;
    let opusWorks = true;
    const total = manifest.rows.reduce((n, r) => n + r.layers.reduce((m, l) => m + l.takes.length, 0), 0);
    let done = 0;
    const decode = async (t: TakeDef): Promise<Take> => {
      let buffer: AudioBuffer | null = null;
      if (t.opus && opusWorks) {
        if (!probe) {
          const ab = getKept(opusUrl(t)).then((r) => r.arrayBuffer());
          probe = { take: t, buffer: ab.then((x) => decoder.decodeAudioData(x).catch(() => null)) };
        }
        const first = await probe.buffer;
        if (!first) opusWorks = false;
        else buffer = probe.take === t ? first : await fetchDecode(opusUrl(t)).catch(() => null);
      }
      buffer ??= await fetchDecode(flacUrl(t));
      done++;
      onProgress?.({ done, total, playable: this.ready });
      return { buffer, lead: (t.leadMs ?? 0) / 1000 };
    };
    // A row joins as soon as it has one take of every strength (strengths differ far more
    // than takes of one strength do); its other takes are added as they arrive.
    const joinRow = async (def: RowDef) => {
      const firsts = await Promise.all(def.layers.map((l) => decode(l.takes[0])));
      this.rows.set(def.tag, { def, layers: def.layers.map((l, i) => ({ loudDb: l.loudDb, takes: [firsts[i]] })), lastTake: null });
      this.addBus(def.tag);
      this.applyMix();
    };
    const fillRow = (def: RowDef) => Promise.all(def.layers.flatMap((l, i) => l.takes.slice(1).map(async (t) => {
      const take = await decode(t);
      this.rows.get(def.tag)!.layers[i].takes.push(take);
    })));

    const lighter = manifest.rows.filter((r) => !LATER.includes(r.tag));
    const cymbals = LATER.map((tag) => manifest.rows.find((r) => r.tag === tag)).filter((r): r is RowDef => !!r);
    const wanted1 = first.length ? manifest.rows.filter((r) => first.includes(r.tag)) : lighter;
    const rest = lighter.filter((r) => !wanted1.includes(r));
    const restCymbals = cymbals.filter((r) => !wanted1.includes(r));
    // In order: one take of each strength of the rows wanted first (then Play can start); their
    // other takes (they are what's heard now); the other light rows; the cymbals one row at a
    // time, so the open hat (the one most beats use) arrives first rather than all three sharing
    // the connection to the end; and last every remaining take.
    try { await Promise.all(wanted1.map(joinRow)); } catch (err) { this.settle.reject(err); throw err; }
    this.ready = true;
    onProgress?.({ done, total, playable: true });
    (async () => {
      await Promise.all(wanted1.map(fillRow));
      await Promise.all(rest.map(joinRow));
      for (const r of restCymbals) await joinRow(r);
      await Promise.all([...rest, ...restCymbals].map(fillRow));
      // Forget kept sounds this kit no longer uses (an older version of a file).
      if (cache) {
        const wanted = new Set([manifestUrl, ...manifest.rows.flatMap((r) => r.layers.flatMap((l) => l.takes.flatMap((t) => [flacUrl(t), ...(t.opus ? [opusUrl(t)] : [])])))]
          .map((u) => new URL(u, location.href).href));
        for (const req of await cache.keys().catch(() => [] as readonly Request[])) {
          if (!wanted.has(req.url)) void cache.delete(req).catch(() => {});
        }
      }
    })().then(this.settle.resolve, this.settle.reject);
    this.everything.catch(() => { /* reported through complete */ });
  }

  /** Enough sounds are in to play (the opening fabric's rows; others may still be on their way). */
  get loaded() {
    return this.ready;
  }

  /** Every sound is in. Rejects if any failed to load. */
  get complete() {
    return this.everything;
  }

  /** Whether a row's sounds are in yet. */
  has(tag: RowTag) {
    return this.rows.has(tag);
  }

  /** Browsers only allow sound after a user gesture. */
  resume() {
    if (this.ctx.state !== 'running') void this.ctx.resume();
  }

  /**
   * Play one hit on a row at audio time `when` with velocity v (0–1).
   * A preview (tapping a cell) plays straight away and stays out of the choke bookkeeping,
   * so it never cancels a hit the scheduler has already booked.
   */
  play(tag: RowTag, v: number, when = this.ctx.currentTime, preview = false) {
    const row = this.rows.get(tag);
    if (!row) return;

    // Velocity → target loudness, relative to the loudest strength (0 dB).
    const lowest = Math.min(...row.layers.map((l) => l.loudDb));
    const range = Math.max(24, -lowest);
    const target = -(1 - v) * range;
    let layer = row.layers[0];
    for (const l of row.layers) if (Math.abs(l.loudDb - target) < Math.abs(layer.loudDb - target)) layer = l;
    const trimDb = Math.max(-30, Math.min(4, target - layer.loudDb));

    // A random take, never the same one twice in a row.
    const choices = layer.takes.length > 1 ? layer.takes.filter((t) => t !== row.lastTake) : layer.takes;
    const take = choices[Math.floor(Math.random() * choices.length)];
    row.lastTake = take;

    // Sounds that swell (shakes) start early by their lead-in, so the loud part lands on `when`.
    // If that moment has already passed (a tap, or a late booking), skip into the sound instead.
    const now = this.ctx.currentTime;
    const startAt = preview ? now : Math.max(now, when - take.lead);
    const offset = preview ? take.lead : Math.max(0, now - (when - take.lead));

    const src = this.ctx.createBufferSource();
    src.buffer = take.buffer;
    const gain = this.ctx.createGain();
    const base = dbToGain(row.def.gainDb + trimDb);
    gain.gain.setValueAtTime(base, startAt);
    let out: AudioNode = src;
    // Sounds with only one recorded strength get a little duller when played softly.
    if (row.layers.length === 1 && v < 0.7) {
      const lp = this.ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 2500 + v * 16000;
      src.connect(lp);
      out = lp;
    }
    out.connect(gain).connect(this.buses.get(tag) ?? this.master);

    if (preview) {
      src.start(startAt, offset);
      src.onended = () => { src.disconnect(); gain.disconnect(); };
      return;
    }
    // A new hit on a row stops what that row was still ringing. A closing hat also stops the
    // open hat, as a foot on the pedal would, but only a sound that began before it (notes drawn
    // at the same moment both sound) and only if the closing hat can be heard: a muted row, or one
    // left out by a solo, is as if it weren't there.
    this.choke(tag, startAt, when);
    if (this.audible(tag)) for (const other of row.def.chokes) this.choke(other, startAt, when);
    src.start(startAt, offset);
    const voice = { src, gain, base, at: when };
    this.voices.set(tag, voice);
    this.live.add(voice);
    src.onended = () => {
      this.live.delete(voice);
      if (this.voices.get(tag) === voice) this.voices.delete(tag);
      src.disconnect();
      gain.disconnect();
    };
  }

  /** Stop what row `tag` is ringing, at `when`, if it began before the moment `at`. */
  private choke(tag: RowTag, when: number, at: number) {
    const voice = this.voices.get(tag);
    if (!voice || voice.at >= at - 1e-6) return;
    voice.gain.gain.setValueAtTime(voice.base, when);
    voice.gain.gain.linearRampToValueAtTime(0, when + CHOKE_FADE);
    try {
      voice.src.stop(when + CHOKE_FADE + 0.002);
    } catch {
      /* already stopped */
    }
    this.voices.delete(tag);
  }

  /** Set the faders (all rows at once); takes effect immediately, also on ringing sounds. */
  setMix(mix: Partial<Record<RowTag, RowMix>>) {
    this.mixState = mix;
    this.applyMix();
  }

  /** Whether a row can be heard: not muted, and not left out by another row's solo. */
  private audible(tag: RowTag) {
    const m = this.mixState[tag];
    return !m?.mute && (!Object.values(this.mixState).some((x) => x?.solo) || !!m?.solo);
  }

  private applyMix() {
    const anySolo = Object.values(this.mixState).some((m) => m?.solo);
    const now = this.ctx.currentTime;
    for (const [tag, bus] of this.buses) {
      const m = this.mixState[tag];
      const on = !(m?.mute) && (!anySolo || !!m?.solo);
      bus.gain.setTargetAtTime(on ? dbToGain(m?.db ?? 0) : 0, now, 0.015);
    }
  }

  /** Stop everything right now (Stop button). */
  silence() {
    const now = this.ctx.currentTime;
    for (const v of this.live) {
      v.gain.gain.cancelScheduledValues(now);
      v.gain.gain.setTargetAtTime(0, now, 0.002);
      try {
        v.src.stop(now + 0.02);
      } catch {
        /* already stopped */
      }
    }
    this.live.clear();
    this.voices.clear();
  }
}

const dbToGain = (db: number) => Math.pow(10, db / 20);
