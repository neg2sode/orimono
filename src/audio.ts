// Sample playback (§10.4): velocity picks the closest recorded strength, takes alternate at
// random (never the same twice in a row), sounds ring past their cell, and each row
// chokes its own previous sound. A closed or pedal hat also chokes the open hat.
// Fast hits: the snare rolls (ROLL_*), and on other rows more players join in (PLAYERS).

import { audible, levelOf, type Mix } from './levels';
import { firstVisit, pipedFetch } from './firstvisit';
import type { RowTag } from './constants';

/** A take: its FLAC (`file`, fingerprint `v`) and its Opus copy (`opus`, `ov`). `trimDb` evens it out with the other takes. */
interface TakeDef { file: string; leadMs: number; trimDb?: number; v?: string; opus?: string; ov?: string }
interface LayerDef { loudDb: number; takes: TakeDef[] }
interface RowDef { tag: RowTag; name: string; gainDb: number; floorMs: number; chokes: RowTag[]; layers: LayerDef[] }
interface Manifest { rows: RowDef[] }

interface Take { buffer: AudioBuffer; lead: number; trim: number }
interface Layer { loudDb: number; takes: Take[] }
interface Row { def: RowDef; layers: Layer[]; lastTake: Take | null }
/** A sounding hit. `at`: the moment it was played for (its beat, before any lead-in). `v`: how hard
 *  it was drawn. `run`: how many quick hits in a row led up to it (see `roll`). `player`: whose hit it
 *  is (see PLAYERS). `damp`: from when, and how fast, it is being damped (see DAMP). */
interface Voice {
  src: AudioBufferSourceNode; gain: GainNode; base: number; at: number; v: number; run: number;
  player: number; damp: { from: number; tau: number } | null;
}


/** The browser downloaded a sound but can't decode it, in any format Orimono has. */
export class CantPlayError extends Error {
  constructor(file: string) { super(`${file}: this browser can't decode it`); this.name = 'CantPlayError'; }
}

/** Where the kit is kept on the device between visits. */
const KIT_CACHE = 'orimono-kit';
/** The cymbals, in the order they load after everything else (open hat first: most beats use it). */
const LATER: RowTag[] = ['OH', 'RD', 'CR'];
/** 50 ms of Ogg Opus (325 bytes): whether this device decodes Opus at all. */
const TINY_OPUS = 'T2dnUwACAAAAAAAAAAAuZ5AcAAAAAOOvOAABE09wdXNIZWFkAQE4AYC7AAAAAABPZ2dTAAAAAAAAAAAAAC5nkBwBAAAAhbF2dQEuT3B1c1RhZ3MGAAAAZmZtcGVnAQAAABQAAABlbmNvZGVyPUxhdmMgbGlib3B1c09nZ1MABJgKAAAAAAAALmeQHAIAAABghP7dA0UxOHiCAbdsfkDmAAAKvpqnvv+2hdcKceDda6DjxsXDMsZkHm5jUjpFDIpTj0QYsIxkq+yYlnlsVFMwVU6C5BbKWUnYxwldWXijP/esmIUDV0wlJ/WKw/WMdoevflpzXcfZ1s5DLQlJr2/POrQt+pViWY6ZIm/p7sN4nDPO6MaBALRugiY/ME/JXH0f/twSt8+fO9mtz1IDi3Sc2rtM405PPuoGocdHJe5WHcufNJPvQA==';
/** A download that receives nothing for this long has stalled: drop it and ask again. */
const STALL_MS = 8000;
/** A sound not in after this long is also asked for from the mirror. */
const HEDGE_MS = 3000;
/** Downloads at once. */
const LANES = 6;

const CHOKE_FADE = 0.004; // seconds: short enough to feel instant, long enough not to click

// The snare's roll. Full hits this close together pile up into mud, so a quick run is played as a
// drummer rolls: lighter strokes, less of the drum's body, the wires buzzing on from one to the next.
const ROLL_ROW: RowTag = 'SD';
const ROLL_FROM = 0.1; // seconds between hits (150 BPM): from here down it starts to be a roll
const ROLL_FULL = 0.065; // (230 BPM): from here down it is all roll
const ROLL_SOFTER = 0.12; // how much lighter a full roll's strokes are (share of their velocity)
const ROLL_BODY_DB = -5; // how much of the body (below about 300 Hz) a full roll loses
const ROLL_BUZZ = 1.2; // how long a stroke rings on under the next one, in strokes
const ROLL_LEVEL = 0.06; // seconds between hits: faster than this, each stroke is a little quieter
const ACCENT = 0.08; // drawn this much harder than the hit before: an accent, played in full

// Around 240 BPM single strokes are too far apart to run together, so each stick bounces once: a
// softer stroke halfway to the next. At 300 BPM the strokes do it by themselves, with no bounce.
const BOUNCE_DB = -8; // how much softer than its stroke
const BOUNCE = [0.05, 0.057, 0.068, 0.078]; // seconds between hits: comes in, full from, full to, gone

// The shaker, faster than a hand goes, is damped before each next shake so they can be told apart.
// (Not for skins: tried on toms and hand drums, it made them sound like an engine.)
// Seconds between hits: where it starts, and where it is complete.
const DAMP: Partial<Record<RowTag, [number, number]>> = { SH: [0.075, 0.058] };
// Faster than one person can play, more join in and take turns (neg2sode's idea): each a little early
// or late, with a sound and a place of their own, and each one's hit rings until their own next.
// `joins`: how close hits are (seconds) when the second, third, fourth person joins. `loose`: how
// far off the beat they are, as a share of the gap. `ring`: how long a hit fades under the same
// player's next one, in gaps of the row.
interface Crowd { joins: number[]; loose: number; ring: number }
const from = (...joins: number[]): Crowd => ({ joins, loose: 0.1, ring: 0.5 });
const PLAYERS: Partial<Record<RowTag, Crowd>> = {
  CP: { joins: [0.085, 0.064, 0.045], loose: 0.14, ring: 0.5 }, // 176, 234, 333 BPM
  CR: { joins: [0.3], loose: 0, ring: 1.5 }, // the left and the right crash
  CL: from(0.08, 0.055), // 188, 273 BPM
  PH: from(0.068, 0.045), HT: from(0.068, 0.045), DB: from(0.068, 0.045), CB: from(0.068, 0.045), OH: from(0.068, 0.045), // 220 BPM
  FT: from(0.056, 0.04), BG: from(0.056, 0.04), CG: from(0.056, 0.04), CH: from(0.056, 0.04), RD: from(0.056, 0.04), TB: from(0.056, 0.04), // 268 BPM
};
const PLAYER_RATE = [1, 0.945, 1.05, 0.9]; // each one's pitch
const PLAYER_PAN = [-0.3, 0.3, 0.12, -0.12]; // and place, left to right
/** Rows whose last sound fades gently under a new hit (seconds), however slowly they're played. */
const RING_ON: Partial<Record<RowTag, number>> = { SH: 0.06, CR: 0.25 };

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
  /** Each row's sounding hits: one per player at most. */
  private voices = new Map<RowTag, Voice[]>();
  /** Each row's last hit, sounding or not. */
  private last = new Map<RowTag, Voice>();
  /** Every booked or sounding voice, so Stop can silence hits that haven't started yet. */
  private live = new Set<Voice>();
  /** One volume per row for the table's levels (0), and one per row for each fabric with its own (its id),
   *  so a sound still ringing keeps the level it was played at when the next fabric begins. */
  private buses = new Map<number, Map<RowTag, GainNode>>();
  /** A fabric's own levels, or null if it has none (it follows the table's). For 0: the table's. */
  levels: (fabric: number) => Mix | null = () => null;
  /** How many times the output has been replaced (shown by orimonoSound()). */
  renewals = 0;

  constructor(offline?: { ctx: OfflineAudioContext; from: Engine }) {
    if (offline) {
      this._ctx = offline.ctx;
      this.rows = offline.from.rows;
      this.levels = offline.from.levels;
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

  /** Called whenever the sound output starts, is held back, or is taken by another app. */
  onState: (() => void) | null = null;

  private build() {
    this._ctx = new AudioContext({ latencyHint: 'interactive' });
    this._ctx.addEventListener('statechange', () => this.onState?.());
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
  }

  /** The volume row `tag` of a fabric goes through (made when first needed). */
  private bus(tag: RowTag, fabric: number) {
    const own = this.levels(fabric) ? fabric : 0;
    let rows = this.buses.get(own);
    if (!rows) this.buses.set(own, (rows = new Map()));
    let bus = rows.get(tag);
    if (!bus) {
      bus = this.ctx.createGain();
      bus.gain.value = this.gainOf(tag, own);
      bus.connect(this.master);
      rows.set(tag, bus);
    }
    return bus;
  }

  /** Throw the sound output away and make a fresh one, keeping the loaded sounds. Only while
   *  nothing is playing: the new output's clock starts again from zero. */
  renew() {
    const old = this._ctx;
    this.live.clear();
    this.voices.clear();
    this.last.clear();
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
  async render(hits: { row: RowTag; v: number; time: number; fabric?: number }[], seconds: number): Promise<AudioBuffer> {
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
    const bookUntil = (t: number) => { while (next < booked.length && booked[next].time - 0.15 < t) { const h = booked[next++]; e.play(h.row, h.v, h.time, false, 1, h.fabric); } };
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
    const slow = [...this.loadLog].sort((a, b) => b.ms - a.ms).slice(0, 5);
    return { session: session()?.type ?? 'n/a', baseLatency: c.baseLatency, outputLatency: c.outputLatency, renewals: this.renewals,
      downloads: this.loadLog.length, slowest: slow.map((d) => `${d.file} ${d.ms} ms ${d.kb} KB via ${d.via}`),
      fromMirror: this.loadLog.filter((d) => d.via === 'mirror').length };
  }

  private ready = false;
  /** Each sound downloaded this time: how long it took (shown by orimonoSound()). */
  loadLog: { file: string; ms: number; kb: number; via: string }[] = [];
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
    /** `toPlay`: how far to Play turning on, 0 to 1. `share`: how much of the whole download is in. `kept`: every sound is on the device, so there's nothing to wait for or say. */
    onProgress?: (p: { toPlay: number; share: number; playable: boolean; kept: boolean }) => void,
    first: RowTag[] = [],
    /** The same kit elsewhere (a mirror pinned to this build's files), for downloads that are slow. */
    mirror = __KIT_MIRROR__,
  ) {
    let cache: Cache | null = null;
    try { if (!firstVisit) cache = await caches.open(KIT_CACHE); } catch { /* no Cache Storage (private window, old browser): fetch every time */ }
    // One download, read as it arrives. Nothing in a browser ends a download that has stalled
    // (on a phone connection one can sit receiving nothing until the device gives up, minutes
    // later, and everything waiting on it waits too), so a watchdog does: no bytes for
    // STALL_MS and it's dropped and asked for again.
    const fetchBytes = async (url: string, init?: RequestInit, outer?: AbortSignal) => {
      const ctl = new AbortController();
      outer?.addEventListener('abort', () => ctl.abort());
      let timer = 0;
      const arm = () => { window.clearTimeout(timer); timer = window.setTimeout(() => ctl.abort(), STALL_MS); };
      arm();
      try {
        const res = await pipedFetch(url, { ...init, signal: ctl.signal });
        if (!res.ok) throw new Error(`${url}: ${res.status} ${res.statusText}`);
        const type = res.headers.get('content-type') ?? '';
        const reader = res.body?.getReader();
        if (!reader) return { bytes: await res.arrayBuffer(), type };
        const chunks: Uint8Array[] = [];
        let n = 0;
        for (;;) {
          arm();
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
          n += value.length;
        }
        const bytes = new Uint8Array(n);
        let at = 0;
        for (const c of chunks) { bytes.set(c, at); at += c.length; }
        return { bytes: bytes.buffer, type };
      } catch (err) {
        throw ctl.signal.aborted && !outer?.aborted ? new Error(`${url}: stalled (nothing for ${STALL_MS / 1000} s)`) : err;
      } finally {
        window.clearTimeout(timer);
      }
    };
    // A sound from GitHub, and, if it hasn't arrived within HEDGE_MS or GitHub fails, the same
    // file from the mirror as well: whichever arrives first is used and the other is dropped.
    // Requests to one site share one connection, so a second request to GitHub would stall
    // along with the first; the mirror is a separate route. Once the mirror has won twice in a
    // row, both are asked at once, until GitHub has won twice in a row (so a patchy GitHub that
    // wins now and then doesn't keep bringing back the 3 s wait).
    let mirrorStreak = 0, githubStreak = 0, both = false;
    const fetchEither = (url: string, mirror?: string) => new Promise<{ bytes: ArrayBuffer; type: string; via: string }>((resolve, reject) => {
      const sources = [url];
      const ctls: AbortController[] = [];
      let failed = 0, settled = false;
      const go = (u: string) => {
        const ctl = new AbortController();
        ctls.push(ctl);
        fetchBytes(u, undefined, ctl.signal).then((r) => {
          if (settled) return;
          settled = true;
          window.clearTimeout(timer);
          for (const c of ctls) if (c !== ctl) c.abort();
          if (u === url) { githubStreak++; mirrorStreak = 0; if (githubStreak >= 2) both = false; }
          else { mirrorStreak++; githubStreak = 0; if (mirrorStreak >= 2) both = true; }
          resolve({ ...r, via: u === url ? 'github' : 'mirror' });
        }, (err) => {
          if (settled) return;
          failed++;
          if (mirror && sources.length === 1) return hedge();
          if (failed === sources.length) { settled = true; window.clearTimeout(timer); reject(err); }
        });
      };
      const hedge = () => { if (!mirror || sources.length > 1) return; sources.push(mirror); go(mirror); };
      const timer = mirror ? window.setTimeout(hedge, both ? 0 : HEDGE_MS) : 0;
      go(url);
    });
    // A dropped or stalled request on a phone is common; try each file a few times.
    const fetchTrying = async (url: string, init?: RequestInit, mirror?: string) => {
      for (let tries = 0; ; tries++) {
        try {
          return init ? { ...(await fetchBytes(url, init)), via: 'github' } : await fetchEither(url, mirror);
        } catch (err) {
          if (tries >= 4) throw err;
          await new Promise((r) => setTimeout(r, 400 * 2 ** tries));
        }
      }
    };
    // At most LANES downloads at once, taken in the order asked for: files arrive in priority
    // order instead of all crawling along together and finishing near the end.
    let busy = 0;
    const waiting: (() => void)[] = [];
    const inLane = async <T>(job: () => Promise<T>) => {
      if (busy >= LANES) await new Promise<void>((r) => waiting.push(r));
      busy++;
      try { return await job(); } finally { busy--; waiting.shift()?.(); }
    };
    // A sound file's bytes: from the device if it's there (its fingerprint is in its address, so
    // a kept copy is always the right one), otherwise from the network, then kept.
    const getKept = async (url: string, mirrorUrl?: string): Promise<ArrayBuffer> => {
      const kept = await cache?.match(url).catch(() => undefined);
      if (kept) return kept.arrayBuffer();
      const t0 = performance.now();
      const { bytes, type, via } = await inLane(() => fetchTrying(url, undefined, mirrorUrl));
      this.loadLog.push({ file: url.replace(/^.*\//, ''), ms: Math.round(performance.now() - t0), kb: Math.round(bytes.byteLength / 1024), via });
      // A copy for the cache: decoding takes the bytes over.
      void cache?.put(url, new Response(bytes.slice(0), { headers: { 'content-type': type } })).catch(() => { /* device full: just not kept */ });
      return bytes;
    };
    // The manifest says which sounds to load. A kept one is used straight away, so a device
    // with everything kept never waits on the network (on a bad connection that could be
    // seconds); the newest is fetched behind it and kept, so a changed kit arrives on the next
    // opening, like a new version of the app. With none kept, it's fetched like any file.
    const manifestUrl = `${base}manifest.json`;
    let manifest: Manifest;
    const fresh = (bytes: ArrayBuffer) => {
      void cache?.put(manifestUrl, new Response(bytes.slice(0), { headers: { 'content-type': 'application/json' } })).catch(() => {});
      return JSON.parse(new TextDecoder().decode(bytes)) as Manifest;
    };
    const keptManifest = await cache?.match(manifestUrl).catch(() => undefined);
    const keptJson = keptManifest ? await keptManifest.json().catch(() => null) as Manifest | null : null;
    if (keptJson) {
      manifest = keptJson;
      void fetchTrying(manifestUrl, { cache: 'no-cache' }).then((r) => fresh(r.bytes)).catch(() => { /* offline: the kept one stays */ });
    } else {
      manifest = fresh((await fetchTrying(manifestUrl, { cache: 'no-cache' })).bytes);
    }
    const flacUrl = (t: TakeDef) => `${base}${t.file}${t.v ? `?v=${t.v}` : ''}`;
    const opusUrl = (t: TakeDef) => `${base}${t.opus}?v=${t.ov}`;

    // Decoded on a context of their own: the live output can be replaced (renew) while the
    // sounds are still loading, if the page goes out of sight, and closing it would break
    // every decode still under way. Buffers are not tied to the context that made them.
    const decoder = new OfflineAudioContext(1, 1, this.ctx.sampleRate);
    const fetchDecode = async (url: string, file: string) => decoder.decodeAudioData(await getKept(url, mirror ? mirror + file : undefined));
    // Opus (a fifth of the size) where the device can decode it, FLAC where it can't. Settled
    // by decoding a tiny Opus clip carried in the code, so no download has to come first.
    const opusWorks = manifest.rows.some((r) => r.layers.some((l) => l.takes.some((t) => t.opus)))
      ? decoder.decodeAudioData(Uint8Array.from(atob(TINY_OPUS), (c) => c.charCodeAt(0)).buffer).then(() => true, () => false)
      : Promise.resolve(false);
    // Progress goes by download, not by files: a cymbal rings long, so its file is about four
    // times the others' (they are a quarter of the files and over half the bytes).
    const weigh = (r: RowDef) => (LATER.includes(r.tag) ? 4 : 1);
    const total = manifest.rows.reduce((n, r) => n + weigh(r) * r.layers.reduce((m, l) => m + l.takes.length, 0), 0);
    let done = 0;
    // What Play waits for: one take of every strength of these rows (see the order below).
    const lighter = manifest.rows.filter((r) => !LATER.includes(r.tag));
    const wanted1 = first.length ? manifest.rows.filter((r) => first.includes(r.tag)) : lighter;
    const need = wanted1.reduce((n, r) => n + weigh(r) * r.layers.length, 0);
    // Is every sound already on the device (in the format this device will use)?
    const keptUrls = new Set((await cache?.keys().catch(() => [] as readonly Request[]) ?? []).map((r) => r.url));
    const useOpus = await opusWorks;
    const kept = !!cache && manifest.rows.every((r) => r.layers.every((l) => l.takes.every((t) =>
      keptUrls.has(new URL(t.opus && useOpus ? opusUrl(t) : flacUrl(t), location.href).href))));
    onProgress?.({ toPlay: 0, share: 0, playable: false, kept });
    const decode = async (t: TakeDef, weight: number): Promise<Take> => {
      let buffer: AudioBuffer | null = null;
      // One Opus file that won't decode (damaged on the way, say) falls back to its FLAC.
      if (t.opus && await opusWorks) buffer = await fetchDecode(opusUrl(t), t.opus).catch(() => null);
      buffer ??= await fetchDecode(flacUrl(t), t.file).catch((err) => {
        // Downloaded but undecodable even as FLAC: this browser can't play the sounds at all,
        // and no reload will change that.
        if (err instanceof DOMException && err.name === 'EncodingError') throw new CantPlayError(t.file);
        throw err;
      });
      done += weight;
      onProgress?.({ toPlay: Math.min(1, done / need), share: done / total, playable: this.ready, kept });
      return { buffer, lead: (t.leadMs ?? 0) / 1000, trim: t.trimDb ?? 0 };
    };
    // A row joins as soon as it has one take of every strength (strengths differ far more
    // than takes of one strength do); its other takes are added as they arrive.
    const joinRow = async (def: RowDef) => {
      const firsts = await Promise.all(def.layers.map((l) => decode(l.takes[0], weigh(def))));
      this.rows.set(def.tag, { def, layers: def.layers.map((l, i) => ({ loudDb: l.loudDb, takes: [firsts[i]] })), lastTake: null });
    };
    const fillRow = (def: RowDef) => Promise.all(def.layers.flatMap((l, i) => l.takes.slice(1).map(async (t) => {
      const take = await decode(t, weigh(def));
      this.rows.get(def.tag)!.layers[i].takes.push(take);
    })));

    const cymbals = LATER.map((tag) => manifest.rows.find((r) => r.tag === tag)).filter((r): r is RowDef => !!r);
    const rest = lighter.filter((r) => !wanted1.includes(r));
    const restCymbals = cymbals.filter((r) => !wanted1.includes(r));
    // In order: one take of each strength of the rows wanted first (then Play can start); their
    // other takes (they are what's heard now); the other light rows; the cymbals one row at a
    // time, so the open hat (the one most beats use) arrives first rather than all three sharing
    // the connection to the end; and last every remaining take.
    try { await Promise.all(wanted1.map(joinRow)); } catch (err) { this.settle.reject(err); throw err; }
    this.ready = true;
    onProgress?.({ toPlay: 1, share: done / total, playable: true, kept });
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

  /** How far the audio clock is ahead of the page's (s): add it to a performance.now() moment, in seconds, for the
   *  audio time that is heard at that moment, the way to the speakers or headphones included (as far as
   *  the browser knows it). Null while the sound isn't running. */
  heardOffset(): number | null {
    if (this.ctx.state !== 'running') return null;
    const c = this.ctx as AudioContext & { outputLatency?: number };
    return c.currentTime - performance.now() / 1000 - (c.outputLatency || c.baseLatency || 0);
  }

  /** Browsers only allow sound after a user gesture. */
  resume() {
    if (this.ctx.state !== 'running') void this.ctx.resume();
  }

  /**
   * Play one hit on a row at audio time `when` with velocity v (0–1).
   * A preview (tapping a cell) plays straight away and stays out of the choke bookkeeping,
   * so it never cancels a hit the scheduler has already booked.
   * rate: played faster (higher) or slower (lower); the guide's cloud pitches its word sounds.
   */
  play(tag: RowTag, v: number, when = this.ctx.currentTime, preview = false, rate = 1, fabric = 0) {
    const row = this.rows.get(tag);
    if (!row) return;

    const last = preview ? undefined : this.last.get(tag);
    const since = last ? when - last.at : Infinity;
    const gap = since > 1e-6 ? since : Infinity;
    const { amount: roll, run } = this.roll(tag, v, gap, last);
    const crowd = PLAYERS[tag];
    const players = crowd ? 1 + crowd.joins.filter((j) => gap < j).length : 1;
    const player = players > 1 ? ((last?.player ?? 0) + 1) % players : 0;

    // Velocity → target loudness, relative to the loudest strength (0 dB).
    const lowest = Math.min(...row.layers.map((l) => l.loudDb));
    const range = Math.max(24, -lowest);
    let target = -(1 - v * (1 - ROLL_SOFTER * roll)) * range;
    // Faster than a full roll, more strokes ring at once: each a little quieter, so it doesn't swell.
    if (roll && gap < ROLL_LEVEL) target += 10 * Math.log10(Math.max(gap, 0.005) / ROLL_LEVEL) * roll;
    if (players > 1) target += 5 * Math.log10(Math.min(1, Math.max(gap, 0.005) / crowd!.joins[0]));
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
    const beat = players > 1 ? when + (Math.random() * 2 - 1) * crowd!.loose * gap : when;
    const startAt = preview ? now : Math.max(now, beat - take.lead);
    const offset = preview ? take.lead : Math.max(0, now - (beat - take.lead));

    const src = this.ctx.createBufferSource();
    src.buffer = take.buffer;
    if (rate !== 1) src.playbackRate.value = rate;
    const gain = this.ctx.createGain();
    const base = dbToGain(row.def.gainDb + trimDb + take.trim);
    let level = base; // where the volume stands until the sound is stopped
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
    if (roll) {
      const body = this.ctx.createBiquadFilter();
      body.type = 'lowshelf';
      body.frequency.value = 300;
      body.gain.value = ROLL_BODY_DB * roll;
      out.connect(body);
      out = body;
      // The two hands never sound quite alike.
      src.playbackRate.value = rate * (1 + (run % 2 ? 0.012 : -0.012) * roll);
    }
    out.connect(gain);
    out = gain;
    if (players > 1) {
      src.playbackRate.value = rate * PLAYER_RATE[player];
      const place = this.ctx.createStereoPanner();
      place.pan.value = PLAYER_PAN[player];
      // Placing a mono sound shares it out between left and right, 3 dB down in all: give that back.
      if (take.buffer.numberOfChannels === 1) gain.gain.setValueAtTime((level = base * Math.SQRT2), startAt);
      out = gain.connect(place);
    }
    out.connect(this.bus(tag, fabric));

    if (preview) {
      src.start(startAt, offset);
      src.onended = () => { src.disconnect(); gain.disconnect(); };
      return;
    }
    const bounce = roll && run > 1 ? Math.min(1, (gap - BOUNCE[0]) / (BOUNCE[1] - BOUNCE[0]), (BOUNCE[3] - gap) / (BOUNCE[3] - BOUNCE[2])) : 0;
    if (bounce > 0.01) this.bounce(row, layer, gain, bounce * dbToGain(BOUNCE_DB), src.playbackRate.value, when + gap / 2);

    // A new hit on a row stops what that row was still ringing, on its beat, not when its lead-in
    // starts: a shake swells for up to 0.12 s, and stopping the last one there left a hole before
    // every beat. The old sound fades for as long as the new one swelled. A closing hat also stops the
    // open hat, as a foot on the pedal would, but only a sound that began before it (notes drawn
    // at the same moment both sound) and only if the closing hat can be heard: a muted row, or one
    // left out by a solo, is as if it weren't there.
    const under = players > 1 ? crowd!.ring * gap : RING_ON[tag] ?? 0;
    const fade = Math.max(CHOKE_FADE, take.lead, roll ? ROLL_BUZZ * gap * roll : 0, under);
    this.choke(tag, Math.max(startAt, beat), when, fade, players > 1 ? player : undefined);
    if (audible(this.mixOf(fabric), tag)) for (const other of row.def.chokes) this.choke(other, startAt, when);
    src.start(startAt, offset);
    const [starts, full] = DAMP[tag] ?? [0, 0];
    const damping = gap < starts ? Math.min(1, (starts - gap) / (starts - full)) : 0;
    let damp: Voice['damp'] = null;
    if (damping) {
      damp = { from: Math.max(startAt, beat) + 0.25 * gap, tau: (0.45 * gap) / damping };
      gain.gain.setTargetAtTime(0, damp.from, damp.tau);
    }
    const voice: Voice = { src, gain, base: level, at: when, v, run, player, damp };
    this.voices.set(tag, [...(this.voices.get(tag) ?? []), voice]);
    this.last.set(tag, voice);
    this.live.add(voice);
    src.onended = () => {
      this.live.delete(voice);
      this.drop(tag, voice);
      src.disconnect();
      gain.disconnect();
    };
  }

  /**
   * How much a hit is part of a roll (0–1), from how soon it follows the row's last one. A single
   * quick pair (a flam, a double) keeps most of its weight; from the third hit on it is a roll.
   */
  private roll(tag: RowTag, v: number, gap: number, last?: Voice) {
    if (tag !== ROLL_ROW || !last || gap >= ROLL_FROM) return { amount: 0, run: 0 };
    const run = last.run + 1;
    if (v > last.v + ACCENT) return { amount: 0, run };
    return { amount: Math.min(1, (ROLL_FROM - gap) / (ROLL_FROM - ROLL_FULL)) * (run === 1 ? 0.4 : 1), run };
  }

  /** A stick's bounce: another take of its stroke, softer, through the same volume, so whatever stops the stroke stops it too. */
  private bounce(row: Row, layer: Layer, gain: GainNode, level: number, rate: number, at: number) {
    const now = this.ctx.currentTime;
    if (at < now) return;
    const others = layer.takes.filter((t) => t !== row.lastTake);
    const take = others[Math.floor(Math.random() * others.length)] ?? layer.takes[0];
    const src = this.ctx.createBufferSource();
    src.buffer = take.buffer;
    src.playbackRate.value = rate;
    const body = this.ctx.createBiquadFilter(), soft = this.ctx.createGain();
    body.type = 'lowshelf';
    body.frequency.value = 300;
    body.gain.value = ROLL_BODY_DB * 2;
    soft.gain.value = level;
    src.connect(body).connect(soft).connect(gain);
    src.start(at);
    // Long gone by the time the stroke's own volume has faded out.
    src.stop(at + 0.3);
    src.onended = () => { src.disconnect(); body.disconnect(); soft.disconnect(); };
  }

  private drop(tag: RowTag, voice: Voice) {
    const left = this.voices.get(tag)?.filter((x) => x !== voice);
    if (left?.length) this.voices.set(tag, left); else this.voices.delete(tag);
  }

  /** Stop what row `tag` is ringing (only `player`'s, if given), at `when`, if it began before the moment `at`. */
  private choke(tag: RowTag, when: number, at: number, fade = CHOKE_FADE, player?: number) {
    for (const voice of this.voices.get(tag) ?? []) {
      if (voice.at >= at - 1e-6 || (player !== undefined && voice.player !== player)) continue;
      const g = voice.gain.gain, d = voice.damp;
      // A damped sound fades on from where the damping has brought it.
      g.setValueAtTime(d && when > d.from ? voice.base * Math.exp(-(when - d.from) / d.tau) : voice.base, when);
      g.linearRampToValueAtTime(0, when + fade);
      try {
        voice.src.stop(when + fade + 0.002);
      } catch {
        /* already stopped */
      }
      this.drop(tag, voice);
    }
  }

  private mixOf(fabric: number): Mix { return this.levels(fabric) ?? this.levels(0) ?? {}; }
  private gainOf(tag: RowTag, fabric: number) {
    const mix = this.mixOf(fabric);
    return audible(mix, tag) ? dbToGain(levelOf(mix, tag).db) : 0;
  }

  /** The faders, or which fabrics have their own, have changed: takes effect at once, also on ringing
   *  sounds. (A fabric just tied again glides to the table's levels.) */
  applyLevels() {
    const now = this.ctx.currentTime;
    for (const [fabric, rows] of this.buses) for (const [tag, bus] of rows) bus.gain.setTargetAtTime(this.gainOf(tag, fabric), now, 0.015);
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
    this.last.clear();
  }
}

const dbToGain = (db: number) => Math.pow(10, db / 20);
