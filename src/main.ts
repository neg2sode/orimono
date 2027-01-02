import '@fontsource/space-grotesk/400.css';
import '@fontsource/space-grotesk/500.css';
import '@fontsource/space-grotesk/600.css';
import './style.css';

import { BPM_MAX, BPM_MIN, DEFAULT_BPM, DEFAULT_VELOCITY, MAX_THREADS, MAX_ZOOM, PALETTE, ROWS, SCISSORS, threadSeconds, type RowTag } from './constants';
import { openPicker, restoreAccent, setAccent } from './picker';
import { Engine } from './audio';
import { easeRow, fadeIn, fadeOut } from './ease';
import { audible, levelOf, sameMix, type Mix, type Own, type RowMix } from './levels';
import { History } from './history';
import { LABEL_W, cellL, cellR, computeLayout, dropIndex, fitsWidth, hitTest, inNumberLane, touchStripTarget, type Layout, type Target } from './layout';
import {
  clearRect, copyGroups, copyRect, deleteCell, deleteGroups, duplicateGroups, fresh, getHit, hasBeats, insertAfter, insertFront,
  isBoundary, merge, newFabric, mergeGroups, moveBeats, moveGroups, notesBetween, parse, pasteClip, pasteGroups, recolour, regionAt, runs, setHit, split, splitPlain, zoomOf, zoomPlan, zoomRect,
  type Clip, type GroupClip, type Pattern, type Rect,
} from './model';
import { packFabric, unpackFabric } from './link';
import { hitsOf, midi, wav, type Part } from './export';
import { MAX_FABRICS, FILE_EXT, fileName, projectData, projectFile, readFile, readProject, soundMix, soundOwn, type Project, type Stored } from './project';
import { STYLES, randomFillStyled, sketch } from './random';
import { Renderer, type ViewState } from './render';
import { burst } from './confetti';
import { Scheduler } from './scheduler';
import { Camera, Cloud } from './guide';
import { firstVisit, startFirstVisit } from './firstvisit';
import { store, storageProblem, whenStorageFails } from './storage';
import { TapTempo } from './tap';
import { NOTICE, type LinkOrFile, type NewerState } from './notices';

const STORE_KEY = 'orimono.pattern.v1';
const OLD_STORE_KEY = 'rubber-grid.pattern.v1'; // name before 6 Nov 2026
const HOLD_MS = 400; // long press → pluck
const MOVE_TOLERANCE = 8; // px of movement allowed before a press becomes a swipe

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const canvas = $<HTMLCanvasElement>('grid');
const stage = $<HTMLElement>('stage');
const actions = $<HTMLDivElement>('actions');

// ---------------------------------------------------------------- state

// A project is a row of fabrics. A fabric is one whole pattern: everything on one thread-level
// screen. Fabrics follow each other in order (a "paragraph"); one of them is open at a time.
// Each fabric keeps its own undo history. The tempo belongs to the paragraph.
const PROJECT_KEY = 'orimono.project.v1';
/** bpm and mix: the fabric's own tempo and row levels once its tie to the table's thread is cut; both null
 * while tied (it then plays at the table's). Changed together, by setString.
 * before: what it had of its own before it was tied, kept for as long as it is tied: cutting it brings that back. */
interface Item { id: number; history: History; bpm: number | null; mix: Mix | null; before?: Own }
// The shelf (the drawer): copies of fabrics kept for later (each with its own tempo and levels, if its tie was cut), and room
// for sound resources in a later phase.
let shelf: { fabrics: Stored[]; sounds: unknown[] } = { fabrics: [], sounds: [] };

let saveTimer = 0;
// Two tabs of Orimono share one saved project. When another tab saves (a link opened there, or
// work done there), this tab is out of date: it stops saving, so it can't overwrite the newer
// work, and loads the project again (at once if it is in view, otherwise when it is next looked at).
let stale = false;
window.addEventListener('storage', (e) => {
  if (firstVisit) return; // what another tab keeps is nothing to a pretend first visit
  if (e.key !== PROJECT_KEY || stale) return;
  stale = true;
  window.clearTimeout(saveTimer);
  if (document.hidden) document.addEventListener('visibilitychange', () => location.reload(), { once: true });
  else location.reload();
});
/** The project as it stands: the table (fabrics in order), the drawer, and settings (tempo, row levels). */
function currentProject(): Project {
  return {
    fabrics: items.map((it) => ({ ...it.history.current, bpm: it.bpm ?? projectBpm })),
    own: items.map((it) => it.bpm !== null),
    mixes: items.map((it) => it.mix),
    before: items.map((it) => it.before ?? null),
    cur, bpm: projectBpm, seen, shelf, mix,
  };
}
function saveNow() {
  window.clearTimeout(saveTimer);
  if (stale) return;
  store.setItem(PROJECT_KEY, JSON.stringify(projectData(currentProject())));
}
function save() {
  window.clearTimeout(saveTimer);
  if (stale) return;
  saveTimer = window.setTimeout(saveNow, 300);
}
window.addEventListener('pagehide', () => { if (items.length) saveNow(); }); // nothing is lost by leaving quickly
// Ask the browser to keep what Orimono stores (the table, the drawer, the sounds) rather than
// clear it when the device runs short of space. Chrome and Safari decide quietly; Firefox would
// ask the person with a pop-up, and it doesn't clear on its own anyway, so it isn't asked.
if (!/Firefox\//.test(navigator.userAgent)) void navigator.storage?.persist?.().catch(() => {});
let nextItemId = 1;
let lastEditAt = performance.now(); // the last change to any fabric's notes or threads (for the fabric hint)
/** A new fabric: tied, or (given a tempo) with that tempo and those levels of its own. */
const makeItem = (p: Pattern, bpm: number | null = null, its?: Mix | null): Item => ({ id: nextItemId++, bpm, mix: bpm === null ? null : its ?? mix, history: new History(p, () => { save(); updatePanel(); lastEditAt = performance.now(); }) });
const bpmOf = (it: Item | undefined) => it?.bpm ?? projectBpm;
/** The levels a fabric sounds at: its own, or the table's. */
const mixOf = (it: Item | undefined) => it?.mix ?? mix;
const ownOf = (it: Item): Own | null => (it.bpm === null ? null : { bpm: it.bpm, mix: mixOf(it) });
// Row faders. The table's levels are saved with the project, and are not in undo.
const MIX_KEY = 'orimono.mix.v2'; // where levels lived before projects (Nov 2026)
let mix: Mix = {};
try { mix = soundMix(JSON.parse(store.getItem(MIX_KEY) ?? '{}')) ?? {}; } catch { /* ignore */ }

let items: Item[] = [];
let cur = 0; // the open fabric
/** A tempo as it is shown; it is kept exact (see exactTempo). */
const toShow = (bpm: number) => Math.round(bpm * 10) / 10;
let projectBpm = fresh().bpm;
let seen = false; // has the table of fabrics been visited yet?
// The welcome: shown once, with Play in the middle of it. Pressing Play starts the music and the
// button flies to its place in the toolbar, so a first beat is drawn while it is already playing.
const WELCOME_KEY = 'orimono.welcomed';
let welcoming = !store.getItem(WELCOME_KEY);
try {
  const raw = JSON.parse(store.getItem(PROJECT_KEY) ?? 'null');
  const got = raw && Array.isArray(raw.fabrics) ? readProject(raw, false) : null;
  if (got && got !== 'newer') {
    mix = got.mix ?? mix;
    // (Cut before fabrics had levels of their own: they start from the table's, so they sound as they did.)
    items = got.fabrics.map((p, i) => makeItem(p, got.own[i] ? p.bpm : null, got.mixes[i]));
    items.forEach((it, i) => { it.before = got.before[i] ?? undefined; });
    shelf = got.shelf;
    for (const f of shelf.fabrics) if (f.bpm !== null) f.mix ??= mix;
    cur = got.cur;
    projectBpm = got.bpm;
    seen = got.seen;
  } else if (!raw || !Array.isArray(raw.fabrics)) {
    // A save from before fabrics: one pattern, which becomes the first fabric.
    const old = JSON.parse(store.getItem(STORE_KEY) ?? store.getItem(OLD_STORE_KEY) ?? 'null');
    const p = old && parse(old);
    if (p) { items = [makeItem(p)]; projectBpm = p.bpm; }
  }
} catch {
  /* ignore a broken save */
}
if (!items.length) items = [makeItem(fresh())];

// A link (the part of the address after "#") holds one fabric. It arrives as a new fabric at
// the end of the table and is the one shown; nothing already here is changed. If all there is
// here is the untouched opening fabric, the linked one takes its place, tempo, levels and all. Otherwise,
// if its tempo or levels are not the table's, its bow is cut, so it sounds as it did where it was made;
// tying the bow makes it part of this table. (neg2sode, 2 Jan 2027)
// If the very same beat (notes, groups, colours, tempo and levels) is already on the table, as when a
// link you shared is opened again, nothing is added: that fabric is opened instead. A link is
// frozen when it is made, so a fabric changed since then is a different beat, and the link's
// version arrives as a new fabric. The drawer doesn't count: a match there still lands a copy
// on the table, as opening a link means playing it now. (neg2sode, 3 Dec 2026)
let arrivalNote = '';
let linkFromNewer = false;
if (location.hash.length > 1) {
  let keepLink = false; // left in the address when the beat couldn't come in yet, so a refresh brings it
  const got = unpackFabric(location.hash.slice(1));
  const blank = (p: Pattern) => p.threads.length === 16 && Object.keys(p.groups).length === 4 && p.threads.every((t) => !Object.keys(t.lanes).length);
  const twin = got && got !== 'newer' ? items.findIndex((it) => packFabric(it.history.current, bpmOf(it), got.mix ? mixOf(it) : {}) === packFabric(got.pattern, got.bpm, got.mix ?? {})) : -1;
  if (got === 'newer') { linkFromNewer = true; keepLink = true; }
  else if (!got) arrivalNote = NOTICE.linkDamaged;
  else if (twin >= 0) {
    cur = twin;
    arrivalNote = `This beat is already on your table (fabric ${twin + 1}), so it wasn't added again. Here it is.`;
  } else if (items.length === 1 && blank(items[0].history.current) && !shelf.fabrics.length) {
    items = [makeItem(got.pattern)];
    projectBpm = got.bpm;
    mix = got.mix ?? mix;
    cur = 0;
  } else if (items.length < MAX_FABRICS) {
    const sameTempo = got.bpm === toShow(projectBpm), tied = sameTempo && (!got.mix || sameMix(got.mix, mix));
    items.push(makeItem(got.pattern, tied ? null : sameTempo ? projectBpm : got.bpm, got.mix));
    cur = items.length - 1;
  } else {
    arrivalNote = NOTICE.linkTableFull;
    keepLink = true;
  }
  if (!keepLink) window.history.replaceState(null, '', location.pathname + location.search); // a refresh must not add it again
  save();
}
// A link pasted into the address while Orimono is open only changes the "#" part: load it.
window.addEventListener('hashchange', () => { if (location.hash.length > 1) { saveNow(); location.reload(); } });
let history = items[cur].history;
const pattern = () => history.current;

const engine = new Engine();

engine.levels = (fabric) => (fabric === 0 ? mix : items.find((it) => it.id === fabric)?.mix ?? null);
engine.applyLevels();
/** Move a fader: the open fabric's own if its bow is cut, otherwise the table's (so of every tied fabric). */
function setRowMix(tag: RowTag, change: Partial<RowMix>) {
  const it = items[cur];
  setLevels(it, { [tag]: { ...levelOf(mixOf(it), tag), ...change } });
}
/** Set some rows' levels, where fabric `it` gets its levels from. */
function setLevels(it: Item, some: Mix) {
  if (it.mix) it.mix = { ...it.mix, ...some }; else mix = { ...mix, ...some };
  engine.applyLevels();
  save();
}
/** Cut a fabric's bow (giving it a tempo and levels of its own) or tie it (null: the table's). */
function setString(it: Item, own: Own | null) {
  it.bpm = own?.bpm ?? null;
  it.mix = own?.mix ?? null;
  engine.applyLevels();
  save();
  updatePanel();
}
// What is playing: the open fabric, or (touring) each fabric on the table in turn. Playing tours
// once it has been out on the table, and goes on touring inside a fabric, until Stop.
let playId = items[cur].id;
let touring = false;
const scheduler = new Scheduler(engine, () => items.find((it) => it.id === playId)?.history.current ?? pattern(), () => playId);
const renderer = new Renderer(canvas);

const view: ViewState = {
  tool: 'draw', hover: { kind: 'none' }, rect: null, groupSel: null, playheadId: null, hold: null, stripSel: null, rowSel: null, glow: 0, glowRect: null,
};
let lastPointer = 'mouse'; // 'touch' places the number menu a little higher
let touchColW: number | null = null; // touch number menu open: columns hold still
/** What Copy took: the whole fabric (nothing selected), or a block of cells and where it came from; if groups
 * were picked, the groups themselves too, and if rows were, their levels. */
let copied: { kind: 'whole'; whole: Pattern; own: Own | null }
  | { kind: 'cells'; cells: Clip; from: Rect; groups?: GroupClip; levels?: RowMix[] } | null = null;
let layout: Layout = computeLayout(pattern(), stage.clientWidth, stage.clientHeight);
let shiftHeld = false;
// After a "+" / "–" click, column widths hold still until the pointer moves, so the same number
// stays under the pointer and can be clicked again and again.
let stripAnchor: { x: number; y: number; colW: number } | null = null;
// After an end "+" makes a new group, pressing again in the same place adds a cell to that
// group; a new group needs the pointer (or the tap) to go somewhere else first.
let endAnchor: { x: number; y: number; end: 'front'; p: Pattern } | null = null;
// (Only while the pattern is still as that press left it: not after an undo or another edit.)
const atEndAnchor = (x: number, y: number) => !!endAnchor && endAnchor.p === history.current && Math.hypot(x - endAnchor.x, y - endAnchor.y) < 14;
const selecting = () => !fibre && (view.tool === 'select' || shiftHeld);

// Fibre level: the view is inside one zoomed region (a rectangle of cells split into fibres).
// Notes are drawn on threads at thread level and on fibres in here, never across.
let fibre: { region: Rect; ids: number[] } | null = null;
let zoomU = 0, zoomGoal = 0; // how far in the view is, and where it is heading (0 threads, 1 fibres)
let lastFactor = 2; // fibres per thread for a newly opened region
const DIVE_MS = 560;
const diving = () => zoomU !== zoomGoal;
const ease = (u: number) => (u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2);

// ---------------------------------------------------------------- loading

// The rows the opening fabric uses (most often a shared link) load first, and Play can start as
// soon as they're in; with an empty fabric, every row but the cymbals (a quarter of the
// download) loads first. The rest follow, each row joining in as it arrives, and the note at
// the bottom says so until they do.
const loadFailed = (err: unknown) => {
  console.error(err);
  window.clearTimeout(noteLater);
  loadingNote.remove();
  showLoadFailure(err);
};
// With every sound already on the device nothing is said: they're in within a second. The
// note shows only when sounds come over the network (or the sound list itself is slow to come).
const loadingNote = $('loading');
type LoadStage = 'quiet' | 'first' | 'ready' | 'rest';
/** The loading note at one of its stages, its bar filled to `share`. */
function fillLoading(note: HTMLElement, stage: LoadStage, share: number) {
  const pct = Math.floor(share * 100 + 1e-6), bar = note.querySelector<HTMLElement>('.load-bar')!, w = NOTICE.loading[stage];
  const title = note.querySelector('.load-title')!;
  if (title.textContent !== w.title) title.textContent = w.title; // (read out when it changes)
  note.querySelector('.load-pct')!.textContent = `${pct}%`;
  note.querySelector('.load-words')!.textContent = w.words;
  note.classList.toggle('ready', stage === 'ready');
  note.classList.toggle('small', stage === 'quiet' || stage === 'rest');
  bar.setAttribute('aria-label', w.title);
  bar.setAttribute('aria-valuenow', String(pct));
  bar.querySelector<HTMLElement>('i')!.style.width = `${share * 100}%`;
}
// What people wait for is Play, so that is what the bar fills up to, and what feels like the
// finish: a full bar, a tick, "Ready to play", and Play swells. What is still to come after that
// is a small quiet line, which goes without a word when it is done. All that is for someone left
// waiting: until Play would have been there to press anyway (the welcome's opening brings it in;
// otherwise just under a second), loading is only a small quiet line too, and if the sounds are in
// by then, Play simply being there is enough. (neg2sode, 29 Dec 2026)
const READY_MS = 2200;
const PLAY_IN_MS = 6000; // when Play has popped in, in the welcome's opening (style.css, body.intro)
let loadStage: LoadStage = 'quiet', loadShare = 0, loadToPlay = 0, readyUntil = 0;
function waitingOnPlay() {
  if (loadStage !== 'quiet') return;
  loadStage = 'first';
  fillLoading(loadingNote, 'first', loadToPlay);
}
let waitingTimer = window.setTimeout(waitingOnPlay, 800);
function readyToPlay() {
  loadStage = 'ready';
  readyUntil = performance.now() + READY_MS;
  fillLoading(loadingNote, 'ready', 1);
  window.setTimeout(() => {
    if (!welcoming) { if (!scheduler.playing) replay($('play'), 'swell'); }
    else replay($('welcome-play'), 'nudge');
  }, 300); // as the bar gets there
  window.setTimeout(() => {
    if (loadStage !== 'ready') return; // all in already
    loadStage = 'rest';
    fillLoading(loadingNote, 'rest', loadShare);
  }, READY_MS);
}
const noteLater = window.setTimeout(() => { loadingNote.hidden = false; }, 800);
engine
  .load(undefined, ({ toPlay, share, playable, kept }) => {
    window.clearTimeout(noteLater);
    loadingNote.hidden = kept;
    if (kept) return;
    loadShare = share;
    loadToPlay = toPlay;
    if (playable && loadStage === 'first') return readyToPlay();
    if (playable && loadStage === 'quiet') loadStage = 'rest';
    if (loadStage !== 'ready') fillLoading(loadingNote, loadStage, loadStage === 'first' ? toPlay : share);
  }, ROWS.filter((r) => pattern().threads.some((t) => t.lanes[r]?.slots.some(Boolean))))
  .then(() => {
    $<HTMLButtonElement>('play').disabled = false;
    $<HTMLButtonElement>('welcome-play').disabled = false;
    engine.complete.then(() => {
      window.clearTimeout(noteLater);
      if (loadingNote.hidden) return loadingNote.remove();
      // "Ready to play" has its moment first, however fast the rest came.
      const wait = loadStage === 'ready' ? Math.max(0, readyUntil - performance.now()) : 300;
      loadStage = 'rest';
      window.setTimeout(() => loadingNote.classList.add('leaving'), wait);
      window.setTimeout(() => loadingNote.remove(), wait + 250);
    }, loadFailed);
  })
  .catch(loadFailed);

/** The sounds didn't arrive: say so plainly, say why, and offer the reload that fixes it. */
function showLoadFailure(err: unknown) {
  const offline = !navigator.onLine;
  // The browser can't decode the sounds at all: reloading can never help, so it isn't offered.
  const cantPlay = err instanceof Error && err.name === 'CantPlayError';
  fillLoadFailure(cantPlay ? NOTICE.loadFailed.cantPlay : NOTICE.loadFailed.download(offline),
    `Details: ${err instanceof Error ? (cantPlay ? err.message : `${err.name}: ${err.message}`) : String(err)}`
    + (import.meta.env.DEV && !cantPlay ? ' (in development: run "npm run kit" if the kit folder is missing)' : ''));
  $('load-failed').hidden = false;
  document.body.classList.add('load-failed'); // no welcome confetti over an apology
  if (cantPlay) return;
  const reload = () => { if (items.length && !stale) saveNow(); location.reload(); };
  $('load-failed-reload').addEventListener('click', reload);
  $('load-failed-reload').focus();
  // Back online: try again straight away.
  if (offline) window.addEventListener('online', reload, { once: true });
}
/** The apology card's words, and whether it offers Reload. */
function fillLoadFailure(w: { title: string; why: string; safe: string; reload: boolean }, detail: string) {
  $('load-failed-title').textContent = w.title;
  $('load-failed-why').textContent = w.why;
  $('load-failed-safe').innerHTML = w.safe;
  $('load-failed-reload').hidden = !w.reload;
  $('load-failed-detail').textContent = detail;
}

// ---------------------------------------------------------------- panel

// Inside a region the tempo knob becomes a listening speed: it reads the rate of the fibres
// (72 BPM in a ×3 region reads 216) and turning it changes only how fast Play runs in there.
// The pattern's own tempo is untouched. While the whole pattern is looping, the knob is the
// pattern's tempo as usual.
let localBpm: number | null = null; // the listening tempo inside the region, in thread terms
const listening = () => !!fibre && zoomGoal === 1 && !scheduler.looping;
function tempoScale() {
  if (!listening() || !fibre) return 1;
  const r = fibre.region;
  let z = 1;
  for (let ti = r.t0; ti <= r.t1; ti++) for (let ri = r.r0; ri <= r.r1; ri++) z = Math.max(z, zoomOf(pattern(), ti, ROWS[ri]));
  return z;
}
/** The open fabric plays at its own tempo if its tie is cut; out on the table the knob is always the table's. */
const ownTempo = () => !tableOpen && items[cur].bpm !== null;
const baseBpm = () => (tableOpen ? projectBpm : bpmOf(items[cur]));
/** During a long steady run of taps the decimal always shows (120.0 too), so the toolbar doesn't shift from tap to tap. */
let fineTaps = false;
/** The tempo is kept exactly as tapped or multiplied (31.2468…), so it neither drifts from the music nor loses
 *  anything when multiplied later, also after a reload; only what is shown is rounded. */
const exactTempo = () => (listening() ? localBpm ?? baseBpm() : baseBpm()) * tempoScale();
const tempoReading = () => toShow(exactTempo());
/** `ease`: a jump (typed, tapped) rather than a drag; out on the table the cloths then ease to their new lengths. */
function setTempo(reading: number, ease = false) {
  if (listening()) { localBpm = reading / tempoScale(); updatePanel(); }
  else {
    if (tableOpen) heldScale = pxPerSecond(); // the tied fabrics change length, not the scale
    if (ownTempo()) items[cur].bpm = reading; // a cut fabric: its own tempo
    else projectBpm = reading; // the table's tempo: every tied fabric plays at it
    save();
    updatePanel();
    if (tableOpen && !tableBusy) { if (ease) growDue = ADD; renderTable(); }
  }
}
scheduler.bpm = () => (fibre && zoomGoal === 1 && !scheduler.looping ? localBpm : null) ?? bpmOf(items.find((it) => it.id === playId));

// With Select, the tempo number can be picked like anything else, and the ratio beside the zoom
// button is then the tempo's: ×4 makes it four times as fast, so what was tapped as one thread
// lasts four, a group of 4. (neg2sode, 29 Dec 2026)
let tempoPicked = false;
/** The tempo at ×1 (unrounded, so a tapped one multiplies exactly), the ratio, and the tempo the two gave.
 *  Kept after the number is let go, so picking it again finds the same ratio and the way back down. */
let ratio = { base: 0, n: 1, gives: NaN };
/** If the tempo was changed some other way since, start from it: at the ratio showing, or at ×1 if none is. */
function syncRatio() {
  const now = exactTempo();
  if (now === ratio.gives) return;
  const n = tempoPicked ? ratio.n : 1;
  ratio = { base: now / n, n, gives: now };
}
/** The highest ratio that keeps the tempo within the knob's range. */
const maxRatio = () => Math.max(ratio.n, Math.floor(BPM_MAX / ratio.base + 0.001));
/** Set the tempo to n times `base`; `whole`: to whole BPM (few taps, too uneven for more). */
function setRatio(n: number, base = ratio.base, whole = false) {
  const v = Math.max(BPM_MIN, Math.min(BPM_MAX, whole ? Math.round(base * n) : Number((base * n).toFixed(6)))); // 6: no 93.60000000000001
  ratio = { base, n, gives: v };
  setTempo(v, true);
}
function stepRatio(n: number) {
  syncRatio();
  if (n >= 1 && n <= maxRatio()) setRatio(n);
}
function pickTempo() {
  clearSelection();
  syncRatio();
  tempoPicked = true;
  showRatio();
}
/** The area whose fibres the ratio sets: the region we are inside, or whatever is selected among the threads. */
const ratioArea = () => (fibre ? (zoomGoal === 1 ? fibre.region : null) : tableOpen ? null : selRect());
/** What comes, goes and moves along in the toolbar. */
const TOOLS = ':scope > :not(.panel-end), #fibre-count, #zoom, #length, .which';
/** The ratio beside the zoom button: – ×n +, for the region we are in, the selection, or the picked tempo. */
function showRatio() {
  const area = ratioArea(), forTempo = tempoPicked && !fibre && !tableOpen;
  const box = $('fibre-count');
  const show = !!area || forTempo;
  document.querySelector('.bpm')!.classList.toggle('picked', forTempo);
  // Where both don't fit, the readout makes room for it, or gives up a part (style.css).
  if (box.hidden === show) easeRow($('panel'), TOOLS, () => { box.hidden = !show; document.body.classList.toggle('ratio-out', show); });
  if (box.hidden) { $('zoom-pop').hidden = true; return; }
  if (forTempo) syncRatio();
  const n = forTempo ? ratio.n : regionFactor(area!), max = forTempo ? maxRatio() : MAX_ZOOM;
  $('fib-n').textContent = n ? times(n) : '×…';
  $<HTMLButtonElement>('fib-less').disabled = (n ?? 2) <= 1;
  $<HTMLButtonElement>('fib-more').disabled = (n ?? 2) >= max;
  box.setAttribute('aria-label', forTempo ? 'Times the tempo' : 'Fibres per thread');
  $('fib-less').title = forTempo ? 'Slower: one tap lasts a thread less' : 'Fewer fibres per thread';
  $('fib-more').title = forTempo ? 'Faster: one tap lasts a thread more' : 'More fibres per thread';
  $('fib-n').title = forTempo ? 'Threads per tap: click for every choice' : 'Fibres per thread: click for every choice';
}

/** What the readout was last about: threads, fibres or fabrics. */
let readoutOf = '';
function updatePanel() {
  showRatio();
  const about = fibre && zoomGoal === 1 ? 'fibres' : tableOpen ? 'fabrics' : 'threads';
  if (readoutOf && readoutOf !== about) for (const el of [$('len'), $('secs'), document.querySelector<HTMLElement>('.bpm small')!]) fadeIn(el);
  readoutOf = about;
  const p = pattern();
  const shown = tempoReading(), real = exactTempo() / tempoScale();
  $('bpm').textContent = shown.toFixed(shown % 1 || fineTaps ? 1 : 0);
  document.querySelector('.tempo')!.classList.toggle('local', listening());
  document.querySelector('.tempo')!.classList.toggle('own', !listening() && ownTempo());
  $('knob').title = listening()
    ? 'Listening speed in here, counted in fibres: drag, or tap steadily, one tap per fibre. It does not change the tempo outside.'
    : 'Tempo: drag up or right for faster, down or left for slower. Tap steadily to set it by feel, one tap per thread. Double-tap the number to type; with Select, tap the number to multiply it.';
  if (fibre && zoomGoal === 1) {
    // Inside a region the readout is about the region: its fibres, and how long Play takes.
    const r = fibre.region, nT = r.t1 - r.t0 + 1, z = regionFactor(r);
    $('len').textContent = z ? `${nT * z} fibres` : `${nT} thread${nT === 1 ? '' : 's'}`;
    $('secs').textContent = `${(nT * threadSeconds(real)).toFixed(2)} s`;
  } else if (tableOpen) {
    // Out on the table the readout is about the whole paragraph.
    const total = items.reduce((n, it) => n + it.history.current.threads.length * threadSeconds(bpmOf(it)), 0);
    $('len').textContent = `${items.length} fabric${items.length === 1 ? '' : 's'}`;
    $('secs').textContent = `${total.toFixed(2)} s`;
  } else {
    const which = document.createElement('span'); // which fabric this is
    which.className = 'which';
    which.textContent = items.length > 1 ? `${cur + 1}/${items.length} · ` : '';
    $('len').replaceChildren(which, `${p.threads.length} thread${p.threads.length === 1 ? '' : 's'}`);
    $('secs').textContent = `${(p.threads.length * threadSeconds(baseBpm())).toFixed(2)} s`;
  }
  $<HTMLButtonElement>('undo').disabled = tableOpen || !history.canUndo;
  $<HTMLButtonElement>('redo').disabled = tableOpen || !history.canRedo;
  // Knob: 10–300 BPM over a 270° sweep, on a log scale.
  const t = Math.log(real / BPM_MIN) / Math.log(BPM_MAX / BPM_MIN);
  const ang = -135 + 270 * t;
  $('knob-tick').setAttribute('transform', `rotate(${ang} 24 24)`);
  $('knob-arc').setAttribute('d', arc(24, 24, 19, -135, ang));
}

function arc(cx: number, cy: number, r: number, a0: number, a1: number) {
  const pt = (a: number) => [cx + r * Math.sin((a * Math.PI) / 180), cy - r * Math.cos((a * Math.PI) / 180)];
  const [x0, y0] = pt(a0), [x1, y1] = pt(a1);
  return `M ${x0} ${y0} A ${r} ${r} 0 ${a1 - a0 > 180 ? 1 : 0} 1 ${x1} ${y1}`;
}

function showPlaying() {
  updatePanel(); // whether the knob is the tempo or the listening speed depends on what is playing
  const b = $<HTMLButtonElement>('play');
  b.textContent = scheduler.playing ? 'Stop' : 'Play';
  b.classList.toggle('playing', scheduler.playing);
}
let playEnded = 0; // when a play-once stretch finished; the playhead leaves a moment later
scheduler.onEnd = () => { playEnded = performance.now(); showPlaying(); };

/** When a held Play was let go, while that starts the playing. */
let releasedAt: number | null = null;
/** The audio time where the first thread belongs when Play was held and let go on the beat (often just gone by: see
 *  Scheduler.start), or undefined to start straight away as usual. Among the threads and on the table. */
function startMoment() {
  const offset = engine.heardOffset();
  return releasedAt === null || offset === null ? undefined : releasedAt / 1000 + offset;
}

function togglePlay() {
  if (!engine.loaded) return;
  const fromWelcome = welcoming;
  // Still held by the phone, gone, or stuck after a press didn't free it: start on a fresh
  // sound output (Play is a press, so the new one may sound at once).
  const state = engine.ctx.state as string;
  if (!scheduler.playing && (['interrupted', 'closed'].includes(state) || (state === 'suspended' && soundStuck))) engine.renew();
  if (!scheduler.playing) clearSoundNote();
  stopSwells();
  touring = !scheduler.playing && tableOpen;
  if (scheduler.playing) {
    scheduler.stop();
    view.playheadId = null;
  } else if (fibre && zoomGoal === 1) {
    const r = fibre.region; // inside a region: just the region, once
    scheduler.start({ from: r.t0, to: r.t1, rows: ROWS.slice(r.r0, r.r1 + 1) });
  } else {
    // Among the threads the open fabric loops. Out on the table the fabrics play in turn, round
    // and round, from wherever the shuttle rests.
    const from = tableOpen ? startPlace() : { it: items[cur], index: 0 };
    playId = from.it.id;
    scheduler.start(undefined, from.index, startMoment());
    lastRound = scheduler.startTime;
    cameFrom = null;
    stopFade = null;
    shuttleAt = tableOpen ? { id: playId, index: from.index, time: scheduler.startTime } : null;
    if (tableOpen) pulseThread();
  }
  playEnded = 0;
  showPlaying();
  if (scheduler.playing) replay($('play'), 'swell');
  markPlaying();
  watchSound();
  if (fromWelcome) closeWelcome(true);
  if (fromWelcome && scheduler.playing) armGuide();
}

/** Put the welcome away. After Play, its button flies to the toolbar's Play button (now "Stop"). */
function closeWelcome(fly: boolean) {
  if (!welcoming) return;
  welcoming = false;
  store.setItem(WELCOME_KEY, '1');
  const el = $('welcome'), big = $('welcome-play'), real = $('play');
  const done = () => { el.hidden = true; document.body.classList.remove('welcoming'); };
  renderer.land(); // strings left in the box (or on their way) are back at their places
  document.body.classList.remove('intro'); // its animations would hold the card in view
  if (still()) return done();
  if (!fly) { el.classList.add('leaving'); window.setTimeout(done, 400); return; } // skipped: it fades away
  const a = big.getBoundingClientRect(), b = real.getBoundingClientRect();
  const flying = real.cloneNode(true) as HTMLElement;
  flying.removeAttribute('id');
  flying.style.cssText = `position:fixed;left:${b.left}px;top:${b.top}px;width:${b.width}px;height:${b.height}px;margin:0;z-index:70;pointer-events:none`;
  document.body.append(flying);
  big.style.visibility = 'hidden';
  el.classList.add('leaving');
  const from = `translate(${a.left + a.width / 2 - b.left - b.width / 2}px, ${a.top + a.height / 2 - b.top - b.height / 2}px) scale(${a.height / b.height})`;
  void flying.animate([{ transform: from }, { transform: 'none' }], { duration: 650, easing: 'cubic-bezier(.65,0,.35,1)' }).finished.then(() => { flying.remove(); done(); });
}
/** The gift box's open top, in the canvas's own px: where the strings come out. */
function giftMouth() {
  const m = document.querySelector('.gift-inside')?.getBoundingClientRect(), c = canvas.getBoundingClientRect();
  return m && m.width ? { x: m.left + m.width / 2 - c.left, y: m.top + m.height / 2 - c.top } : null;
}
/** Confetti out of the gift box, over everything, in the fabric's colours and the accent. */
function giftConfetti() {
  const m = document.querySelector('.gift-inside')?.getBoundingClientRect();
  if (!m || !m.width) return;
  const accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
  burst(m.left + m.width / 2, m.top + m.height / 2, [...renderer.colours(), ...(accent ? [accent] : [])]);
}
renderer.onBurst = giftConfetti;
if (welcoming) {
  // First launch: the gift box drops in and pops open, the strings fly out of it to their
  // places, the rest of the machine comes out around them, and the card fills in around the box.
  if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
    document.body.classList.add('intro');
    window.clearTimeout(waitingTimer);
    waitingTimer = window.setTimeout(waitingOnPlay, PLAY_IN_MS);
    renderer.bloom(giftMouth);
    window.setTimeout(() => document.body.classList.remove('intro'), 7600);
  }
  // The box can be closed and opened again, just to play. The strings stay out (letting them
  // go is one way), but every opening bursts with confetti again. (Not during the first-launch show.)
  const gift = $('gift');
  gift.addEventListener('click', () => {
    if (document.body.classList.contains('intro')) return;
    const shut = gift.classList.toggle('shut');
    gift.classList.remove('popping');
    void gift.getBoundingClientRect(); // restart the pop
    if (!shut) {
      gift.classList.add('popping');
      window.setTimeout(giftConfetti, 250); // as the lid flies up
    }
  });
  document.body.classList.add('welcoming');
  $('welcome').hidden = false;
  $('welcome-play').onclick = togglePlay;
  // Play is what the welcome is for (on a first visit, or opening a friend's link): a press
  // outside the card, or Esc, nudges Play. Only someone who really means it gets past without
  // playing: three of those in a row, each within half a second of the last, put it away. (Until 1 Dec 2026
  // a small Skip, or a single Esc, put it away.) A press must start and end outside the card to
  // count as outside; a press on the card breaks the run.
  const welcome = $('welcome');
  let downOutside = false;
  welcome.addEventListener('pointerdown', (e) => { downOutside = e.target === e.currentTarget; if (!downOutside) insist = 0; });
  welcome.addEventListener('click', (e) => {
    if (e.target === e.currentTarget && downOutside) nudgePlay();
    downOutside = false;
  });
}
/** Play gives a little bounce. The third time in a row (each within half a second of the
 * last), the welcome fades away without playing. */
let insist = 0, insistAt = 0;
function nudgePlay() {
  const now = performance.now();
  insist = now - insistAt < 500 ? insist + 1 : 1;
  insistAt = now;
  if (insist >= 3) { insist = 0; return closeWelcome(false); }
  const play = $('welcome-play');
  play.classList.remove('nudge');
  void play.offsetWidth; // restart the nudge
  play.classList.add('nudge');
}

// While Play is on, the sound output can be held back: by the browser until a press lets it
// through, by another app (a call, an alarm, Siri), or for a moment while the sound moves to
// other headphones (AirPods taken over from another device). It's watched as it changes, and a
// notice shows only when it has been held for SOUND_GRACE without a break, so a moment's switch
// says nothing; it goes as soon as the sound is back. Each notice says what brings the sound
// back. (neg2sode, 14 Dec 2026: a notice stayed up after AirPods switched over, sound playing.)
const SOUND_GRACE = 1500;
let heldSince = 0, heldTimer = 0, soundStuck = false, soundNoteKind: '' | 'held' | 'stuck' | 'taken' = '';
function soundNote(kind: 'held' | 'stuck' | 'taken') {
  let note = document.getElementById('sound-note');
  if (!note) {
    note = document.createElement('div');
    note.id = 'sound-note';
    note.setAttribute('role', 'status');
    document.body.append(note);
  }
  soundNoteKind = kind;
  note.textContent = NOTICE.sound[kind];
}
function clearSoundNote() {
  document.getElementById('sound-note')?.remove();
  soundNoteKind = '';
  heldSince = 0;
  soundStuck = false;
  window.clearTimeout(heldTimer);
}
function watchSound() {
  const state = engine.ctx.state as string;
  const held = scheduler.playing && state !== 'running';
  window.clearTimeout(heldTimer);
  if (!held) {
    heldSince = 0;
    // The sound is back while playing: any notice goes. Stopped: "held" goes, while "stuck" and
    // "taken" stay until Play, which they ask for.
    if (soundNoteKind && (scheduler.playing ? soundNoteKind !== 'taken' : soundNoteKind === 'held')) clearSoundNote();
    return;
  }
  if (!heldSince) heldSince = performance.now();
  const wait = SOUND_GRACE - (performance.now() - heldSince);
  if (wait > 0) { heldTimer = window.setTimeout(watchSound, wait); return; }
  if (state === 'interrupted') { togglePlay(); soundNote('taken'); return; }
  soundNote(soundStuck ? 'stuck' : 'held');
}
engine.onState = watchSound;
// Orimono plays only while it is in view (plan §2): when the page goes out of sight (another
// tab or app, the screen off) it stops, just as if Stop were pressed, and the sound output
// rests. (Playing on in the background was tried on 23 Nov 2026 and dropped; it is kept on
// the branch background-play.)
// After the screen has been off, iPhones hand the sound back broken: about 1.5 s late, or
// obeying the silent switch again, and a refresh doesn't help (closing the tab does). So when
// the page comes back into view, the sound output is replaced by a fresh one.
document.addEventListener('visibilitychange', () => {
  if (!engine.loaded) return;
  if (document.hidden) {
    if (scheduler.playing) togglePlay();
    engine.rest();
    return;
  }
  engine.renew();
});
window.addEventListener('pageshow', (e) => { if (e.persisted && engine.loaded && !scheduler.playing) engine.renew(); });
// Any press or key is a chance to wake the sound, not only Play.
for (const type of ['pointerdown', 'keydown'] as const) {
  window.addEventListener(type, () => {
    engine.resume();
    // A press while the "held back" notice shows: if the sound is still held a moment later,
    // a press doesn't free it here, so say what will.
    if (soundNoteKind === 'held') window.setTimeout(() => { if (soundNoteKind === 'held' && engine.ctx.state !== 'running') { soundStuck = true; soundNote('stuck'); } }, 600);
  }, true);
}
// Stop swells, like the welcome's Play nudge, as Play is pressed and each time the fabric comes
// back to its first thread: someone listening for the first time may be wondering where Stop is.
// A swell takes 0.6 s; a time round shorter than SWELL_ROOM gets none, so they never pile up (one
// thread at 300 BPM lasts 0.05 s). (neg2sode, 9 Dec 2026)
const SWELL_ROOM = 0.7;
let lastRound = 0, swellTimers: number[] = [];
function swellStop(time: number) {
  const room = time - lastRound >= SWELL_ROOM;
  lastRound = time;
  if (!room) return;
  swellTimers.push(window.setTimeout(() => { swellTimers.shift(); if (scheduler.playing) replay($('play'), 'swell'); }, Math.max(0, (time - engine.ctx.currentTime) * 1000)));
}
function stopSwells() {
  swellTimers.forEach((t) => window.clearTimeout(t));
  swellTimers = [];
  $('play').classList.remove('swell');
}
scheduler.onLoop = (time) => {
  swellStop(time);
  guideRound(time);
  hintRound(time);
  if (!touring || items.length < 2) return;
  const i = items.findIndex((it) => it.id === playId);
  playId = items[(i + 1) % items.length].id;
  window.setTimeout(markPlaying, Math.max(0, (time - engine.ctx.currentTime) * 1000));
};

function setTool(tool: 'draw' | 'select') {
  view.tool = tool;
  $('tool-draw').classList.toggle('on', tool === 'draw');
  $('tool-select').classList.toggle('on', tool === 'select');
  if (tool === 'draw') clearSelection();
}
// Small moves on the buttons, so a press is felt without taking the eye from the grid.
/** Wrap a button's word in spans: one per letter, or one for the whole word. */
function spell(id: string, each: boolean) {
  const b = $(id), word = b.textContent ?? '';
  b.setAttribute('aria-label', word);
  b.replaceChildren(...(each ? [...word] : [word]).map((t, i) => {
    const sp = document.createElement('span');
    sp.textContent = t;
    sp.style.setProperty('--i', String(i));
    return sp;
  }));
}
/** Play a button's one-off move again from the start, however fast the presses come. */
function replay(el: HTMLElement, cls: string) {
  el.classList.remove(cls);
  void el.offsetWidth;
  el.classList.add(cls);
}
spell('clear', true);
spell('undo', false);
spell('redo', false);
spell('copy', false);
spell('paste', false);
for (const id of ['clear', 'undo', 'redo', 'copy', 'paste']) $(id).addEventListener('animationend', (e) => {
  const b = $(id);
  if (e.target === b.lastElementChild) b.classList.remove('swept', 'nudged');
});
/** Undo or redo, by button or key, with the word nudged back or forward when anything changed. */
function stepHistory(back: boolean) {
  if (back ? !history.canUndo : !history.canRedo) return;
  if (back) history.undo(); else history.redo();
  replay($(back ? 'undo' : 'redo'), 'nudged');
  clearSelection();
  updateLevel();
  guideHeard('took');
}

/** Anything picked: a box of cells, rows, groups, a number (on touch), or the tempo. */
const anySel = () => !!(view.rect || view.rowSel || view.groupSel) || view.stripSel != null || tempoPicked;

function clearSelection() {
  tempoPicked = false;
  view.stripSel = null;
  touchColW = null;
  view.rowSel = null;
  view.rect = null;
  view.groupSel = null;
  groupPreview = null;
  showActions();
}

/** The selected area as a rectangle, whatever was picked: groups (all rows), rows (all threads),
 * or a free rectangle. Random, Clear, Copy and Paste all work on it. */
function selRect(): Rect | null {
  const n = pattern().threads.length, last = ROWS.length - 1;
  if (view.groupSel) {
    const rs = runs(pattern());
    const a = rs[view.groupSel[0]], b = rs[view.groupSel[1]];
    return a && b ? { t0: a.start, t1: b.end - 1, r0: 0, r1: last } : null;
  }
  if (view.rowSel) return { t0: 0, t1: n - 1, r0: view.rowSel[0], r1: view.rowSel[1] };
  return view.rect;
}

/** Structure edits move indices around, so selections are dropped after them. */
/** Whether a pattern may grow to `next`: every cell must still fit the window (no sideways
 * scrolling), and never past MAX_THREADS. Shrinking is always allowed. */
const canGrow = (next: Pattern) => next.threads.length <= pattern().threads.length || fitsWidth(next, stage.clientWidth);
/** Whether one more cell would still fit. */
const roomForCell = () => fitsWidth(insertAfter(pattern(), pattern().threads.length - 1), stage.clientWidth);

function applyStructure(next: Pattern) {
  if (!canGrow(next)) return; // no room for another cell: nothing happens
  history.apply(next);
  clearSelection();
}

// Buttons clicked with the mouse give focus back, so Space always means Play/Stop.
document.addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest('button');
  if (b && e.detail > 0) b.blur();
});

// Play and Stop come as the button or the Space key is let go, the same for both. Held first, the moment
// of letting go is the first thread: a finger already down is quicker and surer than one that has yet to
// press. Held, the button stays pressed in and glows; sliding off it, or Esc with Space, calls it
// off. A quick click or key is as it always was. (neg2sode, 31 Dec 2026)
/** Space is down, and will play or stop when let go. */
let spaceDown = false;
const PLAY_HOLD_MS = 400;
let holdTimer = 0, playHeld = false;
/** Play is pressed: held long enough, it waits to be let go on the beat. */
function pressPlay(onHeld?: () => void) {
  releasePlay();
  if (!engine.loaded || welcoming || scheduler.playing || (fibre && zoomGoal === 1)) return;
  holdTimer = window.setTimeout(() => {
    playHeld = true;
    $('play').classList.add('held');
    onHeld?.();
  }, PLAY_HOLD_MS);
}
/** No longer pressed; whether it was held. */
function releasePlay() {
  const was = playHeld;
  window.clearTimeout(holdTimer);
  playHeld = false;
  $('play').classList.remove('held');
  return was;
}
/** Start with the first thread at `moment` (an event's time). */
function playFrom(moment: number) {
  if (scheduler.playing) return;
  releasedAt = moment;
  togglePlay();
  releasedAt = null;
}
{
  const play = $<HTMLButtonElement>('play');
  let ignoreUntil = 0;
  play.addEventListener('pointerdown', (e) => {
    if (e.button === 0) pressPlay(() => { try { play.setPointerCapture(e.pointerId); } catch { /* already let go */ } });
  });
  play.addEventListener('pointerup', (e) => {
    if (!releasePlay()) return;
    ignoreUntil = performance.now() + 400; // the click that follows; phones may send none after a long hold
    const b = play.getBoundingClientRect();
    if (e.clientX >= b.left && e.clientX <= b.right && e.clientY >= b.top && e.clientY <= b.bottom) playFrom(e.timeStamp);
  });
  play.addEventListener('pointercancel', releasePlay);
  play.addEventListener('pointerleave', () => { if (!playHeld && !spaceDown) releasePlay(); });
  play.addEventListener('contextmenu', (e) => e.preventDefault());
  play.onclick = () => {
    if (performance.now() < ignoreUntil) { ignoreUntil = 0; return; }
    togglePlay();
  };
}
function spacePressed(e: KeyboardEvent) {
  e.preventDefault();
  if (e.repeat) return;
  spaceDown = true;
  pressPlay();
}
window.addEventListener('keyup', (e) => {
  if (e.code !== 'Space' || !spaceDown) return;
  e.preventDefault(); // or a focused button would be clicked too
  spaceDown = false;
  if (releasePlay()) playFrom(e.timeStamp);
  else togglePlay();
});
/** Call off a Space that is down: letting go then does nothing. */
function dropSpace() {
  if (!spaceDown) return false;
  spaceDown = false;
  releasePlay();
  return true;
}
window.addEventListener('blur', dropSpace);
// Random: each press picks a style, never the same one twice in a row; Shift keeps the style.
let lastStyle = -1;
const randomBtn = $('random');
randomBtn.querySelectorAll('span').forEach((l, i) => l.style.setProperty('--i', String(i)));
/** Toss the letters: each its own small hop, tilt and delay, lit in your groups' colours, left to
 * right as they are in the fabric (one group: every letter in its colour). Kept small on purpose:
 * the grid filling is what should catch the eye, not the button. (neg2sode, 9 Dec 2026) */
function rollRandom() {
  const colours = runs(pattern()).map((r) => PALETTE[r.colour].hex).filter((c, i, a) => i === 0 || c !== a[i - 1]);
  if (!colours.length) colours.push(PALETTE[0].hex);
  randomBtn.querySelectorAll('span').forEach((l, i) => {
    l.style.setProperty('--y', `${-2 - Math.random() * 2.5}px`);
    l.style.setProperty('--r', `${(Math.random() < 0.5 ? -1 : 1) * (6 + Math.random() * 14)}deg`);
    l.style.setProperty('--d', `${i * 0.025 + Math.random() * 0.04}s`);
    l.style.setProperty('--c', colours[i % colours.length]);
  });
  randomBtn.classList.remove('roll');
  void randomBtn.offsetWidth; // start again from the top, however fast the presses come
  randomBtn.classList.add('roll');
  window.clearTimeout(rollTimer);
  rollTimer = window.setTimeout(() => randomBtn.classList.remove('roll'), 700); // the last letter has landed
}
let rollTimer = 0;
randomBtn.onclick = (e) => {
  engine.resume();
  const others = STYLES.map((_, i) => i).filter((i) => i !== lastStyle).sort(() => Math.random() - 0.5);
  const order = e.shiftKey && lastStyle >= 0 ? [lastStyle, ...others] : [...others, ...(lastStyle >= 0 ? [lastStyle] : [])];
  // One level at a time: inside a region Random fills its fibres; at thread level it fills
  // threads and leaves zoomed cells alone.
  const area = fibre ? fibre.region : selRect();
  if (!fibre && area && allZoomed(area)) return;
  rollRandom();
  const { pattern: next, style } = randomFillStyled(pattern(), area, Math.random, order);
  history.apply(next);
  guideHeard('random');
  if (style < 0) return;
  lastStyle = style;
  view.glow = performance.now(); // your own notes glow briefly: Random kept them
  view.glowRect = area;
};
$('clear').onclick = doClearRect;

// ---------------------------------------------------------------- zoom (fibre · thread · fabric)

/** A yes/no question in the app's own style. Resolves true for yes. `here`: it is about the fabric
 * in view, so it goes away (as a no) when the view follows the music on. */
function ask(text: string, yes: string, here = false): Promise<boolean> {
  const dlg = $<HTMLDialogElement>('ask');
  dlg.classList.toggle('here', here);
  $('ask-text').textContent = text;
  $('ask-yes').textContent = yes;
  dlg.returnValue = 'no';
  dlg.showModal();
  return new Promise((resolve) => dlg.addEventListener('close', () => resolve(dlg.returnValue === 'yes'), { once: true }));
}

const times = (n: number) => `×${n}`;

function allZoomed(r: Rect) {
  for (let ti = r.t0; ti <= r.t1; ti++) for (let ri = r.r0; ri <= r.r1; ri++) if (zoomOf(pattern(), ti, ROWS[ri]) === 1) return false;
  return true;
}

/** The zoom of the region, if all its cells share one. */
function regionFactor(r: Rect): number | null {
  const z = zoomOf(pattern(), r.t0, ROWS[r.r0]);
  for (let ti = r.t0; ti <= r.t1; ti++) for (let ri = r.r0; ri <= r.r1; ri++) if (zoomOf(pattern(), ti, ROWS[ri]) !== z) return null;
  return z;
}

/** Go inside an area. Its plain cells are split into fibres; zoomed cells stay as they are. */
function enterFibre(r: Rect) {
  if (fibre || diving()) return;
  const p = pattern();
  const zs = new Set<number>();
  for (let ti = r.t0; ti <= r.t1; ti++) for (let ri = r.r0; ri <= r.r1; ri++) zs.add(zoomOf(p, ti, ROWS[ri]));
  zs.delete(1);
  const next = splitPlain(p, r, zs.size === 1 ? [...zs][0] : lastFactor);
  history.apply(next);
  setTool('draw'); // Select is off in here; the tool stays Draw on the way back out
  view.hover = { kind: 'none' };
  view.hoverRegion = null;
  stage.scrollTo(0, 0);
  fibre = { region: { ...r }, ids: next.threads.slice(r.t0, r.t1 + 1).map((t) => t.id) };
  zoomGoal = 1;
  localBpm = null; // every visit starts at true speed
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) zoomU = 1;
  updateLevel();
}

/** Back out to the threads. The region stays a region, empty or not: only Clear (out among the
 * threads) or ×1 turns it back into plain cells. */
function leaveFibre() {
  if (!fibre || zoomGoal === 0) return;
  zoomGoal = 0;
  $('zoom-pop').hidden = true;
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) { zoomU = 0; fibre = null; }
  view.hover = { kind: 'none' };
  updateLevel();
}

/** Change how many fibres each thread has (1 = none: back to plain cells), in the region we are in or in
 *  the selection, which is then gone into. Presses during the dive in count too, so + + is ×3. */
async function setFactor(m: number) {
  const r = ratioArea(), inside = !!fibre;
  if (!r || m < 1 || m > MAX_ZOOM) return;
  const plan = zoomPlan(pattern(), r, m, true);
  if (plan.lost) {
    const notes = `${plan.lost} note${plan.lost === 1 ? '' : 's'} between the beats will be cleared.`;
    const from = plan.from.map(times).join(' and ');
    const ok = await ask(m === 1 ? `Remove the fibres here? ${notes}` : `Change ${from} to ${times(m)} here? ${notes}`, m === 1 ? 'Remove fibres' : `Change to ${times(m)}`, true);
    if (!ok || inside !== !!fibre) return;
  }
  if (m === 1) {
    if (inside) zoomGoal = 0; // leaving, so the region no longer has to be zoomed
    history.apply(zoomRect(pattern(), r, 1, true));
    updateLevel();
    return;
  }
  lastFactor = m;
  if (plan.changed) history.apply(zoomRect(pattern(), r, m, true));
  if (inside) updateLevel();
  else enterFibre(r);
}

/** Toolbar state that depends on the level. */
function updateLevel() {
  const inside = !!fibre && zoomGoal === 1;
  updatePanel();
  $<HTMLButtonElement>('tool-select').disabled = inside || tableOpen;
  for (const id of ['tool-draw', 'random', 'clear']) $<HTMLButtonElement>(id).disabled = tableOpen;
  // On the table the thread tools make way for the bin.
  if (document.body.classList.contains('at-table') !== tableOpen) easeRow($('panel'), TOOLS, () => document.body.classList.toggle('at-table', tableOpen));
  $<HTMLButtonElement>('undo').disabled = tableOpen || !history.canUndo;
  $<HTMLButtonElement>('redo').disabled = tableOpen || !history.canRedo;
  updateCopyPaste();
  $('zoom-pop').hidden = true;
  $('clear').title = inside
    ? 'Clear the notes in this region. (Undoable)'
    : 'Clear notes in the selection, or all notes if nothing is selected. Groups stay. (Undoable)';
}

{
  const pop = $('zoom-pop');
  const stepBase = () => {
    const r = ratioArea();
    if (!r) return 2;
    let z = 1;
    for (let ti = r.t0; ti <= r.t1; ti++) for (let ri = r.r0; ri <= r.r1; ri++) z = Math.max(z, zoomOf(pattern(), ti, ROWS[ri]));
    return z;
  };
  const step = (by: number) => {
    pop.hidden = true;
    if (tempoPicked) stepRatio(ratio.n + by);
    else void setFactor(Math.min(MAX_ZOOM, stepBase() + by));
  };
  $('fib-less').onclick = () => step(-1);
  $('fib-more').onclick = () => step(1);
  // One button, one way at a time: in to fibres with a selection, out to fabric without one,
  // and back to the threads from either.
  // The number itself opens every choice at once. When the region has notes between the beats,
  // the choices that keep all of them stand out from the ones that would clear some.
  $('fib-n').onclick = (e) => {
    e.stopPropagation();
    const r = ratioArea();
    if ((!r && !tempoPicked) || diving()) return;
    const wasOpen = !pop.hidden && pop.dataset.for === 'factor';
    pop.replaceChildren();
    pop.dataset.for = 'factor';
    pop.hidden = wasOpen;
    if (wasOpen) return;
    const grid = document.createElement('div');
    grid.className = 'zoom-grid';
    const head = document.createElement('p');
    pop.append(head, grid);
    if (!r) {
      // The tempo's: up to the whole fabric, the lengths of its groups standing out.
      syncRatio();
      const lengths = new Set(runs(pattern()).map((g) => g.end - g.start));
      const most = Math.min(maxRatio(), Math.max(ratio.n, pattern().threads.length));
      for (let n = 1; n <= most; n++) {
        const b = button(times(n), () => { pop.hidden = true; stepRatio(n); });
        if (n === ratio.n) b.classList.add('on');
        else if (lengths.has(n)) b.classList.add('keeps');
        b.title = `One tap lasts ${n} thread${n === 1 ? '' : 's'}${lengths.has(n) ? ', as long as a group' : ''}`;
        grid.append(b);
      }
      head.textContent = 'Threads per tap';
      return;
    }
    const now = regionFactor(r), has = notesBetween(pattern(), r) > 0;
    for (let m = 1; m <= MAX_ZOOM; m++) {
      const lost = zoomPlan(pattern(), r, m, true).lost;
      const b = button(times(m), () => { pop.hidden = true; void setFactor(m); });
      if (m === now) b.classList.add('on');
      else if (has && lost) b.classList.add('lossy');
      else if (has) b.classList.add('keeps');
      b.title = m === 1 ? 'No fibres: back to plain cells' : lost ? `${m} fibres per thread: clears ${lost} note${lost === 1 ? '' : 's'}` : `${m} fibres per thread`;
      grid.append(b);
    }
    head.textContent = 'Fibres per thread';
  };
  // One button. With a selection, or inside a region, the whole of it goes between threads and
  // fibres. Otherwise it has two halves: the thread line slides on to the next fabric (once
  // there is more than one), and the grid zooms out to the table of fabrics.
  let zoomTouch = false, armed = 0;
  $('zoom').addEventListener('pointerdown', (e) => { zoomTouch = e.pointerType === 'touch'; });
  $('zoom').onclick = (e) => {
    e.stopPropagation();
    if (diving() || tableBusy) return;
    if (tableOpen) return closeTable(tableSel >= 0 ? tableSel : cur);
    if (fibre) return leaveFibre();
    const r = selRect();
    if (r) return enterFibre(r);
    const box = $('zoom').getBoundingClientRect();
    if (e.detail === 0 || e.clientX > box.left + box.width / 2) return openTable();
    if (items.length < 2) return;
    const line = document.querySelector('#zoom .z-thread')!;
    if (zoomTouch && !line.classList.contains('armed')) {
      // Touch has no hover: the first tap shows where this goes, a second tap goes.
      line.classList.add('armed');
      window.clearTimeout(armed);
      armed = window.setTimeout(() => line.classList.remove('armed'), 2600);
      return;
    }
    line.classList.remove('armed');
    nextFabric();
  };
  document.addEventListener('pointerdown', (e) => {
    if (!pop.hidden && !(e.target as HTMLElement).closest('.zoom-wrap')) pop.hidden = true;
  });
}
$('undo').onclick = () => stepHistory(true);
$('redo').onclick = () => stepHistory(false);
$('tool-draw').onclick = () => setTool('draw');
$('tool-select').onclick = () => setTool('select');
// A short note at the bottom of the screen that goes away by itself. `high`: just under the toolbar
// instead, clear of the group bars, when those are what may be pressed next.
let toastTimer = 0;
function toast(text: string, ms = 2000, high = false) {
  let el = document.querySelector<HTMLElement>('#toast:not(.ghost-out)');
  const fresh = !el;
  if (!el) { el = document.createElement('div'); el.id = 'toast'; document.body.append(el); }
  el.textContent = text;
  el.style.top = high ? `${$('panel').getBoundingClientRect().bottom + 10}px` : '';
  el.style.bottom = high ? 'auto' : '';
  if (fresh) fadeIn(el, 0, high ? -8 : 8);
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => { fadeOut(el!); el!.remove(); }, ms);
}
if (arrivalNote) toast(arrivalNote, 9000);

/** A card at the bottom: a title, plain words, and buttons for what to do. Each button closes
 *  it. Shown once `when` settles well (straight away by default); one of each id at a time. */
function noticeCard(id: string, title: string, words: string,
  buttons: { id?: string; label: string; primary?: boolean; act?: () => void }[], when: Promise<unknown> = Promise.resolve()) {
  if (document.getElementById(id)) return null;
  const note = document.createElement('div');
  note.id = id;
  note.className = 'notice-card';
  note.setAttribute('role', 'dialog');
  note.setAttribute('aria-labelledby', `${id}-title`);
  note.innerHTML = `<h2 id="${id}-title"></h2><p>${words}</p><div class="notice-buttons"></div>`;
  note.querySelector('h2')!.textContent = title;
  const close = () => { note.classList.add('leaving'); window.setTimeout(() => note.remove(), 200); };
  for (const b of buttons) {
    const el = document.createElement('button');
    if (b.id) el.id = b.id;
    if (b.primary) el.className = 'primary';
    el.textContent = b.label;
    el.onclick = () => { b.act?.(); close(); };
    note.querySelector('.notice-buttons')!.append(el);
  }
  when.then(() => document.body.append(note), () => {});
  return note;
}

// When Orimono can't keep anything (storage blocked, or the device full), the beats would be
// lost when the page closes, whatever anyone does here: say so once, and offer the file.
function storageNotice(p: 'blocked' | 'full', when?: Promise<unknown>) {
  noticeCard('save-note', NOTICE.storage.title, NOTICE.storage.words(p),
    [{ id: 'save-note-save', label: 'Save project', primary: true, act: saveProjectFile }, { label: 'OK' }], when);
}
if (storageProblem()) storageNotice(storageProblem()!, engine.complete);
whenStorageFails((p) => storageNotice(p));

// A link or project file made by a newer Orimono: this version can't read it, and reloading
// alone may bring this same version back (it's kept on the device). So the newer one is fetched
// at once, and Reload is offered when it's ready; the link stays in the address, so the beat
// opens after the Reload.
function needNewer(what: LinkOrFile) {
  const viaWorker = import.meta.env.PROD && !!navigator.serviceWorker?.controller;
  const card = newerCard(what, viaWorker ? 'fetching' : 'plain');
  if (viaWorker && card) {
    newerWaiting = (how) => {
      newerCard(what, how, card);
      // The newest there is can't read it either, so it isn't from a newer one after all: the
      // link stays no longer in the address (a refresh shouldn't bring this back).
      if (how === 'up-to-date' && what === 'link') window.history.replaceState(null, '', location.pathname + location.search);
    };
    navigator.serviceWorker.controller!.postMessage({ type: 'check', force: true });
  }
}
/** The "newer Orimono" card in one of its states (made, or `card` brought up to date). */
function newerCard(what: LinkOrFile, how: NewerState, card?: HTMLElement | null, preview = false) {
  const reload = () => { if (items.length && !stale) saveNow(); location.reload(); };
  card ??= noticeCard('newer-note', NOTICE.newer.title, NOTICE.newer.words(what, how),
    [{ id: 'newer-reload', label: 'Reload', primary: true, act: reload }, { label: 'Not now' }]);
  if (!card) return null;
  card.querySelector('p')!.textContent = NOTICE.newer.words(what, how);
  const b = card.querySelector<HTMLButtonElement>('#newer-reload')!;
  b.disabled = how === 'fetching';
  b.textContent = how === 'fetching' ? 'Getting it\u2026' : how === 'up-to-date' ? 'OK' : 'Reload';
  b.onclick = () => { if (how !== 'up-to-date' && !preview) reload(); card!.remove(); };
  return card;
}
let newerWaiting: ((how: NewerState) => void) | null = null;
if (linkFromNewer) needNewer('link');

try { store.removeItem('orimono.lastVisit'); } catch { /* storage blocked */ } // kept for the old "Welcome back" card, gone since 29 Dec 2026

// Share: the open fabric as a link, copied, the same on every device.
const SHARED_KEY = 'orimono.shared';
/** Copy text. The clipboard API needs a secure page; the older copy command works anywhere. */
async function copyText(text: string): Promise<boolean> {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* fall through */ }
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.cssText = 'position:fixed;top:0;left:0;opacity:0;font-size:16px;'; // 16px: no zoom on iOS
  document.body.append(area);
  area.select();
  area.setSelectionRange(0, text.length);
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  area.remove();
  return ok;
}
// The share sheet opens wherever the browser has one (phones, tablets, Safari on a Mac); where
// there is none, the link is copied. It follows what the browser can do, not the device.
const canShare = () => typeof navigator.share === 'function';
$('share').onclick = async () => {
  // The beat is taken as it is at this moment: the link is frozen, and later changes stay here.
  const snap = structuredClone(pattern());
  const url = `${location.origin}${location.pathname}#${packFabric(snap, bpmOf(items[cur]), mixOf(items[cur]))}`;
  // The first time, say what a link holds.
  const first = !store.getItem(SHARED_KEY);
  const holds = 'It holds only this fabric: its notes, tempo and row levels, as they are now.';
  if (canShare()) {
    try {
      await navigator.share({ title: 'Orimono', url });
      store.setItem(SHARED_KEY, '1');
      wrapGift(snap); // once the share sheet has gone, never under it
      if (first) toast(`A link ${holds.slice(3)}`, 6000);
      return;
    } catch (err) {
      if ((err as Error).name === 'AbortError') return; // the share sheet was closed
      // anything else: copy instead
    }
  }
  if (!(await copyText(url))) { window.prompt('Copy this link:', url); return; } // only if copying is impossible
  store.setItem(SHARED_KEY, '1');
  wrapGift(snap);
  toast(first ? `Link copied. ${holds}` : 'Link copied: the beat as it is now.', first ? 6000 : 2400);
};
/** A link is a parcel: a little copy of the cloth drops into the gift box from the first launch,
 * the lid shuts, and the box hops and floats away, so a link is seen to be wrapped as it was
 * then, and later changes stay here. Played once the beat has gone (after the share sheet
 * closes, or as the link is copied), so it never meets the share sheet. (neg2sode, 3 Dec 2026) */
function wrapGift(p: Pattern) {
  const src = document.getElementById('gift');
  if (!src || still()) return;
  const btn = $('share').getBoundingClientRect();
  const W = 92, H = W * 0.9, scale = W / 200; // the box's svg is 200 wide in its own units
  const parcel = document.createElement('div');
  parcel.className = 'parcel';
  const box = src.cloneNode(true) as SVGElement;
  box.removeAttribute('id');
  box.setAttribute('width', String(W));
  box.setAttribute('height', String(H));
  // Beside the Share button, on the side with room (below it when the toolbar is at the top),
  // kept on screen.
  const left = Math.max(8, Math.min(window.innerWidth - W - 8, btn.left + btn.width / 2 - W / 2));
  const below = btn.top < window.innerHeight / 2;
  const top = below ? btn.bottom + 18 : Math.max(8, btn.top - H - 18);
  parcel.style.cssText = `left:${left}px;top:${top}px;width:${W}px;height:${H}px`;
  parcel.append(box);
  // The whole beat on screen is what goes: a copy of the grid as it looks right now (every
  // thread, note and group band, picture for picture) is lifted off it, then folded down into the
  // box's open top, leaving the grid as it was underneath. (Inside a region it is the region's
  // view that goes, as that is what is on screen.)
  const n = p.threads.length, L = layout, g = canvas.getBoundingClientRect(), k = canvas.width / g.width;
  const whole = !fibre && L.xs.length === n;
  const sx = whole ? Math.max(0, cellL(L, 0) - 6) : 0, sy = whole ? Math.max(0, L.top - 6) : 0;
  const cw = Math.min(g.width, whole ? cellR(L, n - 1) + 6 : g.width) - sx;
  const ch = Math.min(g.height, whole ? L.bandTop + L.bandH + 6 : g.height) - sy;
  const cloth = document.createElement('canvas');
  cloth.className = 'parcel-cloth';
  cloth.width = Math.round(cw * k);
  cloth.height = Math.round(ch * k);
  const cx2 = cloth.getContext('2d')!;
  cx2.fillStyle = getComputedStyle(stage).backgroundColor || '#1f1f1f';
  if (cx2.fillStyle === 'rgba(0, 0, 0, 0)' || cx2.fillStyle === '#000000') cx2.fillStyle = '#202020';
  cx2.fillRect(0, 0, cloth.width, cloth.height);
  cx2.drawImage(canvas, sx * k, sy * k, cw * k, ch * k, 0, 0, cloth.width, cloth.height);
  cloth.style.cssText = `width:${cw}px;height:${ch}px;left:${g.left + sx}px;top:${g.top + sy}px`;
  document.body.append(cloth, parcel);
  const mouth = { x: left + (70 + 30) * scale, y: top + (66 + 34) * scale };
  const c0 = cloth.getBoundingClientRect();
  const into = `translate(${mouth.x - (c0.left + c0.width / 2)}px, ${mouth.y - (c0.top + c0.height / 2)}px) scale(${(W * 0.5) / cw})`;
  parcel.animate([{ opacity: 0, transform: 'translateY(14px) scale(0.6)' }, { opacity: 1, transform: 'none' }], { duration: 260, easing: 'cubic-bezier(0.3, 1.5, 0.5, 1)', fill: 'backwards' });
  const drop = cloth.animate([
    { opacity: 0, transform: 'none', boxShadow: '0 0 0 #0000' },
    { opacity: 1, transform: 'none', boxShadow: '0 0 0 #0000', offset: 0.1 }, // the copy, right on the grid
    { opacity: 1, transform: 'translateY(-6px) scale(1.015)', boxShadow: '0 18px 40px #000c', offset: 0.3 }, // lifted off it
    { opacity: 1, transform: into, boxShadow: '0 6px 14px #000c', offset: 0.85 },
    { opacity: 0, transform: `${into} translateY(${ch * 0.4}px)`, boxShadow: '0 6px 14px #000c' },
  ], { duration: 1200, easing: 'cubic-bezier(0.5, 0, 0.3, 1)', fill: 'forwards' });
  void drop.finished.then(() => {
    cloth.remove();
    parcel.classList.add('shut'); // the lid comes down, the box squashes a little
    window.setTimeout(() => {
      // A hop, then into the Share button, as if posted.
      const dx = btn.left + btn.width / 2 - (left + W / 2), dy = btn.top + btn.height / 2 - (top + H / 2);
      const up = parcel.animate([
        { transform: 'none', opacity: 1 },
        { transform: 'translateY(6px) scale(1.06, 0.9)', opacity: 1, offset: 0.15 },
        { transform: `translate(${dx * 0.2}px, ${dy * 0.2 - 26}px) rotate(-6deg)`, opacity: 1, offset: 0.45 },
        { transform: `translate(${dx}px, ${dy}px) rotate(4deg) scale(0.15)`, opacity: 0 },
      ], { duration: 800, easing: 'cubic-bezier(0.4, 0, 0.4, 1)', fill: 'forwards' });
      void up.finished.then(() => {
        // The button takes it with a little nod.
        $('share').animate([{ transform: 'none' }, { transform: 'scale(1.08)' }, { transform: 'none' }], { duration: 260, easing: 'ease-out' });
      });
      void up.finished.then(() => parcel.remove());
    }, 420);
  });
}

// ---------------------------------------------------------------- the menu: project file and credits

// Behind the name: Save project, Open project, About the sounds. The same everywhere.
const menu = $('menu'), brand = $('brand');
function closeMenu() { menu.hidden = true; brand.classList.remove('on'); brand.setAttribute('aria-expanded', 'false'); }
brand.onclick = (e) => {
  e.stopPropagation();
  if (!menu.hidden) return closeMenu();
  const r = brand.getBoundingClientRect();
  menu.style.left = `${Math.max(8, r.left)}px`;
  menu.style.top = `${r.bottom + 6}px`;
  menu.hidden = false;
  brand.classList.add('on');
  brand.setAttribute('aria-expanded', 'true');
};
document.addEventListener('pointerdown', (e) => { if (!menu.hidden && !(e.target as HTMLElement).closest('#menu, #brand')) closeMenu(); });
window.addEventListener('resize', closeMenu);
$('sounds').onclick = () => { closeMenu(); $<HTMLDialogElement>('credits').showModal(); };

/** Hand the browser a file to download. */
function download(blob: Blob, name: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}

/** Save: the project downloads as a file (undo history is not kept). */
function saveProjectFile() {
  guideKnows();
  closeMenu();
  // octet-stream, so no browser adds ".json" to the name
  download(new Blob([projectFile(currentProject())], { type: 'application/octet-stream' }), fileName());
  toast('Project saved.');
}

// Export: what Play plays, one time round. On the table, every fabric in order (each at its own
// tempo); otherwise the open fabric.
function exportParts(): { parts: Part[]; names: string[]; what: string; stem: string } {
  const day = fileName().slice(0, -FILE_EXT.length);
  if (tableOpen && items.length > 1) {
    return {
      parts: items.map((it) => ({ pattern: it.history.current, bpm: bpmOf(it), fabric: it.id })),
      names: items.map((_, i) => `Fabric ${i + 1}`),
      what: `all ${items.length} fabrics`,
      stem: `${day}-table`,
    };
  }
  const i = tableOpen ? Math.max(0, tableSel) : cur;
  return { parts: [{ pattern: items[i].history.current, bpm: bpmOf(items[i]), fabric: items[i].id }], names: [], what: items.length > 1 ? `fabric ${i + 1}` : 'the fabric', stem: `${day}-fabric-${i + 1}` };
}
let exporting = false;
/** WAV: rendered offline with the same sounds and levels as Play, as a seamless loop (what rings
 *  past the end is carried round to the start), so it loops cleanly in other software. */
async function exportWav() {
  closeMenu();
  if (exporting) return;
  exporting = true;
  const { parts, what, stem } = exportParts();
  try {
    // A recording needs every sound, cymbals included: it waits for them.
    if (!engine.loaded || document.getElementById('loading')?.hidden === false) toast(NOTICE.recordingWaits, 60000);
    await engine.complete;
    toast(`Recording ${what}…`, 60000);
    const { hits, seconds } = hitsOf(parts);
    const buf = await engine.render(hits, seconds);
    download(wav([buf.getChannelData(0), buf.getChannelData(1)], buf.sampleRate), `${stem}.wav`);
    toast(`Saved ${what} as WAV (${seconds.toFixed(2)} s, one time round).`, 4000);
  } catch (err) {
    console.error(err);
    if (document.body.classList.contains('load-failed')) toast(NOTICE.recordingNoSounds, 8000);
    else toast(NOTICE.recordingFailed(err instanceof Error ? err.name : 'error', tableOpen && items.length > 1), 8000);
  } finally {
    exporting = false;
  }
}
/** MIDI: the notes on drum channel 10, General MIDI drum sounds, strengths as velocities. */
function exportMidi() {
  closeMenu();
  const { parts, names, what, stem } = exportParts();
  download(new Blob([midi(parts, names)], { type: 'audio/midi' }), `${stem}.mid`);
  toast(`Saved ${what} as MIDI.`);
}
$('export-wav').onclick = () => void exportWav();
$('export-midi').onclick = exportMidi;
$('save-project').onclick = saveProjectFile;

// ---------------------------------------------------------------- offline and updates

// The service worker (public/sw.js) keeps Orimono on the device: it opens instantly and with no
// connection. A newer version is downloaded in the background; when it's ready, the name gets a
// dot in the accent and the menu offers Reload (the next opening uses it anyway). Only on the
// built site: in development every change should show at once.
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  const sw = navigator.serviceWorker;
  sw.register(`${import.meta.env.BASE_URL}sw.js`).catch((err) => console.warn('No offline copy:', err));
  sw.addEventListener('message', (e) => {
    if (e.data?.type === 'update-ready') showUpdate();
    else if (e.data?.type === 'up-to-date' || e.data?.type === 'not-reached') newerWaiting?.(e.data.type);
  });
  // Ask now (an update found before this page was listening) and whenever Orimono comes back
  // into view (a tab or home screen app left open for days); the worker asks GitHub at most
  // every 10 minutes.
  const check = () => sw.controller?.postMessage({ type: 'check' });
  void sw.ready.then(check);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) check(); });
}
let updateReady = false;
function showUpdate() {
  updateReady = true;
  newerWaiting?.('ready');
  if (!$('update').hidden) return;
  $('update').hidden = false;
  brand.classList.add('update');
  brand.title = 'A new version of Orimono is ready. Also: save, open, and about the sounds';
}
$('update').onclick = () => { if (items.length && !stale) saveNow(); location.reload(); };

/** Open: a broken file, or one from a newer Orimono, is refused and nothing changes. Otherwise it
 * asks, then the project replaces the table, the drawer and the settings. It is written where the
 * browser keeps the project and the page loads again, the same way as any refresh. */
async function openProjectFile(file: File) {
  closeMenu();
  if (welcoming || stale) return;
  let text = '';
  try { text = await file.text(); } catch { /* unreadable: refused below */ }
  const got = readFile(text);
  if (got === 'newer') return needNewer('project');
  if (!got) return toast(NOTICE.fileUnreadable, 8000);
  if (!(await ask('Open this project? It replaces the table and drawer here.', 'Open'))) return;
  if (scheduler.playing) togglePlay();
  stale = true; // nothing may save over it now, not even leaving the page
  window.clearTimeout(saveTimer);
  store.setItem(PROJECT_KEY, JSON.stringify(projectData(got)));
  location.reload();
}
const fileInput = $<HTMLInputElement>('project-file');
function chooseProjectFile() {
  guideKnows();
  closeMenu();
  fileInput.value = ''; // the same file can be chosen again
  fileInput.click();
}
$('open-project').onclick = chooseProjectFile;
fileInput.onchange = () => { const f = fileInput.files?.[0]; if (f) void openProjectFile(f); };
// A file dropped onto the window opens the same way.
{
  const hasFiles = (e: DragEvent) => !!e.dataTransfer && [...e.dataTransfer.types].includes('Files');
  let depth = 0;
  window.addEventListener('dragenter', (e) => { if (hasFiles(e)) { depth++; document.body.classList.add('dropping'); } });
  window.addEventListener('dragleave', (e) => { if (hasFiles(e) && --depth <= 0) { depth = 0; document.body.classList.remove('dropping'); } });
  window.addEventListener('dragover', (e) => { if (hasFiles(e)) { e.preventDefault(); e.dataTransfer!.dropEffect = 'copy'; } });
  window.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth = 0;
    document.body.classList.remove('dropping');
    const f = e.dataTransfer!.files[0];
    if (f) void openProjectFile(f);
  });
}

// New sits behind the length readout: picking it shows what it does before it does it.
let closeNew = () => {};
{
  const pop = $('new-pop');
  const close = closeNew = () => { pop.hidden = true; $('length').classList.remove('on'); };
  $('length').onclick = (e) => {
    e.stopPropagation();
    const open = pop.hidden;
    close();
    if (open) {
      pop.hidden = false;
      $('length').classList.add('on');
      $('new-what').textContent = tableOpen
        ? 'This will clear the table to one new fabric, and reset the tempo and row levels. The drawer is kept.'
        : items.length === 1 ? 'This will reset everything: the work here, the tempo and the row levels.' : 'This will reset the work here.';
    }
  };
  $('new').onclick = () => {
    guideKnows();
    if (tableOpen) { close(); return clearTable(); }
    applyStructure(fresh());
    if (items.length === 1) {
      // The only fabric: a clean start all round, tempo and row levels too.
      projectBpm = fresh().bpm;
      mix = {};
      items[0].before = undefined;
      setString(items[0], null);
      updateLevel();
    }
    close();
  };
  document.addEventListener('pointerdown', (e) => {
    if (!pop.hidden && !(e.target as HTMLElement).closest('#new-pop, #length')) close();
  });
}

// Tempo knob: drag up or right for faster, down or left for slower (Shift for finer), scroll,
// arrow keys, or tap steadily on it, one tap per thread (tap.ts). Double-tap the number to type. While held, ▲ / ▼ marks show which
// way is which and the number lights up. The knob works on a log scale, so slow tempos get fine
// control (about 3 px per BPM near 72, 1 px per BPM near 200), and it always lands on whole BPM.
// A long steady run of taps settles to one decimal; typing allows one too, on a number keypad.
let letGoTempo = () => {}; // drop a drag, a run of taps or typing on the tempo
{
  const knob = $('knob'), tempoBox = document.querySelector<HTMLElement>('.tempo')!;
  const LOG_PER_PX = 0.0045; // change in ln(BPM) per pixel dragged
  const clampBpm = (b: number) => Math.max(BPM_MIN * tempoScale(), Math.min(BPM_MAX * tempoScale(), b));
  const toBpm = (u: number) => clampBpm(Math.round(Math.exp(u)));
  /** Held: the ▲ / ▼ marks show, the one in the direction of the last change lit. */
  const hold = (on: boolean) => { tempoBox.classList.toggle('held', on); if (!on) tempoBox.classList.remove('up', 'down'); };
  const change = (next: number) => {
    const was = tempoReading();
    if (next === was) return;
    tempoBox.classList.toggle('up', next > was);
    tempoBox.classList.toggle('down', next < was);
    setTempo(next);
  };
  // A press counts as a tap the moment it lands, so tapping feels immediate. If it then moves past
  // SLOP it was a drag after all: whatever the tap changed is put back, and the drag starts from there.
  const SLOP = 5;
  const taps = new TapTempo();
  const digits = $('bpm');
  let fineTimer = 0;
  const showFine = (on: boolean) => {
    window.clearTimeout(fineTimer);
    fineTaps = on;
    if (on) fineTimer = window.setTimeout(() => { fineTaps = false; updatePanel(); }, 2000); // the run is over
  };
  const held = new Set<number>(); // the pointers pressing the knob
  let startX = 0, startY = 0, startU = 0, dragging = false, beforeTap = 0, lastTap = -1e9;
  knob.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    knob.setPointerCapture(e.pointerId);
    held.add(e.pointerId);
    startX = e.clientX;
    startY = e.clientY;
    dragging = false;
    beforeTap = exactTempo();
    history.begin();
    // The marks show on a first press, but don't flicker with every tap of a run.
    if (e.timeStamp - lastTap > 2000) hold(true);
    lastTap = e.timeStamp;
    const tapped = taps.tap(e.timeStamp);
    showFine(taps.fine);
    if (tapped !== null) {
      if (listening()) setTempo(clampBpm(taps.fine ? tapped : Math.round(tapped)));
      else setRatio(tempoPicked ? ratio.n : 1, tapped, !taps.fine); // the ratio showing stays: at ×4, a tap goes on lasting four threads
    }
    // Each tap is answered by a beat of the number, also the first two, which set nothing yet.
    for (const el of [knob, digits]) { el.classList.remove('tapped'); void el.offsetWidth; el.classList.add('tapped'); }
  });
  knob.addEventListener('pointermove', (e) => {
    if (!knob.hasPointerCapture(e.pointerId)) return;
    if (!dragging) {
      if (Math.hypot(e.clientX - startX, e.clientY - startY) <= SLOP) return;
      dragging = true;
      taps.reset();
      showFine(false);
      lastTap = -1e9;
      setTempo(beforeTap);
      startX = e.clientX; // from here, so the tempo doesn't jump
      startY = e.clientY;
      startU = Math.log(beforeTap);
      hold(true);
    }
    // Up and right both count as faster, so a drag along the top of the knob works too.
    const px = (startY - e.clientY) + (e.clientX - startX);
    change(toBpm(startU + px * LOG_PER_PX * (e.shiftKey ? 0.25 : 1)));
  });
  const done = () => { history.end(); hold(false); updatePanel(); };
  for (const up of ['pointerup', 'pointercancel'] as const) knob.addEventListener(up, (e) => { held.delete(e.pointerId); done(); });
  // Scroll: a mouse wheel notch is one BPM; a trackpad's many small scroll events add up smoothly.
  let wheelTimer = 0, wheelU = 0, wheeling = false;
  knob.addEventListener('wheel', (e) => {
    e.preventDefault();
    if (!wheeling) { history.begin(); wheeling = true; wheelU = Math.log(tempoReading()); hold(true); }
    const px = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
    const notch = Math.abs(px) >= 50; // a mouse wheel click
    const cur = tempoReading();
    if (notch) wheelU = Math.log(Math.round(cur) - Math.sign(px));
    else wheelU -= px * LOG_PER_PX * 0.5;
    change(toBpm(wheelU));
    window.clearTimeout(wheelTimer);
    wheelTimer = window.setTimeout(() => { wheeling = false; done(); }, 400);
  }, { passive: false });
  knob.addEventListener('keydown', (e) => {
    const step = e.key === 'ArrowUp' || e.key === 'ArrowRight' ? 1 : e.key === 'ArrowDown' || e.key === 'ArrowLeft' ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    e.stopPropagation();
    const b = tempoReading();
    setTempo(clampBpm(step > 0 ? Math.floor(b) + 1 : Math.ceil(b) - 1));
  });
  // Typing: the box opens empty, with the tempo shown faintly, so whatever is typed replaces it
  // and nothing is selected (on iPhone a selection brings up an edit bubble). Left empty, nothing changes.
  const input = $<HTMLInputElement>('bpm-input');
  const openInput = () => {
    input.value = '';
    input.placeholder = String(tempoReading());
    input.hidden = false;
    input.focus(); // straight from the tap, so a phone's keypad comes up
  };
  // Double-tap, the same with a finger or a mouse: two short presses close together in time and
  // place. A single tap does nothing, so tapping around never brings up a keyboard. Only on the
  // number: on the knob, taps are the beat.
  // It opens on the second tap's click, which comes after the browser has moved focus for the tap
  // and still counts as a tap, so a phone shows its keypad.
  const doubleTap = (el: HTMLElement) => {
    let downX = 0, downY = 0, downT = 0, lastT = -1e9, lastX = 0, lastY = 0, second = false;
    el.addEventListener('pointerdown', (e) => { downX = e.clientX; downY = e.clientY; downT = e.timeStamp; });
    el.addEventListener('pointerup', (e) => {
      second = false;
      if (Math.hypot(e.clientX - downX, e.clientY - downY) > 6 || e.timeStamp - downT > 400) { lastT = -1e9; return; }
      if (e.timeStamp - lastT < 400 && Math.hypot(e.clientX - lastX, e.clientY - lastY) < 30) { lastT = -1e9; second = true; }
      else { lastT = e.timeStamp; lastX = e.clientX; lastY = e.clientY; }
    });
    el.addEventListener('click', () => {
      // With Select, a tap picks the number for the ratio, and a tap on the picked number lets it go.
      if (selecting() && !tableOpen) { if (tempoPicked && !second) clearSelection(); else pickTempo(); }
      if (second) { second = false; openInput(); }
    });
  };
  doubleTap(document.querySelector<HTMLElement>('.bpm')!);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') input.blur();
    if (e.key === 'Escape') { input.value = ''; input.blur(); }
  });
  letGoTempo = () => {
    dragging = false;
    for (const id of held) if (knob.hasPointerCapture(id)) knob.releasePointerCapture(id);
    held.clear();
    taps.reset();
    showFine(false);
    window.clearTimeout(wheelTimer);
    wheeling = false;
    done();
    if (!input.hidden) { input.value = ''; input.blur(); }
  };
  input.addEventListener('blur', () => {
    const v = parseFloat(input.value);
    if (!Number.isNaN(v)) setTempo(clampBpm(toShow(v)), true);
    input.hidden = true;
  });
}

// ---------------------------------------------------------------- action bar

function button(label: string, onClick: () => void, opts: { disabled?: boolean; danger?: boolean } = {}) {
  const b = document.createElement('button');
  b.textContent = label;
  b.disabled = !!opts.disabled;
  if (opts.danger) b.className = 'danger';
  b.onclick = (e) => { e.stopPropagation(); onClick(); };
  return b;
}

function mixLine(tag: RowTag) {
  const m = levelOf(mixOf(items[cur]), tag);
  const line = document.createElement('div');
  line.className = 'mix-line';
  const name = document.createElement('span');
  name.className = 'mix-tag';
  name.textContent = tag;
  const fader = document.createElement('input');
  fader.type = 'range';
  fader.min = '-24'; fader.max = '12'; fader.step = '0.1';
  fader.value = String(m.db);
  fader.title = 'Level: drag, or arrow keys for 0.1 dB steps (double-click for 0 dB)';
  const val = document.createElement('span');
  val.className = 'mix-db';
  const show = (db: number) => (val.textContent = `${db > 0 ? '+' : ''}${db.toFixed(1)} dB`);
  show(m.db);
  const set = () => { setRowMix(tag, { db: +fader.value }); show(+fader.value); };
  fader.oninput = set;
  fader.ondblclick = () => { fader.value = '0'; set(); };
  const toggle = (label: string, key: 'mute' | 'solo', title: string) => {
    const b = button(label, () => { setRowMix(tag, { [key]: !levelOf(mixOf(items[cur]), tag)[key] }); b.classList.toggle('on', levelOf(mixOf(items[cur]), tag)[key]); });
    b.classList.add('mix-toggle');
    b.classList.toggle('on', m[key]);
    b.title = title;
    return b;
  };
  line.append(name, fader, val, toggle('M', 'mute', 'Mute'), toggle('S', 'solo', 'Solo'));
  return line;
}

/** The bar beside a selection, as it is for what is picked now; it fades in when it comes and out when it goes. */
function showActions() {
  const was = actions.hidden ? '' : actions.dataset.kind;
  const kind = view.groupSel ? 'groups' : view.stripSel !== null ? 'number' : view.rowSel ? 'rows' : '';
  if (was && !kind) fadeOut(actions);
  actions.dataset.kind = kind;
  drawActions();
  if (kind && was !== kind && !actions.hidden) fadeIn(actions, 0, 6);
}
function drawActions() {
  showRatio();
  actions.replaceChildren();
  actions.classList.remove('mix');
  const L = layout;
  if (view.groupSel) {
    const [a, b] = view.groupSel;
    const hint = document.createElement('span');
    hint.className = 'hint';
    hint.textContent = 'drag to move';
    actions.append(
      hint,
      ...(b > a ? [button('Merge', doMergeGroups)] : []),
      button('Duplicate', doDuplicate, { disabled: !canGrow(duplicateGroups(pattern(), a, b)) }),
      button('Delete', doDeleteGroups, { danger: true }),
    );
    const x = (L.xs[L.runs[a].start] + L.xs[L.runs[b].end - 1]) / 2;
    place(x, L.numTop - (lastPointer === "touch" ? 66 : 50)); // above the numbers: below the band is off-screen
  } else if (view.stripSel !== null) {
    // Touch: one number's actions as big buttons, instead of the fine targets made for a pointer.
    const ti = view.stripSel, p = pattern(), n = p.threads.length;
    // Like repeated clicks with a pointer: columns hold still while this menu is open, so the
    // number stays under the menu; they re-fit when it closes.
    // The menu itself holds still too, so + and – stay under the finger and repeated taps keep
    // adding (or deleting) as they do with a mouse. Only the split / merge button, on the right,
    // comes and goes. (neg2sode, 16 Dec 2026)
    const keep = (next: Pattern, sel: number | null) => {
      const w = touchColW, left = parseFloat(actions.style.left);
      applyStructure(next);
      view.stripSel = sel;
      touchColW = sel === null ? null : w;
      showActions();
      if (sel !== null && !actions.hidden) {
        const mw = actions.offsetWidth;
        actions.style.left = `${Math.max(8, Math.min(layout.width - mw - 8, left))}px`;
      }
    };
    const last = ti === n - 1;
    let joinWith: HTMLButtonElement | null = null;
    if (!last && isBoundary(p, ti + 1)) {
      // Merging keeps this group's colour, so the button wears it.
      joinWith = button('⋈ merge with next', () => keep(merge(p, ti + 1), ti));
      joinWith.classList.add('merge');
      joinWith.style.setProperty('--join', PALETTE[p.groups[p.threads[ti].group].colour].hex);
    }
    actions.append(
      // From the last number the new thread becomes the last one and is picked, so the menu
      // stays two buttons instead of growing a split under the next tap.
      button('+ thread', () => keep(insertAfter(p, ti), last ? ti + 1 : ti), { disabled: !roomForCell() }),
      button('– thread', () => keep(deleteCell(p, ti), n > 1 ? Math.min(ti, n - 2) : null), { danger: true, disabled: n <= 1 }),
      ...(last ? [] : [joinWith ?? button(`${SCISSORS} split after ${ti + 1}`, () => keep(split(p, ti + 1), ti))]),
    );
    place(L.xs[ti], L.numTop - 60);
  } else if (view.rowSel) {
    // Row actions: a fader per selected row, with mute and solo.
    actions.classList.add('mix');
    const [r0, r1] = view.rowSel;
    if (items[cur].mix) {
      // As the tempo reads "own": its bow is cut, so these faders are this fabric's alone.
      const own = document.createElement('small');
      own.className = 'mix-own';
      own.textContent = 'own levels';
      actions.append(own);
    }
    for (let ri = r0; ri <= r1; ri++) actions.append(mixLine(ROWS[ri]));
    actions.hidden = false;
    const w = actions.offsetWidth, h = actions.offsetHeight;
    const yTop = L.top + r0 * L.rowH, yBot = L.top + (r1 + 1) * L.rowH;
    const y = yBot + 6 + h <= L.numTop ? yBot + 6 : Math.max(4, yTop - h - 6);
    place(LABEL_W + 8 + w / 2, y);
  }
  // A free rectangle shows nothing next to it, on touch as with a mouse.
  actions.hidden = !actions.childElementCount;
}

function place(x: number, y: number) {
  actions.hidden = false;
  // Measured where it has the whole width (an absolute box is otherwise squeezed by wherever it
  // was last shown, which broke button words onto a second line only some of the time), and on
  // one line always: if it doesn't fit as it is, the buttons draw in a little. (neg2sode, 3 Dec 2026)
  actions.style.left = '0px';
  actions.classList.remove('tight');
  if (actions.offsetWidth > layout.width - 16) actions.classList.add('tight');
  const w = actions.offsetWidth;
  actions.style.left = `${Math.max(8, Math.min(layout.width - w - 8, x - w / 2))}px`;
  actions.style.top = `${Math.max(4, y)}px`;
}

function doMergeGroups() {
  if (!view.groupSel) return;
  const [a, b] = view.groupSel;
  history.apply(mergeGroups(pattern(), a, b));
  view.groupSel = [a, a];
  showActions();
}
function doDuplicate() {
  if (!view.groupSel) return;
  const [a, b] = view.groupSel;
  const next = duplicateGroups(pattern(), a, b);
  if (!canGrow(next)) return;
  history.apply(next);
  showActions();
}
function doDeleteGroups() {
  if (!view.groupSel) return;
  applyStructure(deleteGroups(pattern(), ...view.groupSel));
}
/** Clear notes in the selection, or everywhere if nothing is selected. Groups stay. */
function doClearRect() {
  replay($('clear'), 'swept');
  // Inside a region: its notes go, its fibres stay.
  if (fibre) return history.apply(clearRect(pattern(), fibre.region));
  // At thread level everything in the area goes, and emptied regions become plain cells again.
  const area = selRect() ?? { t0: 0, t1: pattern().threads.length - 1, r0: 0, r1: ROWS.length - 1 };
  history.apply(zoomRect(clearRect(pattern(), area), area, 1));
  guideHeard('cleared');
}
// Copy and Paste, by button or ⌘C / ⌘V: the same for both. (neg2sode, 2 Jan 2027: in the toolbar after
// user interviews, as repeating a part is at the heart of how people make music.)
/** Off inside a region, as Select is; Paste also until something has been copied. */
function updateCopyPaste() {
  const off = tableOpen || (!!fibre && zoomGoal === 1);
  $<HTMLButtonElement>('copy').disabled = off;
  $<HTMLButtonElement>('paste').disabled = off || !copied;
}
/** Copy the selection, or the whole fabric if nothing is selected. Picked groups are copied as groups
 * (length and colour too), picked rows with their levels. */
function doCopy() {
  if (fibre || tableOpen) return;
  const r = selRect(), p = pattern(), it = items[cur];
  let said = 'Selection copied.';
  if (!r) {
    copied = { kind: 'whole', whole: structuredClone(p), own: ownOf(it) };
    said = 'Whole fabric copied.';
  } else {
    copied = { kind: 'cells', cells: copyRect(p, r), from: { ...r } };
    if (view.groupSel) {
      const [a, b] = view.groupSel;
      copied.groups = copyGroups(p, a, b);
      said = b > a ? `${b - a + 1} groups copied.` : 'Group copied.';
    } else if (view.rowSel) {
      copied.levels = ROWS.slice(r.r0, r.r1 + 1).map((t) => levelOf(mixOf(it), t));
      said = r.r1 > r.r0 ? 'Rows copied, with their levels.' : 'Row copied, with its level.';
    }
  }
  updateCopyPaste();
  replay($('copy'), 'nudged');
  toast(said, 2000, true);
}
/** What each kind of copy does when pasted:
 *  - a whole fabric takes the place of the open one, whatever is selected, and is tied or cut as the copied
 *    one was: cut, it brings its own tempo and levels;
 *  - groups take the place of the picked groups, or with nothing selected are added at the front;
 *  - rows onto picked rows bring their levels, then their notes, as two steps: one undo keeps the levels;
 *  - anything else is notes, landing at the selection's top left. What the selection leaves open stays as
 *    it was copied: in picked groups the rows, in picked rows the threads, and with nothing selected both. */
function doPaste() {
  if (fibre || tableOpen || !copied) return;
  history.end();
  const before = history.current, it = items[cur];
  let said = '', sorry = '';
  if (copied.kind === 'whole') {
    const now = ownOf(it), own = copied.own;
    const strung = now && own ? now.bpm === own.bpm && sameMix(now.mix, own.mix) : now === own;
    const next = { ...structuredClone(copied.whole), bpm: before.bpm };
    const noted = JSON.stringify(next) !== JSON.stringify(before);
    if (!strung || (noted && it.before)) {
      // Its string, and what it had of its own before it was tied, belonged to the fabric that was here.
      let other = { own, before: undefined as Own | undefined };
      const swap = () => { const was = { own: ownOf(it), before: it.before }; it.before = other.before; setString(it, other.own); other = was; };
      history.apply(next, swap);
      swap();
    } else if (noted) history.apply(next);
    else sorry = 'This is already the fabric you copied. Go to another one, then Paste.';
    if (!sorry) clearSelection();
  } else if (copied.groups && (view.groupSel || !selRect())) {
    const at = view.groupSel ?? undefined, next = pasteGroups(before, copied.groups, at);
    const size = copied.groups.reduce((n, g) => n + g.lanes.length, 0), rs = runs(before);
    const full = before.threads.length + size - (at ? rs[at[1]].end - rs[at[0]].start : 0) > MAX_THREADS;
    if (full || !canGrow(next)) sorry = 'There\u2019s no room for it on this screen. Take some threads out first, then Paste.';
    else if (next === before) sorry = 'It\u2019s already here. Select another group, or nothing to add it at the front, then Paste.';
    else {
      history.apply(next);
      clearSelection();
      if (at) { view.groupSel = [at[0], at[0] + copied.groups.length - 1]; showActions(); } // what was pasted stays picked
    }
  } else {
    const r = selRect(), { cells, from, levels } = copied;
    const r0 = r && !view.groupSel ? r.r0 : from.r0;
    let levelled = false;
    if (levels && view.rowSel) {
      let other: Mix = Object.fromEntries(levels.flatMap((l, i) => (ROWS[r0 + i] ? [[ROWS[r0 + i], l]] : [])));
      // Swap these rows' levels for what they were (on undo) or became (on redo).
      const swap = () => { const was = mixOf(it), put = other; other = Object.fromEntries((Object.keys(put) as RowTag[]).map((t) => [t, levelOf(was, t)])); setLevels(it, put); };
      if (!sameMix({ ...mixOf(it), ...other }, mixOf(it))) {
        levelled = true;
        history.apply({ ...before }, swap); // the same notes, as a step of its own
        swap();
      }
    }
    const t0 = r && !view.rowSel ? r.t0 : from.t0, here = history.current, next = pasteClip(here, cells, t0, r0);
    const noted = JSON.stringify(next) !== JSON.stringify(here);
    if (noted) history.apply(next);
    if (noted && !view.rowSel) {
      // What was pasted is picked where it landed, so it can be dragged on from there.
      clearSelection();
      view.rect = { t0, t1: Math.min(here.threads.length, t0 + cells[0].length) - 1, r0, r1: Math.min(ROWS.length, r0 + cells.length) - 1 };
    }
    if (levelled && noted) said = 'Levels and notes pasted. Undo once to keep just the levels.';
    if (!levelled && !noted) sorry = 'It\u2019s already here. Select where it should go, then Paste.';
    showActions(); // the faders, if they show
  }
  if (sorry) { toast(sorry, 4000, true); return; }
  if (said) toast(said, 4000, true);
  replay($('paste'), 'nudged');
}
$('copy').onclick = doCopy;
$('paste').onclick = doPaste;

// ---------------------------------------------------------------- fabrics: the table

const table = $('table'), cards = $('cards');
let tableOpen = false; // out on the table of fabrics
let tableBusy = false; // the view is on its way out or back in
let tableSel = -1; // the picked fabric, or -1 for none (with several picked: the last one clicked)
// On a computer more than one fabric can be picked: Cmd-click (Ctrl elsewhere) adds or takes
// away one, Shift-click picks every fabric between, and a box dragged over the bare table picks
// what it touches. Dragging any picked fabric carries them all: to a new place, into the drawer
// (a copy of each) or onto the bin. (neg2sode, 3 Dec 2026)
let picks = new Set<number>(); // ids of the picked fabrics; tableSel's is always among them
/** Pick just fabric i (or nothing, with -1). */
function pickOnly(i: number) {
  tableSel = items[i] ? i : -1;
  picks = new Set(tableSel >= 0 ? [items[tableSel].id] : []);
}
const pickedItems = () => items.filter((it) => picks.has(it.id));
let sliding = false;
const still = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const DIVE = { duration: 520, easing: 'cubic-bezier(.65,0,.35,1)' };

/** Open fabric i among the threads. Playing cuts to it, unless the music is to be left alone. */
function switchTo(i: number, leaveMusic = false) {
  cur = Math.max(0, Math.min(items.length - 1, i));
  history = items[cur].history;
  clearSelection();
  renderer.reset();
  view.playheadId = null;
  view.hover = { kind: 'none' };
  view.hoverRegion = null;
  if (scheduler.playing && playId !== items[cur].id && !leaveMusic) {
    scheduler.stop();
    playId = items[cur].id;
    scheduler.start();
  }
  playId = scheduler.playing ? playId : items[cur].id;
  updateLevel();
  save();
}

// On the table a fabric is drawn as plain cloth: strings, fibres, beads and group colours,
// nothing else. Its width is its length in time, so a thread is as wide in one fabric as in the next
// (at the same tempo), and the shuttle crosses every fabric at one steady speed.
const CLOTH_H = 150, CLOTH_BAND = 5;
const clothPad = (cw: number) => Math.min(4, cw * 0.3); // how far inside its cell a string sits

function drawCloth(cv: HTMLCanvasElement, p: Pattern, w: number, h = CLOTH_H) {
  const dpr = window.devicePixelRatio || 1;
  cv.width = Math.round(w * dpr);
  cv.height = Math.round(h * dpr);
  const ctx = cv.getContext('2d')!;
  ctx.scale(dpr, dpr);
  const n = p.threads.length, cw = w / n, rh = (h - CLOTH_BAND) / ROWS.length, pad = clothPad(cw);
  ctx.fillStyle = '#1f1f1f';
  ctx.fillRect(0, 0, w, h);
  for (const r of runs(p)) {
    const hex = PALETTE[r.colour].hex, x0 = r.start * cw, x1 = r.end * cw;
    ctx.fillStyle = hex;
    ctx.globalAlpha = 0.07;
    ctx.fillRect(x0, 0, x1 - x0, h - CLOTH_BAND);
    ctx.globalAlpha = 0.85;
    ctx.fillRect(x0 + 0.5, h - CLOTH_BAND + 1, x1 - x0 - 1, CLOTH_BAND - 1);
  }
  // Split cells: the soft patch and fine strings they have in the grid, notes or not. Where the
  // cloth is so small that the fibres would run together, they grow fainter.
  p.threads.forEach((t, i) => {
    ctx.fillStyle = PALETTE[p.groups[t.group].colour].hex;
    ROWS.forEach((row, ri) => {
      const z = t.lanes[row]?.zoom ?? 1;
      if (z < 2) return;
      ctx.globalAlpha = 0.12;
      ctx.fillRect(i * cw, ri * rh + 0.5, cw, rh - 1);
      ctx.globalAlpha = 0.5 * Math.min(1, cw / z / 3);
      for (let k = 1; k < z; k++) ctx.fillRect(i * cw + pad + (k * cw) / z - 0.375, (ri + 0.14) * rh, 0.75, rh * 0.72);
    });
  });
  const rMax = Math.max(1.2, Math.min(3.8, cw * 0.42, rh * 0.48));
  p.threads.forEach((t, i) => {
    const hex = PALETTE[p.groups[t.group].colour].hex, x = i * cw + pad;
    ctx.fillStyle = hex;
    ctx.globalAlpha = 0.55;
    ctx.fillRect(Math.round(x) - 0.5, 0, 1, h - CLOTH_BAND);
    ctx.globalAlpha = 1;
    ROWS.forEach((row, ri) => {
      const lane = t.lanes[row];
      lane?.slots.forEach((hit, k) => {
        if (!hit) return;
        ctx.beginPath();
        ctx.arc(x + (k * cw) / lane.zoom, (ri + 0.5) * rh, rMax * (0.45 + 0.55 * hit.v) * (lane.zoom > 1 ? 0.75 : 1), 0, Math.PI * 2);
        ctx.fill();
      });
    });
  });
}

const cardEls = () => [...cards.querySelectorAll<HTMLElement>('.card:not(.carried)')];
const lengthOf = (it: Item) => `${(it.history.current.threads.length * threadSeconds(bpmOf(it))).toFixed(2)} s`;

function markPlaying() {
  cardEls().forEach((c, i) => c.classList.toggle('playing', scheduler.playing && items[i]?.id === playId));
  if (!scheduler.playing) {
    // Stopped: the shuttle fades out where it was and fades in again where it rests.
    if (shuttleAt && lastShuttle && tableOpen) stopFade = { ...lastShuttle, t0: performance.now(), pps: pxPerSecond() };
    shuttleAt = null;
    cameFrom = null;
  }
}

// The shuttle. Out on the table, playing is a shuttle carried along the strand over each line of
// fabrics, left to right, trailing its thread. It rests where playing will start (drag it to
// choose), follows the real playhead, and never jumps: at the end of a line it runs on to the
// right edge and fades, while the next one is already gliding in from the left edge of the line
// below, arriving at that line's first fabric exactly on time.
let playStart: { id: number; index: number } | null = null; // where the shuttle rests
let shuttleAt: { id: number; index: number; time: number } | null = null; // the playhead: fabric, thread, when it began
let cameFrom: { id: number; time: number } | null = null; // the fabric just left, and when
let shuttleDrag = false;
let lastShuttle: { x: number; g: { y: number; h: number } } | null = null; // where the moving shuttle was last drawn
let stopFade: { x: number; g: { y: number; h: number }; t0: number; pps: number } | null = null;
const shuttles = [0, 1, 2].map(() => {
  const el = document.createElement('div');
  el.className = 'shuttle';
  el.innerHTML = '<i></i>';
  return el;
});

function startPlace() {
  const it = items.find((x) => x.id === playStart?.id) ?? items[0];
  const index = it.id === playStart?.id ? Math.min(playStart.index, it.history.current.threads.length - 1) : 0;
  return { it, index };
}

/** Where fabric i's cloth sits on the table. */
function clothAt(i: number) {
  const card = cardEls()[i], pic = card.querySelector<HTMLElement>('.card-pic')!, n = items[i].history.current.threads.length;
  const cw = pic.offsetWidth / n;
  const by = growShift.get(card), left = card.offsetLeft + (by?.x ?? 0); // still growing: where it is drawn now, so the shuttle rides along
  return { left, right: left + pic.offsetWidth, y: card.offsetTop + pic.offsetTop + (by?.y ?? 0), h: pic.offsetHeight, cw, pad: clothPad(cw), n };
}

function showShuttle(k: number, x: number, g: { y: number; h: number }, opacity: number, onCloth: boolean, trail: boolean) {
  const el = shuttles[k];
  if (!el.isConnected) cards.append(el);
  el.style.transform = `translate(${x}px, ${g.y}px)`;
  el.style.height = `${g.h}px`;
  el.style.opacity = String(opacity);
  el.classList.toggle('line', onCloth);
  el.classList.toggle('trail', trail);
  el.classList.toggle('rest', k === 0); // the leading shuttle can always be picked up
}
const hideShuttle = (k: number) => shuttles[k].remove();

/** The moments that have just come up. The shuttle's place is kept from them in every view. */
function hear() {
  const fired = scheduler.due();
  for (const f of fired) {
    const index = f.start ? f.of.threads.findIndex((t) => t.id === f.threadId) : -1;
    if (index < 0) continue;
    if (shuttleAt && (shuttleAt.id !== f.fabric || index < shuttleAt.index)) cameFrom = { id: shuttleAt.id, time: f.time };
    if (shuttleAt?.id === items[cur].id && f.fabric !== shuttleAt.id) followDue = true;
    shuttleAt = { id: f.fabric, index, time: f.time };
  }
  return fired;
}

// Inside a fabric while the whole table plays: when the music runs off the end of the fabric in
// view, the view always slides on with it, whatever is going on; to stay and edit, press Stop.
// (neg2sode, 1 Jan 2027; before, it waited for anyone in the middle of something, and staying
// sometimes and moving on other times broke the flow.)
let followDue = false;
function followMusic() {
  if (!followDue || tableBusy || sliding) return; // on the way in, or still sliding: right after
  followDue = false;
  const to = items.findIndex((it) => it.id === shuttleAt?.id);
  if (!touring || !scheduler.playing || to < 0 || to === cur) return;
  letGo(to);
  slideTo(to, true);
}
/** Finish whatever is going on in the fabric in view before the view leaves it for fabric `to`, so
 * nothing half done carries over: what is drawn so far stays (one undo step), groups being dragged
 * go back, and a region is left. (Picks are let go in switchTo.) */
function letGo(to: number) {
  if (gesture?.kind === 'draw') window.clearTimeout(gesture.timer);
  gesture = null;
  view.hold = null;
  history.end();
  stripAnchor = endAnchor = null;
  view.endAdds = null;
  fibre = null;
  zoomU = zoomGoal = 0;
  const q = $<HTMLDialogElement>('ask');
  if (q.open && q.classList.contains('here')) q.close('no');
  closeNew();
  // The table's tempo is the same in the next fabric, so a hand on the knob can carry on; not where
  // either has a tempo of its own.
  if (items[cur].bpm !== null || items[to].bpm !== null) letGoTempo();
}

function moveShuttle() {
  hear();
  followDue = false; // out on the table everything is in view
  if (!cardEls().length) return;
  const i = shuttleAt ? items.findIndex((it) => it.id === shuttleAt!.id) : -1;
  if (!scheduler.playing || !shuttleAt || i < 0 || shuttleDrag) {
    // At rest: waiting at the place playing will start from.
    const { it, index } = startPlace(), g = clothAt(items.indexOf(it));
    // Stopped a moment ago: it glides on and fades over a short run, just as it does at the
    // end of a line, while the resting one fades in.
    const ran = stopFade ? ((performance.now() - stopFade.t0) / 1000) * stopFade.pps : 0;
    const f = stopFade ? Math.min(1, ran / 24) : 1;
    showShuttle(0, g.left + g.pad + index * g.cw, g, f, true, false);
    hideShuttle(1);
    if (stopFade && f < 1) showShuttle(2, stopFade.x + ran, stopFade.g, 1 - f, false, true);
    else { hideShuttle(2); stopFade = null; }
    return;
  }
  const now = engine.ctx.currentTime, pps = pxPerSecond(), edge = 14, far = cards.clientWidth - 14;
  const g = clothAt(i), sec = threadSeconds(bpmOf(items[i]));
  const into = Math.max(0, Math.min(1, (now - shuttleAt.time) / sec));
  lastShuttle = { x: g.left + g.pad + (shuttleAt.index + into) * g.cw, g };
  showShuttle(0, lastShuttle.x, g, 1, true, true);
  // The next fabric, when it is not simply the neighbour on the right: its shuttle comes in
  // from the left edge, timed to reach the fabric's first thread as this one finishes.
  const j = (i + 1) % items.length, gj = clothAt(j);
  const x = gj.left + gj.pad - (g.n - shuttleAt.index - into) * sec * pps;
  if (!(j === i + 1 && gj.y === g.y) && x >= edge) showShuttle(1, x, gj, Math.min(1, (x - edge) / 24), false, true);
  else hideShuttle(1);
  // The fabric just left, likewise: its shuttle runs on to the right edge and fades.
  const k = cameFrom ? items.findIndex((it) => it.id === cameFrom!.id) : -1;
  if (cameFrom && k >= 0) {
    const gk = clothAt(k), xo = gk.right + gk.pad + (now - cameFrom.time) * pps;
    // It fades out within a short run past the end of the cloth, however much room is left.
    const run = Math.min(24, far - gk.right - gk.pad), gone = xo - gk.right - gk.pad; // as quick as the fade-in
    if (!(i === k + 1 && gk.y === g.y) && gone < run) showShuttle(2, xo, gk, Math.max(0, 1 - gone / run), false, true);
    else { hideShuttle(2); if (gone >= run) cameFrom = null; }
  } else hideShuttle(2);
}

// Drag the shuttle along the strands to choose where playing starts (it snaps to a thread).
// Dragged while playing, it carries on from where it is let go.
{
  const head = shuttles[0];
  const place = (e: PointerEvent) => {
    const box = cards.getBoundingClientRect(), x = e.clientX - box.left, y = e.clientY - box.top;
    let best = 0, bestD = Infinity;
    items.forEach((_, i) => {
      const g = clothAt(i);
      const d = Math.abs(y - g.y) * 1000 + (x < g.left ? g.left - x : x > g.right ? x - g.right : 0); // the nearest line first, then the fabric
      if (d < bestD) { bestD = d; best = i; }
    });
    const g = clothAt(best);
    playStart = { id: items[best].id, index: Math.max(0, Math.min(g.n - 1, Math.round((x - g.left - g.pad) / g.cw))) };
  };
  head.addEventListener('pointerdown', (e) => { head.setPointerCapture(e.pointerId); shuttleDrag = true; place(e); e.stopPropagation(); });
  head.addEventListener('pointermove', (e) => { if (shuttleDrag) place(e); });
  const end = () => {
    if (!shuttleDrag) return;
    shuttleDrag = false;
    if (scheduler.playing) { togglePlay(); togglePlay(); } // carry on from the new place
  };
  head.addEventListener('pointerup', end);
  head.addEventListener('pointercancel', end);
  head.addEventListener('click', (e) => e.stopPropagation());
}

function pickCard(i: number) {
  pickOnly(Math.max(-1, Math.min(items.length - 1, i)));
  renderTable();
  if (tableSel >= 0) cardEls()[tableSel]?.scrollIntoView({ block: 'nearest' });
  updateLevel();
}
/** Cmd-click (range false): add fabric i to the picks, or take it away. Shift-click (range
 * true): pick every fabric from the last one clicked to i. */
function extendPick(i: number, range: boolean) {
  const id = items[i].id;
  shelfSel = -1;
  if (range && tableSel >= 0) {
    const a = Math.min(tableSel, i), b = Math.max(tableSel, i);
    picks = new Set(items.slice(a, b + 1).map((x) => x.id)); // the last one clicked stays where a range starts
  } else if (picks.has(id)) {
    picks.delete(id);
    if (items[tableSel]?.id === id) tableSel = items.findIndex((x) => picks.has(x.id));
  } else {
    picks.add(id);
    tableSel = i;
  }
  renderTable();
  updateLevel();
}
// A press on the bare table lets go of the picked fabrics (not just after a box was dragged, nor
// with Shift or Cmd held, which add to the picks as in Finder).
let lassoJust = false;
table.addEventListener('click', (e) => {
  if (lassoJust) { lassoJust = false; return; }
  if (e.shiftKey || e.metaKey || e.ctrlKey) return;
  if (!(e.target as HTMLElement).closest('.card, .shuttle, .stored') && (tableSel >= 0 || shelfSel >= 0)) { shelfSel = -1; pickCard(-1); }
});
// The box: dragged with the mouse over the bare table, like selecting cells in the grid. It picks
// every fabric whose cloth it touches (added to the picks with Shift or Cmd held), and fades away
// when let go, as in Finder. Touch drags on the bare table scroll it, as before.
let lasso: { x0: number; y0: number; base: Set<number>; el: HTMLElement | null } | null = null;
table.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || e.pointerType !== 'mouse' || tableBusy || !tableOpen) return;
  if ((e.target as HTMLElement).closest('.card, .shuttle, .stored, button, #drawer, #bin-wrap')) return;
  table.setPointerCapture(e.pointerId);
  lasso = { x0: e.clientX, y0: e.clientY + table.scrollTop, base: e.shiftKey || e.metaKey || e.ctrlKey ? new Set(picks) : new Set(), el: null };
});
table.addEventListener('pointermove', (e) => {
  if (!lasso || !table.hasPointerCapture(e.pointerId)) return;
  const y0 = lasso.y0 - table.scrollTop;
  if (!lasso.el && Math.hypot(e.clientX - lasso.x0, e.clientY - y0) < 5) return;
  if (!lasso.el) {
    lasso.el = document.createElement('div');
    lasso.el.className = 'lasso';
    document.body.append(lasso.el);
    shelfSel = -1;
  }
  const l = Math.min(lasso.x0, e.clientX), r = Math.max(lasso.x0, e.clientX), t = Math.min(y0, e.clientY), b = Math.max(y0, e.clientY);
  Object.assign(lasso.el.style, { left: `${l}px`, top: `${t}px`, width: `${r - l}px`, height: `${b - t}px` });
  picks = new Set(lasso.base);
  for (const c of cardEls()) {
    const pic = c.querySelector('.card-pic');
    if (!pic || !c.dataset.id) continue;
    const q = pic.getBoundingClientRect();
    if (q.left <= r && q.right >= l && q.top <= b && q.bottom >= t) picks.add(Number(c.dataset.id));
  }
  if (!picks.has(items[tableSel]?.id)) tableSel = items.findIndex((x) => picks.has(x.id));
  for (const c of cardEls()) if (c.dataset.id) c.classList.toggle('sel', picks.has(Number(c.dataset.id)));
});
const endLasso = () => {
  if (!lasso) return;
  const el = lasso.el;
  lasso = null;
  if (!el) return; // just a press: the click lets go of the picks
  lassoJust = true;
  window.setTimeout(() => { lassoJust = false; }, 0); // only the click this press makes
  el.classList.add('fading');
  window.setTimeout(() => el.remove(), 260);
  renderTable();
  updateLevel();
};
table.addEventListener('pointerup', endLasso);
table.addEventListener('pointercancel', endLasso);

// How wide a second of music is on the table. It depends on the window, not on the tempo, so turning the
// knob changes the length of every tied fabric and leaves the cut ones alone. At 72 BPM a whole number of
// 16-thread fabrics fills a line: two on a phone, about four on a laptop, more on a wider screen. Everything
// is smaller only if the longest fabric would not fit on a line; turned up again afterwards, the tempo
// then doesn't scale it back (heldScale) until the table is next opened, resized, or has other fabrics
// on it: speeding up must never make a cut fabric longer. (neg2sode, 2 Jan 2027)
const tableRoom = () => Math.max(200, table.clientWidth - 36 - 72);
const LINE_PX = 300; // about how wide one of those fabrics should be
let heldScale = Infinity, heldFor = '';
function pxPerSecond() {
  const room = tableRoom(), each = room / Math.max(2, Math.round(room / LINE_PX));
  const secs = items.map((it) => it.history.current.threads.length * threadSeconds(bpmOf(it)));
  const now = `${room} ${items.map((it) => `${it.id}:${it.history.current.threads.length}:${it.bpm}`).join()}`;
  if (now !== heldFor) { if (heldFor && tableOpen && !tableBusy) heldScale = Infinity; heldFor = now; }
  return Math.min(each / (16 * threadSeconds(DEFAULT_BPM)), room / Math.max(...secs), heldScale);
}
// Exactly its length in time, however short: the shuttle keeps one speed over every fabric.
const clothWidth = (it: Item, pps: number) => Math.max(6, Math.round(it.history.current.threads.length * threadSeconds(bpmOf(it)) * pps));

// When fabrics change places (moved, deleted, added), the table does not jump: each fabric slides
// from where it was to where it now is, and a number that rises (or settles) above a short fabric
// eases there. Set flipNext just before such a change; from: where a dropped fabric was let go.
let flipNext: { from?: { id: number; rect: DOMRect } } | null = null;
/** The fabric being carried about the table: its id, where it would land, the element it was
 * picked up by, and whether its stand-in shows faint (not over the drawer, where it is a copy). */
let carry: { id: number; ids: number[]; to: number; el: HTMLElement; faint: boolean } | null = null;
const flip = (from?: { id: number; rect: DOMRect }) => { flipNext = { from }; };

// A fabric tied to the table's tempo again takes the length it has there: the bow starts to tie,
// and a moment later its cloth eases out (or in) to its new length, and everything after it moves along, onto
// another line if need be. If it was the longest, the whole table's scale changes, and every cloth
// eases. The table may be drawn afresh at any moment meanwhile (a pick, a drag, the knob): the
// easing then goes on from what was on screen. (neg2sode, 29 Dec 2026)
const TIE_MS = 90, GROW_MS = 520, BOW_MS = 500; // BOW_MS: as .bow's transition in style.css
let tiedAt: { id: number; t: number } | null = null; // the bow being tied: it goes on springing when the table is drawn afresh
let growDue: number | null = null; // the fabric just tied, its new length not shown yet
let growTimer = 0;
let growth: { id: number; end: number; frame: number } | null = null; // the easing under way
const growShift = new WeakMap<HTMLElement, { x: number; y: number }>(); // how far a card is drawn from its place
type Was = Map<number, { x: number; y: number; w: number; lane: number }>;
const ADD = -1; // the "+" at the end, among the fabrics' ids
/** Leave the easing where it is. */
function stopGrowth() {
  window.clearTimeout(growTimer);
  if (growth) cancelAnimationFrame(growth.frame);
  growth = growDue = null;
}
function growSoon(id: number) {
  growDue = id;
  window.clearTimeout(growTimer);
  const go = () => {
    if (growDue === null) return; // shown already, by another drawing of the table
    if (!tableOpen || tableBusy) return stopGrowth();
    if (tablePressed) { growTimer = window.setTimeout(go, 100); return; } // drawing afresh would drop what is held
    renderTable();
  };
  growTimer = window.setTimeout(go, still() ? 0 : TIE_MS);
}
let tablePressed = false;
cards.addEventListener('pointerdown', () => { tablePressed = true; }, true);
for (const up of ['pointerup', 'pointercancel']) window.addEventListener(up, () => { tablePressed = false; }, true);

function renderTable() {
  const scroll = table.scrollTop;
  const moves = !still() && !tableBusy;
  const anim = moves ? flipNext : null;
  flipNext = null;
  const grow = moves && (growDue !== null || growth)
    ? { id: growDue ?? growth!.id, ms: growDue !== null ? GROW_MS : Math.max(1, growth!.end - performance.now()) } : null;
  stopGrowth();
  const was: Was = new Map(), oldThread = grow ? cards.querySelector<SVGElement>('.tempo-thread:not(.old)') : null;
  if (anim || grow) for (const c of cardEls()) {
    const pic = c.querySelector<HTMLElement>('.card-pic, .card-add')!, b = c.getBoundingClientRect();
    was.set(c.dataset.id ? Number(c.dataset.id) : ADD, { x: b.left, y: b.top + pic.offsetTop, w: pic.offsetWidth, lane: c.querySelector<HTMLElement>('.lane')?.offsetHeight ?? 0 });
  }
  // While a fabric is carried, the table is drawn as it will be if it is let go now: the carried
  // fabric's stand-in sits (faint) where it would land, numbered as it would be, and the others
  // have made room. The element it was picked up by stays (unseen), as the pointer is held by it.
  for (const c of [...cards.children]) if (c !== carry?.el) c.remove();
  let order = items.slice();
  if (carry) {
    // Several carried: they close up into one run, in their order, where they would land.
    const ids = carry.ids, rest = order.filter((x) => !ids.includes(x.id));
    rest.splice(carry.to, 0, ...order.filter((x) => ids.includes(x.id)));
    order = rest;
  }
  const pps = pxPerSecond(), h = CLOTH_H;
  let prevW = Infinity, prevHigh = false;
  order.forEach((it, i) => {
    const card = document.createElement('div');
    const standIn = !!carry?.ids.includes(it.id);
    card.className = `card${picks.has(it.id) ? ' sel' : ''}${it.bpm !== null ? ' cut' : ''}${standIn ? ` stand-in${carry!.faint ? ' dragging' : ''}` : ''}`;
    card.dataset.i = String(i);
    card.dataset.id = String(it.id);
    const w = clothWidth(it, pps);
    card.style.width = `${w}px`;
    // The number hangs straight above the fabric's first thread, where the shuttle waits to
    // play it from the start. After a very short fabric the next number sits higher, so the
    // two never touch.
    const x0 = clothPad(w / it.history.current.threads.length);
    const high = prevW < 30 && !prevHigh, laneH = high ? 96 : 68, H = laneH - 26;
    prevW = w;
    prevHigh = high;
    const lane = document.createElement('div');
    lane.className = 'lane';
    lane.style.height = `${laneH}px`;
    const n = document.createElement('button');
    n.className = 'card-n';
    n.style.left = `${x0 - 13}px`;
    n.textContent = String(i + 1);
    // The tie from the number down to the table's tempo thread, with a bow in it, clear of both
    // the number and the shuttle. Cut the bow and the fabric keeps a tempo of its own: the tie lets
    // go of the table's thread and hangs loose from the number. Tie it again and it follows the table's.
    const c = H - 28; // the bow's height on the tie
    const art = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    art.setAttribute('class', 'tie-art');
    art.setAttribute('width', '32');
    art.setAttribute('height', String(H));
    art.style.left = `${x0 - 16}px`;
    art.innerHTML = `<path class="tie-up" d="M16 0 V${c - 3}"/>`
      + `<path class="tie-down" d="M16 ${c + 3} V${H}"/>`
      + `<g class="bow" style="transform-origin:16px ${c}px"><path d="M16 ${c} C7 ${c - 9} 2 ${c + 2} 16 ${c} C30 ${c + 2} 25 ${c - 9} 16 ${c}"/><circle cx="16" cy="${c}" r="2.2"/></g>`;
    const tie = document.createElement('button');
    tie.className = 'tie';
    tie.style.left = `${x0 - 13}px`;
    tie.style.top = `${26 + c - 10}px`;
    tie.style.setProperty('--above', `${-(26 + c - 10) - 16}px`); // for the mark, when there is no room beside the bow
    if (w < 44) card.classList.add('narrow');
    const picked = i === tableSel && picks.size < 2; // the bow is cut or tied one fabric at a time
    const label = () => {
      tie.title = !picked ? "A bow in the tie to the table's tempo and levels. Pick the fabric's number to cut or tie it"
        : it.bpm === null ? (it.before ? `Cut: back to its own tempo (${toShow(it.before.bpm)} BPM) and levels` : 'Cut: this fabric keeps a tempo and row levels of its own (set them inside)') : `Tie: follow the table's tempo and levels again (its own tempo is ${toShow(it.bpm)} BPM)`;
      tie.dataset.mark = it.bpm === null ? SCISSORS : '⋈';
      n.title = `Fabric ${i + 1}, ${lengthOf(it)}${it.bpm !== null ? `, own tempo ${toShow(it.bpm)} BPM` : ''}. Tap to pick; drag to move it, onto the drawer for a copy, or onto the bin`;
    };
    label();
    // With the number picked, a press on the bow cuts (or ties) it. Otherwise the bow is just
    // there to be played with: pull it sideways and let go, and it springs back like a string.
    const up = art.querySelector<SVGPathElement>('.tie-up')!, down = art.querySelector<SVGPathElement>('.tie-down')!, bow = art.querySelector<SVGGElement>('.bow')!;
    let spring = 0;
    const pull = (dx: number) => {
      up.setAttribute('d', `M16 0 L${16 + dx} ${c - 3}`);
      down.setAttribute('d', `M${16 + dx} ${c + 3} L16 ${H}`);
      bow.style.transition = dx ? 'none' : '';
      bow.style.transform = dx ? `translateX(${dx}px)` : '';
    };
    const letGo = (from: number) => {
      cancelAnimationFrame(spring);
      const t0 = performance.now();
      const step = () => {
        const t = (performance.now() - t0) / 1000;
        if (t > 0.8 || still()) return pull(0);
        pull(from * Math.exp(-t / 0.16) * Math.cos(2 * Math.PI * 6 * t));
        spring = requestAnimationFrame(step);
      };
      step();
    };
    /** The tie let go of the table's thread by k (0 tied, 1 hanging free from the number in a soft
     * wave, its end clear of the shuttle), and swung sideways by sway px at its end. */
    const hang = (k: number, sway = 0) => {
      const e = c - 3 + (H - 11 - (c - 3)) * k, x = (wave: number, part: number) => (16 + wave * k + sway * part).toFixed(2), y = (part: number) => (e * part).toFixed(2);
      up.setAttribute('d', `M16 0 C16 ${y(0.16)} ${x(3, 0.1)} ${y(0.26)} ${x(3, 0.25)} ${y(0.42)} C${x(3, 0.45)} ${y(0.62)} ${x(-3, 0.6)} ${y(0.68)} ${x(-2.5, 1)} ${y(1)}`);
      down.setAttribute('d', `M16 ${c + 3 + (H - c - 3) * k} V${H}`);
    };
    const rest = () => { cancelAnimationFrame(spring); if (it.bpm === null) pull(0); else hang(1); };
    /** Cut: the tie drops and swings until it hangs still. Tied: it is drawn up straight again. */
    const swing = (t0 = performance.now()) => {
      cancelAnimationFrame(spring);
      const cut = it.bpm !== null;
      const step = () => {
        const t = (performance.now() - t0) / 1000;
        if (t > (cut ? 1.4 : 0.25) || still()) return rest();
        const gone = 1 - (1 - Math.min(1, t / (cut ? 0.35 : 0.25))) ** 3;
        hang(cut ? gone : 1 - gone, cut ? 7 * Math.exp(-t / 0.3) * Math.sin(2 * Math.PI * 1.8 * t) : 0);
        spring = requestAnimationFrame(step);
      };
      step();
    };
    rest();
    if (tiedAt?.id === it.id && it.bpm === null && !still()) {
      const into = performance.now() - tiedAt.t;
      if (into < BOW_MS) {
        swing(tiedAt.t);
        bow.animate([{ transform: 'scale(0) rotate(40deg)', opacity: 0 }, { transform: 'scale(1) rotate(0deg)', opacity: 1 }], { duration: BOW_MS, easing: 'cubic-bezier(0.3, 1.9, 0.5, 1)' }).currentTime = into;
      }
    }
    let px = 0, pulled = 0, moved = false, touch = false, armed = 0;
    tie.addEventListener('pointerdown', (e) => { tie.setPointerCapture(e.pointerId); touch = e.pointerType === 'touch'; px = e.clientX; pulled = 0; moved = false; rest(); e.stopPropagation(); });
    tie.addEventListener('pointermove', (e) => {
      if (!tie.hasPointerCapture(e.pointerId) || it.bpm !== null) return;
      if (Math.abs(e.clientX - px) > 3) moved = true;
      pulled = Math.max(-13, Math.min(13, (e.clientX - px) * 0.7));
      if (moved) pull(pulled);
    });
    tie.addEventListener('pointerup', () => {
      if (moved) return letGo(pulled);
      if (!picked) { if (it.bpm === null) letGo(7); return; }
      if (touch && !tie.classList.contains('armed')) {
        // Touch has no hover: the first tap shows the mark, a second tap does it.
        tie.classList.add('armed');
        window.clearTimeout(armed);
        armed = window.setTimeout(() => tie.classList.remove('armed'), 3000);
        return;
      }
      tie.classList.remove('armed');
      // Cutting keeps the tempo and levels it had, so nothing moves: only the bow comes undone (or is tied).
      // If it had a tempo and levels of its own before it was tied, it gets them back.
      pull(0);
      const had = it.before;
      it.before = ownOf(it) ?? undefined;
      setString(it, it.bpm === null ? had ?? { bpm: projectBpm, mix } : null);
      card.classList.toggle('cut', it.bpm !== null);
      tiedAt = it.bpm === null ? { id: it.id, t: performance.now() } : null;
      swing();
      label();
      if (it.bpm === null || had || growDue !== null) growSoon(it.id);
    });
    tie.addEventListener('click', (e) => e.stopPropagation());
    lane.append(art, tie, n);
    const pic = document.createElement('canvas');
    pic.className = 'card-pic';
    pic.style.width = `${w}px`;
    pic.style.height = `${h}px`;
    pic.title = 'Tap to go in; drag to move it, onto the drawer for a copy, or onto the bin';
    card.append(lane, pic);
    if (!standIn) dragCard(card, i);
    cards.append(card);
    if (!grow) drawCloth(pic, it.history.current, w); // easing: growCards draws each once, at the width it starts from
  });
  // The working edge: where new cloth is made.
  const add = document.createElement('div');
  add.className = 'card add';
  add.style.width = `${Math.round(Math.min(tableRoom(), 16 * threadSeconds(projectBpm) * pps))}px`; // as wide as the fabric it makes: 16 threads at the table's tempo
  const plus = button('+', addFabric);
  plus.className = 'card-add';
  plus.title = 'A new fabric at the end: 4+4+4+4, to reshape as you like';
  plus.style.height = `${h}px`;
  add.append(plus);
  cards.append(add);
  drawThread();
  renderShelf();
  table.scrollTop = scroll;
  if (grow) growCards(grow, anim, was, oldThread, table.scrollTop - scroll);
  else if (anim) slideCards(anim, was);
  markPlaying();
  cards.classList.toggle('many', picks.size > 1);
  updatePanel();
}

/** Slide each fabric from where it was (measured by its cloth's top-left, so a number rising
 * above it does not move the cloth) to where it is; ease each number's lane to its new height.
 * A fabric that was let go from a drag starts where its carried copy was; a new one fades in. */
function slideCards(anim: { from?: { id: number; rect: DOMRect } }, was: Was) {
  const opts = { duration: 320, easing: 'cubic-bezier(0.3, 0.8, 0.3, 1)' };
  for (const c of cardEls()) {
    if (!c.dataset.id) continue;
    const id = Number(c.dataset.id), lane = c.querySelector<HTMLElement>('.lane')!, b = c.getBoundingClientRect();
    const old = anim.from?.id === id ? { x: anim.from.rect.left, y: anim.from.rect.top, lane: lane.offsetHeight } : was.get(id);
    if (!old) { c.animate([{ opacity: 0, transform: 'scale(0.96)' }, { opacity: 1, transform: 'none' }], opts); continue; }
    const dx = old.x - b.left, dy = old.y - (b.top + lane.offsetHeight);
    // The one let go lands over its neighbours, as it was carried, and not under the one after it
    // (level 2: over the cloths and bows, still under the tempo thread). Only while it slides.
    const over = anim.from?.id === id ? { zIndex: 2 } : {};
    if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) c.animate([{ transform: `translate(${dx}px, ${dy}px)`, ...over }, { transform: 'none', ...over }], opts);
    if (old.lane !== lane.offsetHeight) {
      // The lane grows or shrinks from the cloth up; the number rides on top of it.
      lane.animate([{ height: `${old.lane}px`, marginTop: `${lane.offsetHeight - old.lane}px` }, { height: `${lane.offsetHeight}px`, marginTop: '0px' }], opts);
    }
  }
}

/** Ease every cloth from the length and place it had on screen to its new ones. The cloth is drawn
 * anew at each width, so its threads spread apart (or draw together) and its beads stay round. */
function growCards(grow: { id: number; ms: number }, anim: { from?: { id: number; rect: DOMRect } } | null, was: Was, oldThread: SVGElement | null, scrolled: number) {
  const parts = cardEls().flatMap((card) => {
    const id = card.dataset.id ? Number(card.dataset.id) : ADD, it = items.find((x) => x.id === id);
    const pic = card.querySelector<HTMLElement>('.card-pic, .card-add')!, lane = card.querySelector<HTMLElement>('.lane');
    const b = card.getBoundingClientRect(), w = pic.offsetWidth, laneH = lane?.offsetHeight ?? 0;
    let old = was.get(id);
    if (!old) { card.animate([{ opacity: 0, transform: 'scale(0.96)' }, { opacity: 1, transform: 'none' }], { duration: 320 }); return []; }
    const dropped = anim?.from?.id === id;
    if (dropped) old = { ...old, x: anim!.from!.rect.left, y: anim!.from!.rect.top, lane: laneH };
    const dx = old.x - b.left, dy = old.y - (b.top + pic.offsetTop);
    if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5 && old.w === w && old.lane === laneH) return [];
    if (dropped) card.style.zIndex = '2'; // over its neighbours, as in slideCards
    return [{ card, it, pic, lane, dx, dy, w, laneH, old, top: b.top, drawn: false }];
  });
  const foot = window.innerHeight;
  // Out of sight a cloth is only stretched: a table of 99 fabrics stays quick.
  const inView = (q: (typeof parts)[number], y: number) => q.top + y < foot + 100 && q.top + y + q.card.offsetHeight > -100;
  for (const card of cardEls()) {
    const it = items.find((x) => String(x.id) === card.dataset.id), q = parts.find((x) => x.card === card), pic = card.querySelector<HTMLCanvasElement>('.card-pic');
    if (it && pic && (!q || q.old.w === q.w || !inView(q, q.dy))) drawCloth(pic, it.history.current, pic.offsetWidth);
  }
  if (!parts.length) return;
  // The tempo thread is drawn for the new lines; if they differ, the old ones melt into it.
  const thread = cards.querySelector<SVGElement>('.tempo-thread');
  if (oldThread && thread && oldThread.querySelector('path')?.getAttribute('d') !== thread.querySelector('path')?.getAttribute('d')) {
    oldThread.classList.add('old');
    oldThread.style.transform = `translateY(${scrolled}px)`;
    cards.prepend(oldThread);
    thread.animate([{ opacity: 0 }, { opacity: 1 }], { duration: grow.ms });
    void oldThread.animate([{ opacity: 1 }, { opacity: 0 }], { duration: grow.ms, fill: 'forwards' }).finished.then(() => oldThread.remove());
  }
  const at = table.scrollTop, me = { id: grow.id, end: performance.now() + grow.ms, frame: 0 };
  growth = me;
  let last = 0, gone = 0; // time is counted from the first frame shown, and a slow frame counts as a short one: no jumps
  const step = (now: number) => {
    if (last) gone += Math.min(34, now - last);
    last = now;
    me.end = performance.now() + grow.ms - gone;
    const t = Math.min(1, gone / grow.ms), far = (1 - t) ** 3; // how much of the way is left
    for (const part of parts) {
      const { card, it, pic, lane, dx, dy, w, laneH, old } = part;
      const x = dx * far, y = dy * far, wide = w + (old.w - w) * far;
      card.style.transform = t < 1 ? `translate(${x}px, ${y}px)` : '';
      if (t < 1) growShift.set(card, { x, y }); else { growShift.delete(card); card.style.zIndex = ''; }
      if (old.w !== w) {
        pic.style.width = it || t < 1 ? `${wide}px` : '';
        if (it) {
          const n = it.history.current.threads.length;
          if (inView(part, y) || part.drawn) { drawCloth(pic as HTMLCanvasElement, it.history.current, wide); part.drawn = true; }
          lane!.style.transform = t < 1 ? `translateX(${clothPad(wide / n) - clothPad(w / n)}px)` : ''; // the number stays above the first thread
        }
      }
      if (lane && old.lane !== laneH) {
        const tall = laneH + (old.lane - laneH) * far;
        lane.style.height = `${tall}px`;
        lane.style.marginTop = t < 1 ? `${laneH - tall}px` : '';
      }
    }
    if (t < 1) { me.frame = requestAnimationFrame(step); return; }
    growth = null;
    // It may have moved to a line out of sight: follow it there, unless the table was scrolled meanwhile.
    if (Math.abs(table.scrollTop - at) < 1 && !carry) cardEls().find((c) => c.dataset.id === String(me.id))?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  };
  step(0);
}

// ---------------------------------------------------------------- fabrics: the shelf

const shelfEl = $('shelf');
let shelfSel = -1; // the picked fabric on the shelf, or -1
const SHELF_H = 54;

/** Where a fabric dropped at this point would land among the cards, in reading order, and where to draw the mark. */
/** Where a card lies on screen once settled: its place in the layout, not where a slide is
 * drawing it this frame (so a choice is never made from a fabric still on its way). */
function settledRect(c: HTMLElement) {
  const box = cards.getBoundingClientRect(), left = box.left + c.offsetLeft, top = box.top + c.offsetTop;
  return { left, top, right: left + c.offsetWidth, bottom: top + c.offsetHeight, width: c.offsetWidth };
}
function dropPlace(clientX: number, clientY: number, skip?: HTMLElement) {
  const others = cardEls().filter((c) => c !== skip && !c.classList.contains('stand-in'));
  const before = (c: HTMLElement) => {
    const b = settledRect(c);
    return clientY > b.bottom || (clientY >= b.top && clientX > b.left + b.width / 2);
  };
  const real = others.filter((c) => !c.classList.contains('add'));
  const to = Math.min(real.filter(before).length, real.length);
  const at = real[to], mark = at ?? real[real.length - 1];
  const pic = mark?.querySelector<HTMLElement>('.card-pic');
  return { to, mark: mark && pic ? { left: mark.offsetLeft + (at ? 0 : mark.offsetWidth), top: mark.offsetTop + pic.offsetTop, height: pic.offsetHeight } : null };
}
// The shelf is a drawer above the toolbar, on the table only: shut, its edge with the handle
// shows (empty or not); pulled out, it sits above the toolbar.
const drawer = $('drawer');
let drawerTimer = 0;
function openDrawer(on: boolean, after = 0) {
  window.clearTimeout(drawerTimer);
  drawerTimer = window.setTimeout(() => drawer.classList.toggle('open', on), after);
}
// Open, the whole drawer takes a fabric; shut, its edge and handle do (with a little room below,
// as the edge is thin), so a fabric dragged to the top of the window goes in either way.
const overShelf = (clientY: number) => clientY < drawer.getBoundingClientRect().bottom + (drawer.classList.contains('open') ? 0 : 10);
/** Over the bin, with a little room around it. */
const overBin = (x: number, y: number) => {
  const b = $('bin-wrap').getBoundingClientRect(); // the circle's place, whether it has risen yet or not
  return tableOpen && Math.hypot(x - (b.left + b.width / 2), y - (b.top + b.height / 2)) < b.width / 2 + 16;
};
/** Where a carried fabric is: over the drawer, over the bin, or over the table. */
const dropTarget = (x: number, y: number) => (overShelf(y) ? 'drawer' : overBin(x, y) ? 'bin' : 'table');
/** Over the drawer or the bin, the carried copy shrinks towards the pointer, so what it is
 * going into stays in sight (on a phone a fabric is wider than the bin). */
function shrinkGhost(ghost: HTMLElement, x: number, y: number, small: boolean, size?: { w: number; h: number }) {
  const m = new DOMMatrix(ghost.style.transform); // just the move, set a moment ago
  ghost.style.transformOrigin = `${x - m.e}px ${y - m.f}px`;
  // A small token, whatever its size; the scale comes after the move, so it shrinks about the pointer.
  // Or, over the open drawer, exactly the size it will be in there, so it lands where it is seen.
  if (size) ghost.style.transform += ` scale(${size.w / ghost.offsetWidth}, ${size.h / ghost.offsetHeight})`;
  else if (small) ghost.style.transform += ` scale(${Math.min(0.3, 36 / ghost.offsetWidth)})`;
  ghost.style.opacity = small && !size ? '0.6' : '';
}
/** Something went into the shut drawer: it opens a crack and shuts, so you see it take it. */
function gulp() {
  if (drawer.classList.contains('open') || still()) return;
  drawer.classList.remove('gulp');
  void drawer.offsetWidth;
  drawer.classList.add('gulp');
  drawer.addEventListener('animationend', () => drawer.classList.remove('gulp'), { once: true });
}
// The drawer and the toolbar are one piece of furniture: scroll up over either to pull the
// drawer out above the toolbar (both stay in view), scroll down to push it back, or press its
// handle. It never moves by itself: picking a fabric up leaves it as it is, in or out.
const setDrawer = (on: boolean) => openDrawer(on);
for (const el of [drawer, $('panel')]) {
  el.addEventListener('wheel', (e) => {
    if (!tableOpen || Math.abs(e.deltaY) < 4 || (e.target as HTMLElement).closest('#knob, #shelf')) return;
    e.preventDefault();
    setDrawer(e.deltaY < 0);
  }, { passive: false });
}
// On a touchscreen: swipe down over the toolbar (or the drawer's edge) to pull the drawer out,
// swipe up to push it back.
{
  let swipe: { id: number; y: number } | null = null, swiped = 0;
  for (const el of [drawer, $('panel')]) {
    el.addEventListener('pointerdown', (e) => {
      if (e.pointerType !== 'touch' || !tableOpen || (e.target as HTMLElement).closest('#knob, #shelf')) return;
      swipe = { id: e.pointerId, y: e.clientY };
    });
  }
  window.addEventListener('pointermove', (e) => {
    if (!swipe || e.pointerId !== swipe.id || Math.abs(e.clientY - swipe.y) < 24) return;
    setDrawer(e.clientY > swipe.y);
    swipe = null;
    swiped = performance.now();
  });
  const end = (e: PointerEvent) => { if (swipe?.id === e.pointerId) swipe = null; if (swiped) swiped = performance.now(); };
  window.addEventListener('pointerup', end);
  window.addEventListener('pointercancel', end);
  // A swipe that began on a button is not a press of that button.
  document.addEventListener('click', (e) => {
    if (swiped && performance.now() - swiped < 350) { e.stopPropagation(); e.preventDefault(); }
    swiped = 0;
  }, true);
}
drawer.querySelector<HTMLElement>('.drawer-lip')!.onclick = () => setDrawer(!drawer.classList.contains('open'));

// The toolbar grows and shrinks smoothly whenever its height changes, whatever the cause (going
// out to the table or back, controls coming and going, rows wrapping as the window narrows).
// Its height follows what is in it, which CSS cannot animate, so: check it once a frame (after
// the frame's own drawing, before anything is shown) and animate each change from the old
// height to the new. A change during an animation is caught when it ends and animated from
// there. The grid below fills what is left each frame, so it follows along.
{
  const panel = $('panel');
  let shown = panel.offsetHeight, moving = false;
  const watch = () => {
    requestAnimationFrame(watch);
    if (moving) return;
    const h = panel.offsetHeight;
    if (h === shown) return;
    const from = shown;
    shown = h;
    if (matchMedia('(prefers-reduced-motion: reduce)').matches || document.hidden) return;
    moving = true;
    panel.style.overflow = 'hidden'; // a wrapped row shows only as the toolbar opens up to it
    const a = panel.animate([{ height: `${from}px` }, { height: `${h}px` }], { duration: 260, easing: 'cubic-bezier(0.3, 0.8, 0.3, 1)' });
    const done = () => { moving = false; panel.style.overflow = ''; };
    a.onfinish = done;
    a.oncancel = done;
  };
  window.setTimeout(() => requestAnimationFrame(watch)); // queued after the main frame, so it runs after it
}

// Inside, the drawer is a free surface, like a desktop in Finder: a fabric lies exactly where it
// was let go, anywhere in the drawer, and nothing else moves. Fabrics may overlap; the one moved
// last lies on top. One put in without a place (into the shut drawer, or from an old save) goes
// to the first free place, reading row by row.
const SHELF_DEPTH = 220, SHELF_EDGE = 14;
const storedW = (f: Pick<Stored, 'pattern' | 'bpm'>) => Math.max(26, Math.min(220, Math.round(f.pattern.threads.length * 5 * (DEFAULT_BPM / (f.bpm ?? projectBpm)))));
function freeSpot(w: number): { x: number; y: number } {
  const taken = shelf.fabrics.filter((f) => f.x !== undefined).map((f) => ({ x: f.x!, y: f.y!, w: storedW(f) }));
  const rows = [0, 1, 2].map((k) => SHELF_EDGE + k * (SHELF_H + 12));
  const right = Math.max(320, shelfEl.clientWidth - 22);
  for (const y of rows) {
    for (let x = 22; x + w <= right; x += 8) {
      if (!taken.some((r) => x < r.x + r.w + 10 && x + w + 10 > r.x && y < r.y + SHELF_H + 8 && y + SHELF_H + 8 > r.y)) return { x, y };
    }
  }
  return { x: Math.max(22, ...taken.map((r) => r.x + r.w + 10)), y: rows[0] }; // full: past the right-most
}
/** Where a rectangle on screen lies in the drawer, kept inside it. */
function inShelf(r: DOMRect): { x: number; y: number } {
  const b = shelfEl.getBoundingClientRect();
  return { x: Math.max(6, Math.round(r.left - b.left + shelfEl.scrollLeft)), y: Math.max(6, Math.min(SHELF_DEPTH - SHELF_H - 6, Math.round(r.top - b.top))) };
}

function renderShelf() {
  shelfEl.replaceChildren();
  let placed = false;
  for (const f of shelf.fabrics) if (f.x === undefined || f.y === undefined) { Object.assign(f, freeSpot(storedW(f))); placed = true; }
  if (placed) save();
  let far = 0;
  shelf.fabrics.forEach((f, i) => {
    const n = f.pattern.threads.length, w = storedW(f);
    const el = document.createElement('canvas');
    el.className = `stored${i === shelfSel ? ' sel' : ''}`;
    el.style.width = `${w}px`;
    el.style.height = `${SHELF_H}px`;
    el.style.left = `${f.x}px`;
    el.style.top = `${f.y}px`;
    far = Math.max(far, f.x! + w);
    el.title = `${n} thread${n === 1 ? '' : 's'}${f.bpm !== null ? `, own tempo ${toShow(f.bpm)} BPM` : ''}. Drag to move it about the drawer, down to the table for a copy, or onto the bin; tap to pick`;
    drawCloth(el, f.pattern, w, SHELF_H);
    dragStored(el, i);
    shelfEl.append(el);
  });
  // Room past the right-most, so it can be scrolled clear of the edge.
  const end = document.createElement('i');
  end.className = 'shelf-end';
  end.style.left = `${far + 22}px`;
  shelfEl.append(end);
}

/** Drag a stored fabric about the drawer (it lies where it is let go), down onto the table (a
 * copy lands where it is dropped) or onto the bin. A tap picks it. */
function dragStored(el: HTMLCanvasElement, i: number) {
  let x0 = 0, y0 = 0, moved = false, ghost: HTMLCanvasElement | null = null, to = -1, home: DOMRect | null = null, inside = false;
  const line = document.createElement('div');
  line.className = 'drop-line';
  let binned = false;
  el.addEventListener('pointerdown', (e) => { el.setPointerCapture(e.pointerId); x0 = e.clientX; y0 = e.clientY; moved = false; to = -1; binned = false; });
  el.addEventListener('pointermove', (e) => {
    if (!el.hasPointerCapture(e.pointerId)) return;
    if (Math.hypot(e.clientX - x0, e.clientY - y0) > 6) moved = true;
    if (!moved) return;
    if (!ghost) {
      document.body.classList.add('carrying');
      home = el.getBoundingClientRect();
      el.classList.add('dragging'); // like Finder: the one carried waits faint where it was
      ghost = document.createElement('canvas');
      ghost.className = 'stored ghost';
      ghost.width = el.width; ghost.height = el.height;
      ghost.style.width = el.style.width; ghost.style.height = el.style.height;
      ghost.getContext('2d')!.drawImage(el, 0, 0);
      document.body.append(ghost);
    }
    ghost.style.transform = `translate(${home!.left + e.clientX - x0}px, ${home!.top + e.clientY - y0}px)`; // held where it was gripped
    const where = dropTarget(e.clientX, e.clientY);
    inside = where === 'drawer';
    shrinkGhost(ghost, e.clientX, e.clientY, where === 'bin');
    binned = where === 'bin';
    binEl.classList.toggle('over', binned);
    if (where !== 'table') { to = -1; line.remove(); return; }
    const place = dropPlace(e.clientX, e.clientY);
    to = place.to;
    if (place.mark) {
      line.style.left = `${place.mark.left}px`;
      line.style.top = `${place.mark.top}px`;
      line.style.height = `${place.mark.height}px`;
      if (!line.isConnected) cards.append(line);
    }
  });
  const end = (e: PointerEvent) => {
    const landed = ghost?.getBoundingClientRect();
    if (binned && e.type === 'pointerup') sinkIntoBin(ghost);
    else ghost?.remove();
    ghost = null;
    line.remove();
    el.classList.remove('dragging');
    document.body.classList.remove('carrying');
    binEl.classList.remove('over');
    if (!moved) { shelfSel = shelfSel === i ? -1 : i; pickOnly(-1); renderTable(); updateLevel(); return; }
    if (e.type === 'pointercancel') return;
    if (binned) return binStored(shelf.fabrics[i]);
    if (inside && landed) {
      // Moved within the drawer: it lies where it was let go, on top of the others, and stays picked.
      const [f] = shelf.fabrics.splice(i, 1);
      Object.assign(f, inShelf(landed));
      shelf.fabrics.push(f);
      shelfSel = shelf.fabrics.length - 1;
      pickOnly(-1);
      save();
      renderTable();
      updateLevel();
      return;
    }
    if (to < 0 || items.length >= MAX_FABRICS) return;
    const f = shelf.fabrics[i], open = items[cur].id;
    const made = makeItem(structuredClone(f.pattern), f.bpm, f.mix);
    items.splice(to, 0, made);
    flip();
    cur = items.findIndex((x) => x.id === open);
    shelfSel = -1;
    save();
    pickCard(to);
  };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
}

/** Keep a copy of fabric i in the drawer: where it was let go (at), or else in the first free
 * place. The fabric stays on the table: the drawer copies both ways, in and out. (Until 24 Nov
 * 2026 it moved the fabric, and the last fabric could not go, which looked like the drawer not
 * working.) */
function storeFabric(i: number, at?: DOMRect) {
  const it = items[i];
  if (!it) return;
  const f: Stored = { pattern: structuredClone(it.history.current), bpm: it.bpm, ...(it.mix ? { mix: it.mix } : {}) };
  shelf.fabrics.push({ ...f, ...(at && drawer.classList.contains('open') ? inShelf(at) : freeSpot(storedW(f))) });
  save();
  pickCard(i);
}
/** Copies of several fabrics into the drawer: let go in the open drawer, they lie in a row from
 * where they were let go; into the shut drawer, each goes to the first free place. They stay picked. */
function storeFabrics(ids: number[], at?: DOMRect) {
  let spot = at && drawer.classList.contains('open') ? inShelf(at) : null;
  for (const it of items.filter((x) => ids.includes(x.id))) {
    const f: Stored = { pattern: structuredClone(it.history.current), bpm: it.bpm, ...(it.mix ? { mix: it.mix } : {}) };
    const w = storedW(f);
    shelf.fabrics.push({ ...f, ...(spot ?? freeSpot(w)) });
    if (spot) spot = { x: spot.x + w + 10, y: spot.y };
  }
  save();
  renderTable();
}

/** Take a stored fabric out of the drawer (into the bin). */
function deleteStored(i: number) {
  if (!shelf.fabrics[i]) return;
  shelf.fabrics.splice(i, 1);
  shelfSel = -1;
  save();
  renderTable();
  updateLevel();
}

/** The tempo thread: one strand comes down from the tempo knob along the left edge, and from
 * it a thread runs along each line of fabrics, right across to the far edge. */
function drawThread() {
  const els = cardEls().filter((c) => !c.classList.contains('add'));
  if (!els.length) return;
  const ys = [...new Set(els.map((c) => c.offsetTop + c.querySelector<HTMLElement>('.card-pic')!.offsetTop))]; // along the top edge of the cloth
  const box = cards.getBoundingClientRect(), knob = $('knob').getBoundingClientRect();
  const x = 14, right = cards.clientWidth - 14, top = -24; // from under the shelf, below the knob
  const kx = Math.max(x + 24, knob.left + knob.width / 2 - box.left), r = 10, last = ys[ys.length - 1];
  // Straight down from the knob onto the first line's thread; that thread turns down the left
  // edge and round into the last line, and the lines between branch off the edge.
  let d = `M ${kx} ${top} V ${ys[0]} M ${right} ${ys[0]} H ${x + (ys.length > 1 ? r : 0)}`;
  if (ys.length > 1) d += ` q ${-r} 0 ${-r} ${r} V ${last - r} q 0 ${r} ${r} ${r} H ${right}`;
  for (const y of ys.slice(1, -1)) d += ` M ${x} ${y} H ${right}`;
  threadGeo = { x, right, kx, top, ys };
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'tempo-thread');
  svg.setAttribute('width', String(cards.scrollWidth));
  svg.setAttribute('height', String(cards.scrollHeight));
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', d);
  svg.append(path);
  cards.prepend(svg);
}
let threadGeo: { x: number; right: number; kx: number; top: number; ys: number[] } | null = null;

/** When playing starts, a pulse runs out from the knob along every strand and down each tie
 * into the fabrics' numbers: the tempo reaching them. A fabric whose tie is cut gets none. */
function pulseThread() {
  const svg = cards.querySelector('.tempo-thread');
  if (!svg || !threadGeo || still()) return;
  const { x, right, kx, top, ys } = threadGeo, speed = 1500, dash = 46; // px per second
  const run = (d: string, len: number, delay: number) => {
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('class', 'pulse');
    path.setAttribute('d', d);
    path.style.strokeDasharray = `${dash} ${len + 200}`;
    svg.append(path);
    void path.animate([{ strokeDashoffset: dash }, { strokeDashoffset: -len }], { duration: (len / speed) * 1000, delay: delay * 1000, fill: 'both' }).finished.then(() => path.remove());
  };
  const down = ys[0] - top, last = ys[ys.length - 1];
  const reach = (y: number) => down + (y === ys[0] ? 0 : kx - x + (y - ys[0])); // how far the pulse has run when it gets to a line
  run(`M ${kx} ${top} V ${ys[0]}`, down, 0);
  run(`M ${kx} ${ys[0]} H ${right}`, right - kx, down / speed);
  run(`M ${kx} ${ys[0]} H ${x}${ys.length > 1 ? ` V ${last}` : ''}`, kx - x + last - ys[0], down / speed);
  for (const y of ys.slice(1)) run(`M ${x} ${y} H ${right}`, right - x, reach(y) / speed);
  cardEls().forEach((card, i) => {
    const bead = card.querySelector<HTMLElement>('.card-n'), pic = card.querySelector<HTMLElement>('.card-pic');
    if (!bead || !pic || !items[i] || items[i].bpm !== null) return;
    const y = card.offsetTop + pic.offsetTop, tx = card.offsetLeft + clothPad(pic.offsetWidth / items[i].history.current.threads.length);
    const far = reach(y) + (y === ys[0] ? Math.abs(tx - kx) : tx - x);
    bead.animate([{ background: 'var(--bg)', color: 'var(--text)' }, { background: 'var(--accent)', color: 'var(--text)', offset: 0.25 }, { background: 'var(--bg)', color: 'var(--text)' }],
      { duration: 520, delay: (far / speed) * 1000 });
  });
}
window.addEventListener('resize', () => { if (tableOpen && !tableBusy) renderTable(); });

/** Drag a fabric, by its number or anywhere on its cloth, to a new place in the order; onto the
 * drawer for a copy; or onto the bin to delete it (the bin asks). A tap on the number picks the
 * fabric; a tap on the cloth goes into it. */
function dragCard(card: HTMLElement, i: number) {
  const n = card.querySelector<HTMLElement>('.card-n')!, pic = card.querySelector<HTMLCanvasElement>('.card-pic')!;
  let grip: HTMLElement | null = null, x0 = 0, y0 = 0, moved = false, where = 'table';
  let ghost: HTMLCanvasElement | null = null, home: DOMRect | null = null, count: HTMLElement | null = null;
  const id = items[i].id;
  // What it carries: this fabric, or, if it is one of several picked, all of them (in order).
  let group = [id];
  const lastRoom = { x: -1e9, y: -1e9 }; // where the pointer was when the others last made room
  /** Show the table as it would be with the carried fabric let go at to (others slide there). */
  const preview = (to: number, faint: boolean) => {
    if (!carry || (carry.to === to && carry.faint === faint)) return;
    const moving = carry.to !== to;
    carry.to = to;
    carry.faint = faint;
    if (!moving) { cards.querySelector('.stand-in')?.classList.toggle('dragging', faint); return; }
    flip();
    renderTable();
  };
  const lastOne = () => items.length - group.length < 1; // the bin won't take the last fabric on the table
  // On a touchscreen a swipe up or down on the cloth scrolls the table, so the cloth is lifted
  // by resting a finger on it for a moment, like moving an app on a phone's home screen: it pops
  // up, and then follows in any direction. (A sideways swipe lifts it at once: that never
  // scrolls.) The number, and the mouse, pick up straight away. (neg2sode, 1 Dec 2026: the one
  // touch-only difference, chosen over making the table scroll only from the gaps.)
  let lifted = false, held = false, holdTimer = 0;
  const unlift = () => { window.clearTimeout(holdTimer); pic.classList.remove('lifted'); };
  pic.addEventListener('touchmove', (e) => { if (grip === pic && lifted) e.preventDefault(); }, { passive: false }); // lifted: no scrolling
  pic.addEventListener('contextmenu', (e) => e.preventDefault());
  for (const h of [n, pic]) {
    h.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      grip = h;
      h.setPointerCapture(e.pointerId);
      x0 = e.clientX; y0 = e.clientY; moved = false; where = 'table'; held = false;
      lifted = h === n || e.pointerType !== 'touch';
      window.clearTimeout(holdTimer);
      if (!lifted) holdTimer = window.setTimeout(() => {
        if (grip !== pic || moved) return;
        lifted = held = true;
        pic.classList.add('lifted');
        navigator.vibrate?.(8);
      }, 320);
    });
    h.addEventListener('pointermove', (e) => {
      if (grip !== h || !h.hasPointerCapture(e.pointerId)) return;
      const dx = e.clientX - x0, dy = e.clientY - y0;
      if (Math.hypot(dx, dy) > 6) {
        if (!lifted) {
          // Moved before the hold: sideways lifts it; up or down is a scroll, and is left alone.
          if (Math.abs(dx) <= Math.abs(dy)) { unlift(); grip = null; return; }
          lifted = true;
        }
        if (!moved) unlift();
        moved = true;
      }
      if (!moved) return;
      // Picked up: a copy of its cloth follows the pointer (over everything, the drawer too),
      // and the fabric itself waits, faint, in its place.
      if (!ghost) {
        home = pic.getBoundingClientRect();
        ghost = document.createElement('canvas');
        ghost.className = 'stored ghost';
        ghost.width = pic.width; ghost.height = pic.height;
        ghost.style.width = pic.style.width; ghost.style.height = pic.style.height;
        ghost.getContext('2d')!.drawImage(pic, 0, 0);
        document.body.append(ghost);
        document.body.classList.add('carrying');
        group = picks.has(id) && picks.size > 1 ? items.filter((x) => picks.has(x.id)).map((x) => x.id) : [id];
        if (group.length > 1) {
          // Several: the copy looks like a little stack, and a count rides by the pointer, as in Finder.
          ghost.classList.add('many');
          count = document.createElement('div');
          count.className = 'carry-count';
          count.textContent = String(group.length);
          document.body.append(count);
        }
        // The fabric lifts out of the table; a faint stand-in takes its place, taking exactly
        // the same room, so nothing else moves. (No slide here: measured once the fabric had
        // left the flow, the ones after it seemed to have moved up, and jittered back.) Others
        // carried with it close up beside it at once.
        card.classList.add('carried');
        const to = items.slice(0, i).filter((x) => !group.includes(x.id)).length;
        if (group.length > 1) flip();
        carry = { id, ids: group, to, el: card, faint: true };
        renderTable();
      }
      // Held where it was gripped on the cloth; held by the number, near its top edge. Either
      // way it goes where the pointer goes.
      const top = grip === pic ? home!.top + e.clientY - y0 : e.clientY - 22;
      ghost.style.transform = `translate(${home!.left + e.clientX - x0}px, ${top}px)`;
      if (count) count.style.transform = `translate(${e.clientX + 12}px, ${e.clientY - 30}px)`;
      // Over the drawer a copy goes in (the fabric stays, so it stops looking faint); over the
      // bin it would go; anywhere else it lands among the other fabrics.
      where = dropTarget(e.clientX, e.clientY);
      const it = items[i], inDrawer = where === 'drawer' && drawer.classList.contains('open');
      // Over the open drawer it takes the size it will have in there; over the shut drawer or the
      // bin, a small token (always, over the bin, so a refusal is seen too).
      shrinkGhost(ghost, e.clientX, e.clientY, where !== 'table', inDrawer ? { w: storedW({ pattern: it.history.current, bpm: it.bpm }), h: SHELF_H } : undefined);
      drawer.classList.toggle('over', where === 'drawer');
      const refuse = where === 'bin' && lastOne();
      if (refuse && !binEl.classList.contains('refuse')) shakeBin(); // once, on the way in
      binEl.classList.toggle('refuse', refuse);
      binEl.classList.toggle('over', where === 'bin' && !lastOne());
      // Off the table (over the drawer or the bin) the others go back to how they were.
      if (where !== 'table') return preview(i, where !== 'drawer');
      // Over its own stand-in (or one carried with it) nothing changes: it is already where it
      // would land (and the others moving under the pointer must not make it hop back and forth).
      const stands = [...cards.querySelectorAll<HTMLElement>('.stand-in')];
      const stand = stands[0];
      if (stands.some((c) => { const sb = settledRect(c); return e.clientX >= sb.left && e.clientX <= sb.right && e.clientY >= sb.top && e.clientY <= sb.bottom; })) return preview(carry!.to, true);
      // Once the others have made room, they stay so until the pointer has really moved on: a
      // rearranged row can bring another fabric under a pointer that has not moved, and
      // answering that would send them back and forth.
      if (Math.hypot(e.clientX - lastRoom.x, e.clientY - lastRoom.y) < 14) return;
      const to = dropPlace(e.clientX, e.clientY, stand ?? undefined).to;
      if (to !== carry!.to) { lastRoom.x = e.clientX; lastRoom.y = e.clientY; }
      preview(to, true);
    });
    const end = (e: PointerEvent) => {
      if (grip !== h) return;
      grip = null;
      unlift();
      const landed = ghost?.getBoundingClientRect();
      const to = carry?.id === id ? carry.to : i;
      if (moved && e.type === 'pointerup' && where === 'bin' && !lastOne()) sinkIntoBin(ghost);
      else ghost?.remove();
      ghost = null;
      count?.remove();
      count = null;
      const wasCarried = carry?.id === id;
      carry = null;
      document.body.classList.remove('carrying');
      drawer.classList.remove('over');
      binEl.classList.remove('over', 'refuse');
      if (moved && e.type === 'pointercancel') { if (wasCarried) { flip(); renderTable(); } return; } // taken over by the browser (a scroll): back as it was
      if (!moved) {
        // Shift or Cmd (Ctrl elsewhere): pick more, by the number or the cloth, as in Finder.
        if (e.type === 'pointerup' && !held && (e.shiftKey || e.metaKey || e.ctrlKey)) return extendPick(i, e.shiftKey);
        if (h === n) { shelfSel = -1; pickCard(i); }
        else if (e.type === 'pointerup' && !held) closeTable(i); // a tap on the cloth goes in (not a swipe that scrolled, nor a hold let go)
        return;
      }
      const many = group.length > 1;
      if (where === 'drawer') { gulp(); return many ? storeFabrics(group, landed) : storeFabric(i, landed); }
      if (where === 'bin') { if (lastOne()) { shakeBin(); renderTable(); } else binFabrics(items.filter((x) => group.includes(x.id))); return; }
      const open = items[cur].id;
      const rest = items.filter((x) => !group.includes(x.id));
      rest.splice(to, 0, ...items.filter((x) => group.includes(x.id)));
      items = rest;
      cur = items.findIndex((x) => x.id === open);
      if (many) tableSel = items.findIndex((x) => x.id === id); // all stay picked
      else pickOnly(to);
      save();
      flip(landed ? { id, rect: landed } : undefined);
      renderTable();
    };
    h.addEventListener('pointerup', end);
    h.addEventListener('pointercancel', end);
  }
}

// ---------------------------------------------------------------- fabrics: the bin

// The bin stands in the bottom-right corner of the table all the time, like the one in a Mac's
// Dock. A fabric let go over it (from the table or the drawer) drops straight in: nothing is
// asked, because nothing is lost yet. It waits in the bin, its cloth sticking out of the top,
// until the bin is emptied. Pressed, the bin opens right above itself: what is inside, newest
// first (press one to put it back where it came from), and Empty bin, which asks once more; only
// then is anything gone for good. The bin is kept in the browser, apart from the project, so a
// project file opened or saved never carries it. (neg2sode, 9 Dec 2026: a plain grey can, between the old line bin and the Mac's; until then the bin asked
// "Delete it?" at every drop, and it only showed while a fabric was carried.)
interface Binned { pattern: Pattern; bpm: number | null; mix?: Mix; before?: Own; from: 'table' | 'drawer'; at: number; x?: number; y?: number }
const BIN_KEY = 'orimono.bin.v1';
let bin: Binned[] = [];
try {
  const raw = JSON.parse(store.getItem(BIN_KEY) ?? '[]');
  if (Array.isArray(raw)) for (const b of raw) {
    const p = b && parse(b.pattern);
    if (!p) continue;
    const num = (x: unknown) => typeof x === 'number' && Number.isFinite(x);
    bin.push({ pattern: p, bpm: num(b.bpm) ? b.bpm : null, ...(num(b.bpm) ? { mix: soundMix(b.mix) ?? mix } : {}), ...(soundOwn(b.before) ? { before: soundOwn(b.before)! } : {}), from: b.from === 'drawer' ? 'drawer' : 'table', at: num(b.at) ? b.at : 1e9, ...(num(b.x) && num(b.y) ? { x: b.x, y: b.y } : {}) });
  }
} catch { /* a broken bin is an empty bin */ }
function saveBin() { if (!stale) store.setItem(BIN_KEY, JSON.stringify(bin)); }

const binEl = $('bin'), binWrap = $('bin-wrap'), binPop = $('bin-pop');
/** The last few cloths thrown in, crumpled, sticking out of the top of the can. */
function drawBin() {
  const scraps = $('bin-scraps');
  scraps.replaceChildren();
  const last = bin.slice(-3), u = binWrap.offsetWidth / 64 || 70 / 64; // the can is drawn 64 wide
  const spots = [{ x: 22, r: -24 }, { x: 40, r: 18 }, { x: 31, r: -4 }].slice(3 - last.length);
  last.forEach((b, k) => {
    const cv = document.createElement('canvas'), w = 24 * u, h = 20 * u;
    cv.style.bottom = `calc(100% - ${20 * u}px)`;
    drawCloth(cv, b.pattern, w, h);
    cv.style.width = `${w}px`;
    cv.style.height = `${h}px`;
    cv.style.left = `${spots[k].x * u - w / 2}px`;
    cv.style.transform = `rotate(${spots[k].r}deg) skewX(${spots[k].r / 3}deg)`;
    scraps.append(cv);
  });
  binEl.setAttribute('aria-label', bin.length ? `Bin, ${bin.length} fabric${bin.length === 1 ? '' : 's'} in it` : 'Bin, empty');
}
drawBin();
/** The can bobs as something drops in. */
function gulpBin() {
  binEl.classList.remove('gulp');
  void binEl.offsetWidth;
  binEl.classList.add('gulp');
}
binEl.addEventListener('animationend', () => binEl.classList.remove('gulp', 'no'));
/** The carried copy drops into the can's mouth (instead of vanishing where it was let go). */
function sinkIntoBin(ghost: HTMLElement | null) {
  if (!ghost) return;
  const g = ghost.getBoundingClientRect(), b = binWrap.getBoundingClientRect();
  const dx = b.left + b.width / 2 - (g.left + g.width / 2), dy = b.top + b.height * 0.2 - (g.top + g.height / 2);
  if (still()) return ghost.remove();
  void ghost.animate([{ translate: '0 0' }, { translate: `${dx}px ${dy - 18}px`, offset: 0.55 }, { translate: `${dx}px ${dy + 10}px`, opacity: 0 }], { duration: 260, easing: 'ease-in' }).finished.then(() => ghost.remove());
}

/** Throw fabrics from the table into the bin. The table keeps one: if they are all, the bin shakes. */
function binFabrics(gone: Item[]) {
  gone = gone.filter((x) => items.includes(x));
  if (!gone.length) return;
  if (items.length - gone.length < 1) return shakeBin();
  for (const it of gone) bin.push({ pattern: structuredClone(it.history.current), bpm: it.bpm, ...(it.mix ? { mix: it.mix } : {}), ...(it.before ? { before: it.before } : {}), from: 'table', at: items.indexOf(it) });
  saveBin();
  deleteFabrics(gone);
  drawBin();
  gulpBin();
}
/** Throw a stored fabric from the drawer into the bin. */
function binStored(f: Stored) {
  const i = shelf.fabrics.indexOf(f);
  if (i < 0) return;
  bin.push({ pattern: f.pattern, bpm: f.bpm, ...(f.mix ? { mix: f.mix } : {}), from: 'drawer', at: i, ...(f.x !== undefined && f.y !== undefined ? { x: f.x, y: f.y } : {}) });
  saveBin();
  deleteStored(i);
  drawBin();
  gulpBin();
}
/** Put what is k in the bin back where it came from: on the table at its old place (or the end),
 * or in the drawer where it lay. */
function putBack(k: number) {
  const b = bin[k];
  if (!b) return;
  if (b.from === 'table') {
    if (items.length >= MAX_FABRICS) return binNote(`The table is full (${MAX_FABRICS} fabrics), so this can't go back yet. Throw another one away first, or put it in the drawer.`);
    const open = items[cur].id, to = Math.min(b.at, items.length);
    items.splice(to, 0, { ...makeItem(b.pattern, b.bpm, b.mix), before: b.before });
    cur = items.findIndex((x) => x.id === open);
    bin.splice(k, 1);
    flip();
    save();
    pickCard(to);
  } else {
    shelf.fabrics.push({ pattern: b.pattern, bpm: b.bpm, ...(b.mix ? { mix: b.mix } : {}), ...(b.x !== undefined && b.y !== undefined ? { x: b.x, y: b.y } : freeSpot(storedW(b))) });
    bin.splice(k, 1);
    save();
    gulp();
    renderTable();
  }
  saveBin();
  drawBin();
  fillBin();
}
function binNote(text: string) {
  const note = $('bin-note');
  note.textContent = text;
  note.hidden = !text;
}
/** The window: what is in the bin, newest first. */
function fillBin() {
  binNote('');
  $('bin-sub').textContent = bin.length ? `${bin.length} fabric${bin.length === 1 ? '' : 's'} · press one to put it back` : '';
  $('bin-empty').hidden = !bin.length;
  unsure();
  const list = $('bin-items');
  list.replaceChildren();
  for (let k = bin.length - 1; k >= 0; k--) {
    const b = bin[k], btn = document.createElement('button'), cv = document.createElement('canvas');
    const w = Math.max(20, Math.min(120, b.pattern.threads.length * 4)), h = 34;
    drawCloth(cv, b.pattern, w, h);
    cv.style.width = `${w}px`;
    cv.style.height = `${h}px`;
    btn.append(cv);
    btn.title = b.from === 'table' ? 'Put it back on the table, where it was' : 'Put it back in the drawer, where it lay';
    btn.onclick = () => putBack(k);
    list.append(btn);
  }
}
function openBin() {
  if (!tableOpen) return;
  fillBin();
  binPop.hidden = false;
  binWrap.classList.add('open');
}
function closeBin() {
  if (binPop.hidden) return;
  binPop.hidden = true;
  binWrap.classList.remove('open');
}
/** The bin shakes its head: the last fabric on the table can't go. */
function shakeBin() {
  binEl.classList.remove('no');
  void binEl.offsetWidth;
  binEl.classList.add('no');
}
binEl.onclick = () => (binPop.hidden ? openBin() : closeBin());
$('bin-close').onclick = closeBin;
$('bin-empty').onclick = () => {
  if (!bin.length) return;
  // Asked in place: the row of buttons turns into the question.
  $('bin-sure-what').textContent = bin.length === 1 ? 'Gone for good?' : `All ${bin.length}, gone for good?`;
  $('bin-row').hidden = true;
  $('bin-sure').hidden = false;
  $('bin-keep').focus({ preventScroll: true }); // the safe one has the keys
};
function unsure() { $('bin-sure').hidden = true; $('bin-row').hidden = false; }
$('bin-keep').onclick = unsure;
$('bin-yes').onclick = () => {
  closeBin();
  bin = [];
  saveBin();
  if (still()) return drawBin();
  binEl.classList.add('emptying'); // what sticks out sinks to the bottom
  window.setTimeout(() => { binEl.classList.remove('emptying'); drawBin(); }, 320);
};
document.addEventListener('pointerdown', (e) => {
  if (!binPop.hidden && !(e.target as HTMLElement).closest('#bin-wrap')) closeBin();
});

/** A new fabric starts as 4+4+4+4, its first colour unlike the end of the one before. */
function addFabric() {
  if (items.length >= MAX_FABRICS) return;
  items.push(makeItem(newFabric(items.at(-1)?.history.current)));
  save();
  pickCard(items.length - 1);
  closeTable(items.length - 1); // straight into it: a new fabric is there to be filled
}

/** A copy right after the original: this is how a fabric is repeated, or varied. */
function duplicateFabric(i: number) {
  if (items.length >= MAX_FABRICS) return;
  items.splice(i + 1, 0, makeItem(structuredClone(items[i].history.current), items[i].bpm, items[i].mix));
  if (cur > i) cur++;
  flip();
  save();
  pickCard(i + 1);
}

/** Start from scratch on the table: one new fabric, the tempo and row levels as at the start.
 * The drawer is kept (what was put away there was put away to keep). Not an undo step. */
function clearTable() {
  if (!tableOpen || tableBusy) return;
  if (scheduler.playing) togglePlay();
  items = [makeItem(fresh())];
  cur = 0;
  history = items[0].history;
  playId = items[0].id;
  playStart = null;
  projectBpm = fresh().bpm;
  mix = {};
  engine.applyLevels();
  renderer.reset();
  save();
  pickCard(-1);
}

/** Take several fabrics off the table at once (into the bin). One always stays. */
function deleteFabrics(gone: Item[]) {
  gone = gone.filter((x) => items.includes(x));
  if (!gone.length || items.length - gone.length < 1) return;
  const open = items[cur].id, first = items.indexOf(gone[0]);
  if (scheduler.playing && gone.some((x) => x.id === playId)) togglePlay();
  items = items.filter((x) => !gone.includes(x));
  flip();
  cur = Math.max(0, items.findIndex((x) => x.id === open));
  history = items[cur].history;
  renderer.reset();
  save();
  pickCard(Math.min(first, items.length - 1));
}

/** The transform that lays the grid's matrix (first string to the end of the last cell, top row
 * to bottom row) exactly onto a fabric's cloth on the table. */
function ontoCloth(pic: HTMLElement) {
  const a = stage.getBoundingClientRect(), b = pic.getBoundingClientRect(), L = layout, n = L.xs.length;
  const x0 = cellL(L, 0) + L.pad - clothPad(b.width / n) * ((cellR(L, n - 1) - cellL(L, 0)) / b.width), x1 = x0 + (cellR(L, n - 1) - cellL(L, 0));
  const sx = b.width / (x1 - x0), sy = (b.height - CLOTH_BAND) / (L.bottom - L.top);
  return `translate(${b.left - a.left - x0 * sx}px, ${b.top - a.top - L.top * sy}px) scale(${sx}, ${sy})`;
}

// While the grid dives into its card or out of it, it keeps one size: the drawer and the
// toolbar slide in or out at the same time, and the dive is aimed at a grid of that size.
let diveSize: { w: number; h: number } | null = null;

/** Zoom out: the grid shrinks into its card on the table (the dive, the other way round). */
function openTable() {
  if (tableOpen || tableBusy || sliding || fibre || diving()) return;
  clearSelection();
  stage.scrollTo(0, 0);
  stage.style.overflow = 'hidden';
  seen = true;
  save();
  heldScale = Infinity; // a fresh look: the scale is worked out anew
  tableOpen = tableBusy = true;
  touring = scheduler.playing; // from here on the whole table plays
  diveSize = { w: stage.clientWidth, h: stage.clientHeight }; // as it is now, before the drawer comes
  pickOnly(cur);
  table.hidden = false;
  renderTable();
  const pic = cardEls()[cur].querySelector<HTMLElement>('.card-pic')!;
  pic.scrollIntoView({ block: 'center' });
  const to = ontoCloth(pic);
  canvas.style.transformOrigin = '0 0';
  canvas.style.position = 'relative';
  canvas.style.zIndex = '3';
  const done = () => {
    canvas.style.visibility = 'hidden';
    diveSize = null;
    tableBusy = false;
    updateLevel();
  };
  // The grid shrinks onto its cloth and melts into it: the tags and numbers fade away.
  if (still()) done();
  else void canvas.animate([{ transform: 'none', opacity: 1 }, { opacity: 1, offset: 0.55 }, { transform: to, opacity: 0 }], DIVE).finished.then(done);
  updateLevel();
}

/** Go into fabric i: its card grows until it is the grid. The table plays on, unbroken. */
function closeTable(i: number) {
  if (!tableOpen || tableBusy) return;
  closeBin();
  stopGrowth(); // the cloth holds still while the view goes into it
  tableBusy = true;
  switchTo(i, true);
  // The drawer belongs to the table: it slides away the moment the way in begins, not on
  // arrival. (The grid and its card both sit below it, so they move up together.)
  drawer.classList.add('leaving');
  document.body.classList.add('bin-away'); // so does the bin
  diveSize = { w: stage.clientWidth, h: stage.clientHeight + drawer.offsetHeight }; // as it will be, with the drawer gone
  const pic = cardEls()[cur].querySelector<HTMLElement>('.card-pic')!;
  tick(); // draw the fabric (and lay it out) before it shows
  const from = ontoCloth(pic);
  canvas.style.visibility = '';
  const done = () => {
    drawer.classList.remove('leaving');
    document.body.classList.remove('bin-away');
    diveSize = null;
    table.hidden = true;
    tableOpen = tableBusy = false;
    canvas.style.zIndex = '';
    stage.style.overflow = '';
    updateLevel();
  };
  if (still()) done();
  else void canvas.animate([{ transform: from, opacity: 0 }, { opacity: 1, offset: 0.45 }, { transform: 'none', opacity: 1 }], DIVE).finished.then(done);
}

/** On to the next fabric (after the last comes the first): the grid slides away to the left
 * and the next one slides in. If it is playing, the next fabric starts at once (and if the
 * whole table is playing, it goes on from there). */
function nextFabric() {
  if (items.length < 2 || tableOpen || tableBusy || sliding || fibre || diving()) return;
  slideTo((cur + 1) % items.length);
}

/** Slide fabric i in from the right. */
function slideTo(i: number, leaveMusic = false) {
  sliding = true;
  const snap = document.createElement('canvas');
  snap.width = canvas.width;
  snap.height = canvas.height;
  snap.getContext('2d')!.drawImage(canvas, 0, 0);
  snap.style.cssText = `position:absolute;left:0;top:0;width:${canvas.style.width};height:${canvas.style.height};z-index:3;pointer-events:none`;
  stage.append(snap);
  stage.style.overflowX = 'hidden';
  switchTo(i, leaveMusic);
  markPlaying();
  tick();
  const done = () => { snap.remove(); stage.style.overflowX = ''; sliding = false; };
  if (still()) return done();
  const slide = { duration: 340, easing: 'cubic-bezier(.3,.7,.2,1)' };
  canvas.animate([{ transform: 'translateX(100%)' }, { transform: 'none' }], slide);
  void snap.animate([{ transform: 'none' }, { transform: 'translateX(-100%)' }], slide).finished.then(done);
}

// ---------------------------------------------------------------- pointer gestures

/** While groups are dragged along the band: the threads as they will be if let go now (drawn instead). */
let groupPreview: Pattern | null = null;
type Gesture =
  | { kind: 'draw'; mode: 'fill' | 'erase'; x0: number; y0: number; last: string; timer: number; ti: number; ri: number; slot: number; before: number | null }
  | { kind: 'pluck'; ti: number; ri: number; slot: number; x0: number; v0: number }
  // `clearing`: pressed while something was already picked. A tap (no move to another cell,
  // row or group) then only clears it; a drag starts a new selection as usual.
  | { kind: 'rect'; ti: number; ri: number; clearing?: boolean }
  // Dragging from inside the box moves its beats. p0: the pattern as it was picked up.
  | { kind: 'beats-move'; ti: number; ri: number; from: Rect; p0: Pattern; moved: boolean }
  | { kind: 'tap-in'; region: Rect }
  | { kind: 'band-select'; anchor: number; clearing?: boolean }
  | { kind: 'row-select'; anchor: number; clearing?: boolean }
  | { kind: 'band-move'; a: number; b: number; x0: number; moved: boolean; run: number; L0: Layout; idx: number }
  | { kind: 'strip'; target: Target | { kind: 'num'; ti: number } };

let gesture: Gesture | null = null;
/** Whether a cell is in the box of selected cells, and the box holds beats that have somewhere to go. */
function canMoveFrom(ti: number, ri: number) {
  const r = view.rect;
  return !!r && ti >= r.t0 && ti <= r.t1 && ri >= r.r0 && ri <= r.r1
    && (r.t1 - r.t0 + 1 < pattern().threads.length || r.r1 - r.r0 + 1 < ROWS.length) && hasBeats(pattern(), r);
}
let lastPreview = 0;

function point(e: PointerEvent) {
  const r = canvas.getBoundingClientRect();
  const k = canvas.offsetWidth / r.width || 1; // while the guide's camera magnifies the screen
  return { x: (e.clientX - r.left) * k, y: (e.clientY - r.top) * k };
}

function preview(row: RowTag, v: number) {
  const now = performance.now();
  if (now - lastPreview < 35) return; // a fast swipe shouldn't machine-gun
  lastPreview = now;
  engine.resume();
  engine.play(row, v, undefined, true, 1, items[cur].id);
}

function paint(ti: number, ri: number, slot: number, mode: 'fill' | 'erase') {
  const row = ROWS[ri];
  if (!fibre && zoomOf(pattern(), ti, row) > 1) return; // a swipe over threads passes over regions
  const has = !!getHit(pattern(), ti, row, slot);
  if (mode === 'fill' && !has) {
    history.apply(setHit(pattern(), ti, row, { v: DEFAULT_VELOCITY, mine: true }, slot));
    preview(row, DEFAULT_VELOCITY);
    drew(true);
  } else if (mode === 'erase' && has) {
    history.apply(setHit(pattern(), ti, row, null, slot));
    drew(false);
  }
}

canvas.addEventListener('contextmenu', (e) => e.preventDefault());

canvas.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || diving() || tableOpen || tableBusy || sliding) return;
  engine.resume();
  const { x, y } = point(e);
  const t = hitTest(layout, pattern(), x, y);
  canvas.setPointerCapture(e.pointerId);
  lastPointer = e.pointerType;
  if (!atEndAnchor(x, y)) { endAnchor = null; view.endAdds = null; }

  if (t.kind === 'out') return leaveFibre();

  if (t.kind === 'label') {
    if (!selecting()) { clearSelection(); preview(ROWS[t.ri], DEFAULT_VELOCITY); return; }
    const sel = view.rowSel;
    const extend = e.shiftKey || e.metaKey || e.ctrlKey; // Cmd (or Ctrl) extends, as Shift does
    if (anySel() && !(sel && extend)) { gesture = { kind: 'row-select', anchor: t.ri, clearing: true }; return; }
    const anchor = sel && extend ? (t.ri >= sel[0] ? sel[0] : sel[1]) : t.ri;
    clearSelection();
    view.rowSel = [Math.min(anchor, t.ri), Math.max(anchor, t.ri)];
    gesture = { kind: 'row-select', anchor };
    showActions();
    return;
  }

  if (t.kind === 'cell') {
    if (selecting()) {
      if (canMoveFrom(t.col, t.ri)) { gesture = { kind: 'beats-move', ti: t.col, ri: t.ri, from: { ...view.rect! }, p0: pattern(), moved: false }; return; }
      if (anySel()) { gesture = { kind: 'rect', ti: t.col, ri: t.ri, clearing: true }; return; }
      view.groupSel = null;
      view.rowSel = null;
      gesture = { kind: 'rect', ti: t.col, ri: t.ri };
      view.rect = { t0: t.col, t1: t.col, r0: t.ri, r1: t.ri };
      showActions();
      return;
    }
    clearSelection();
    if (!fibre && zoomOf(pattern(), t.ti, ROWS[t.ri]) > 1) {
      // A zoomed region isn't drawn on from out here: a press goes inside.
      gesture = { kind: 'tap-in', region: regionAt(pattern(), t.ti, t.ri)! };
      return;
    }
    history.begin();
    const row = ROWS[t.ri];
    const before = getHit(pattern(), t.ti, row, t.slot)?.v ?? null;
    const mode = before === null ? 'fill' : 'erase';
    paint(t.ti, t.ri, t.slot, mode);
    gesture = {
      kind: 'draw', mode, x0: x, y0: y, last: `${t.ti}:${t.ri}:${t.slot}`, ti: t.ti, ri: t.ri, slot: t.slot, before,
      timer: window.setTimeout(() => startPluck(), HOLD_MS),
    };
    return;
  }

  if (t.kind === 'band') {
    if (!selecting()) {
      // Draw tool: paint the group a nearby colour (one undo step per click).
      applyStructure(recolour(pattern(), t.run));
      return;
    }
    const sel = view.groupSel;
    // Shift- or Cmd-click (Ctrl elsewhere) stretches the pick to this group; the picked groups
    // always stay side by side, so they move as one block. (neg2sode, 3 Dec 2026)
    const extend = e.shiftKey || e.metaKey || e.ctrlKey;
    if (anySel() && !(sel && t.run >= sel[0] && t.run <= sel[1]) && !(sel && extend)) {
      gesture = { kind: 'band-select', anchor: t.run, clearing: true };
      return;
    }
    view.rect = null;
    view.rowSel = null;
    if (sel && t.run >= sel[0] && t.run <= sel[1] && !extend) {
      gesture = { kind: 'band-move', a: sel[0], b: sel[1], x0: x, moved: false, run: t.run, L0: layout, idx: sel[0] };
    } else if (sel && extend) {
      view.groupSel = [Math.min(sel[0], t.run), Math.max(sel[1], t.run)];
      gesture = { kind: 'band-select', anchor: sel[0] <= t.run ? sel[0] : sel[1] };
    } else {
      view.groupSel = [t.run, t.run];
      gesture = { kind: 'band-select', anchor: t.run };
    }
    showActions();
    return;
  }

  if (!fibre && e.pointerType === 'touch' && inNumberLane(layout, y)) {
    const tt = touchStripTarget(layout, x);
    if (tt.kind === 'num') {
      const had = anySel();
      clearSelection();
      if (!had) { view.stripSel = tt.ti; touchColW = layout.colW; } // with something picked, a tap only clears
      showActions();
    } else gesture = { kind: 'strip', target: tt };
    return;
  }

  if (atEndAnchor(x, y)) gesture = { kind: 'strip', target: { kind: endAnchor!.end } }; // the same place again, wherever the "+" has moved to
  else if (t.kind !== 'none') gesture = { kind: 'strip', target: t };
  else clearSelection();
  if (!atEndAnchor(x, y)) { endAnchor = null; view.endAdds = null; }
});

function startPluck() {
  if (!gesture || gesture.kind !== 'draw') return;
  const { ti, ri, slot, before, x0 } = gesture;
  const row = ROWS[ri];
  // Past the threshold the cell is guaranteed to hold a hit, whatever the first press did.
  const v0 = before ?? DEFAULT_VELOCITY;
  history.apply(setHit(pattern(), ti, row, { v: v0, mine: true }, slot));
  gesture = { kind: 'pluck', ti, ri, slot, x0, v0 };
  view.hold = { threadId: pattern().threads[ti].id, ri, slot, dx: 0 }; // a fibre is pulled like a string
}

canvas.addEventListener('pointermove', (e) => {
  const { x, y } = point(e);
  // Up/down between + and – keeps the anchor; moving sideways or leaving the number lane lets go.
  if (stripAnchor && (Math.abs(x - stripAnchor.x) > 4 || !inNumberLane(layout, y))) stripAnchor = null;
  else if (stripAnchor) stripAnchor.y = y;
  if (endAnchor && e.pointerType !== 'touch' && Math.hypot(x - endAnchor.x, y - endAnchor.y) > 4) { endAnchor = null; view.endAdds = null; }
  const t = endAnchor && atEndAnchor(x, y) ? { kind: endAnchor.end } as Target : hitTest(layout, pattern(), x, y);
  if (!gesture) {
    const into = !fibre && !selecting() && t.kind === 'cell' && zoomOf(pattern(), t.ti, ROWS[t.ri]) > 1;
    view.hoverRegion = into && t.kind === 'cell' ? regionAt(pattern(), t.ti, t.ri) : null;
    view.hover = diving() || (selecting() && t.kind === 'cell') ? { kind: 'none' } : t;
    canvas.style.cursor = into ? 'zoom-in' : selecting() && t.kind === 'cell' && canMoveFrom(t.col, t.ri) ? 'grab' : t.kind === 'out' ? 'zoom-out' : t.kind === 'none' ? 'default' : t.kind === 'label' ? 'pointer' : t.kind === 'band' && selecting() ? 'grab' : t.kind === 'band' ? 'copy' : 'pointer';
    return;
  }
  const g = gesture;
  if (g.kind === 'draw') {
    if (Math.hypot(x - g.x0, y - g.y0) > MOVE_TOLERANCE) window.clearTimeout(g.timer);
    if (t.kind === 'cell') {
      const key = `${t.ti}:${t.ri}:${t.slot}`;
      if (key !== g.last) {
        window.clearTimeout(g.timer);
        g.last = key;
        paint(t.ti, t.ri, t.slot, g.mode);
      }
      view.hover = t;
    }
  } else if (g.kind === 'pluck') {
    // Pull sideways: the further you pull, the harder the hit.
    const dx = x - g.x0;
    const pull = Math.max(-34, Math.min(34, dx * 0.6));
    if (view.hold) view.hold.dx = pull;
    if (Math.abs(dx) > 3) {
      const v = Math.max(0.12, Math.min(1, Math.abs(dx) / 70));
      history.apply(setHit(pattern(), g.ti, ROWS[g.ri], { v, mine: true }, g.slot));
    }
  } else if (g.kind === 'beats-move') {
    if (pattern() !== g.p0 || !view.rect) { gesture = null; groupPreview = null; return; } // undone or let go (Esc) meanwhile
    if (t.kind === 'cell') {
      // Drawn as they will be if let go now; the box stops at the edges of the grid.
      const f = g.from, n = g.p0.threads.length;
      const dt = Math.max(-f.t0, Math.min(n - 1 - f.t1, t.col - g.ti)), dr = Math.max(-f.r0, Math.min(ROWS.length - 1 - f.r1, t.ri - g.ri));
      if (t.col !== g.ti || t.ri !== g.ri) g.moved = true;
      if (view.rect.t0 !== f.t0 + dt || view.rect.r0 !== f.r0 + dr) {
        view.rect = { t0: f.t0 + dt, t1: f.t1 + dt, r0: f.r0 + dr, r1: f.r1 + dr };
        groupPreview = dt || dr ? moveBeats(g.p0, f, dt, dr) : null;
      }
    }
    if (g.moved) canvas.style.cursor = 'grabbing';
  } else if (g.kind === 'rect') {
    if (t.kind === 'cell') {
      if (g.clearing && t.col === g.ti && t.ri === g.ri) return;
      if (g.clearing) { g.clearing = false; clearSelection(); }
      view.rect = {
        t0: Math.min(g.ti, t.col), t1: Math.max(g.ti, t.col), r0: Math.min(g.ri, t.ri), r1: Math.max(g.ri, t.ri),
      };
      showActions();
    }
  } else if (g.kind === 'row-select') {
    const ri = Math.max(0, Math.min(ROWS.length - 1, Math.floor((y - layout.top) / layout.rowH)));
    if (g.clearing && ri === g.anchor) return;
    if (g.clearing) { g.clearing = false; clearSelection(); }
    view.rowSel = [Math.min(g.anchor, ri), Math.max(g.anchor, ri)];
    showActions();
  } else if (g.kind === 'band-select') {
    if (t.kind === 'band') {
      if (g.clearing && t.run === g.anchor) return;
      if (g.clearing) { g.clearing = false; clearSelection(); }
      view.groupSel = [Math.min(g.anchor, t.run), Math.max(g.anchor, t.run)];
      showActions();
    }
  } else if (g.kind === 'band-move') {
    if (Math.abs(x - g.x0) > 6) g.moved = true;
    if (g.moved) {
      // The others make room as it goes: the threads are drawn as they will be if it is let go
      // now, and every string glides to its new place. Where it would land is judged against
      // the layout as it was when the groups were picked up, which never moves, so nothing
      // hops back and forth.
      const idx = dropIndex(g.L0, x, g.a, g.b);
      if (idx !== g.idx) {
        g.idx = idx;
        groupPreview = idx === g.a ? null : moveGroups(pattern(), g.a, g.b, idx);
        view.groupSel = [idx, idx + (g.b - g.a)]; // the moved groups stay picked, where they would land
      }
      actions.hidden = true;
      canvas.style.cursor = 'grabbing';
    }
  }
});

function endGesture(e: PointerEvent) {
  const g = gesture;
  gesture = null;
  if (!g) return;
  const { x, y } = point(e);
  if (g.kind === 'draw') {
    window.clearTimeout(g.timer);
    history.end();
  } else if (g.kind === 'tap-in') {
    const t = hitTest(layout, pattern(), x, y), r = g.region;
    if (t.kind === 'cell' && t.ti >= r.t0 && t.ti <= r.t1 && t.ri >= r.r0 && t.ri <= r.r1) enterFibre(r);
  } else if ((g.kind === 'rect' || g.kind === 'row-select' || g.kind === 'band-select') && g.clearing) {
    clearSelection(); // a tap with something picked: just let it go
  } else if (g.kind === 'pluck') {
    const hit = getHit(pattern(), g.ti, ROWS[g.ri], g.slot);
    const v = hit?.v ?? g.v0;
    engine.play(ROWS[g.ri], v, undefined, true, 1, items[cur].id);
    const id = pattern().threads[g.ti].id;
    const amp = (view.hold?.dx ?? 0) * 0.6;
    if (g.slot === 0) renderer.pluck(id, amp, 0.12 + 0.12 * v, 6);
    else renderer.pluckFibre(id, ROWS[g.ri], g.slot, amp, 0.12 + 0.12 * v, 6);
    view.hold = null;
    history.end();
  } else if (g.kind === 'beats-move') {
    const next = groupPreview;
    groupPreview = null;
    if (pattern() !== g.p0 || !view.rect) return;
    if (!g.moved) clearSelection(); // a tap lets them go, as with anything picked
    else if (e.type === 'pointercancel') view.rect = g.from; // taken over by the browser: back as it was
    else if (next) history.apply(next); // one undo step; the beats stay picked where they landed
  } else if (g.kind === 'band-move') {
    groupPreview = null;
    if (g.moved && e.type === 'pointercancel') {
      view.groupSel = [g.a, g.b]; // taken over by the browser: back as it was
    } else if (g.moved) {
      if (g.idx !== g.a) history.apply(moveGroups(pattern(), g.a, g.b, g.idx));
      view.groupSel = [g.idx, g.idx + (g.b - g.a)];
    } else {
      clearSelection(); // a tap on the picked groups lets them go
    }
    showActions();
  } else if (g.kind === 'strip') {
    const again = atEndAnchor(x, y) && g.target.kind === 'front';
    const t = again ? g.target : e.pointerType === 'touch' && inNumberLane(layout, y) ? touchStripTarget(layout, x) : hitTest(layout, pattern(), x, y);
    if (JSON.stringify(t) !== JSON.stringify(g.target)) return;
    const p = pattern();
    if (again && endAnchor) {
      // The new group grows by a cell, at its start.
      const end = endAnchor;
      applyStructure(insertAfter(p, 0));
      endAnchor = { ...end, p: pattern() };
      view.endAdds = end.end;
      return;
    }
    if (t.kind === 'add' || t.kind === 'del') {
      if (e.pointerType !== 'touch') stripAnchor = { x, y, colW: layout.colW };
      applyStructure(t.kind === 'add' ? insertAfter(p, t.ti) : deleteCell(p, t.ti));
    }
    else if (t.kind === 'front') {
      applyStructure(insertFront(p));
      endAnchor = { x, y, end: t.kind, p: pattern() };
      view.endAdds = t.kind;
    }
    else if (t.kind === 'split') applyStructure(split(p, t.g));
    else if (t.kind === 'merge') applyStructure(merge(p, t.g));
  }
}
canvas.addEventListener('pointerup', endGesture);
canvas.addEventListener('pointercancel', endGesture);
canvas.addEventListener('pointerleave', () => { stripAnchor = null; view.hoverRegion = null; if (!gesture) view.hover = { kind: 'none' }; });

// ---------------------------------------------------------------- keyboard

window.addEventListener('keydown', (e) => {
  if (e.key === 'Shift') shiftHeld = true;
  const el = e.target as HTMLInputElement;
  if (el.tagName === 'INPUT' && el.type !== 'range') return; // typing; a fader still lets Space play
  if (el.type === 'range' && e.code !== 'Space') return;
  if ($<HTMLDialogElement>('credits').open || $<HTMLDialogElement>('ask').open) return;
  if (e.key === 'Escape' && dropSpace()) return;
  if (welcoming && e.key === 'Escape') return nudgePlay();
  const mod = e.metaKey || e.ctrlKey;
  if (mod && !e.shiftKey && e.key.toLowerCase() === 's') { e.preventDefault(); return saveProjectFile(); }
  if (mod && !e.shiftKey && e.key.toLowerCase() === 'o') { e.preventDefault(); return chooseProjectFile(); }
  if (e.key === 'Escape' && !menu.hidden) return closeMenu();
  if (tableOpen) {
    // Out on the table: pick with the arrows, Enter goes in, ⌘D duplicates, Delete throws the
    // picked into the bin. While the bin is open, its buttons have the keys (Esc shuts it, or
    // steps back from "Empty the bin?").
    if (!binPop.hidden) { if (e.key === 'Escape') { if (!$('bin-sure').hidden) unsure(); else closeBin(); } return; }
    if (e.code === 'Space') spacePressed(e);
    else if (e.key === 'Enter') closeTable(tableSel >= 0 ? tableSel : cur);
    else if (e.key === 'Escape') { if (tableSel >= 0) pickCard(-1); else closeTable(cur); }
    else if (e.key.startsWith('Arrow')) { e.preventDefault(); pickCard(Math.max(0, tableSel + (e.key === 'ArrowUp' || e.key === 'ArrowLeft' ? -1 : 1))); }
    else if (mod && e.key.toLowerCase() === 'd') { e.preventDefault(); if (tableSel >= 0) duplicateFabric(tableSel); }
    else if (mod && e.key.toLowerCase() === 'a') { e.preventDefault(); shelfSel = -1; picks = new Set(items.map((x) => x.id)); if (tableSel < 0) tableSel = 0; renderTable(); updateLevel(); }
    else if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); if (shelfSel >= 0) binStored(shelf.fabrics[shelfSel]); else if (picks.size > 1) binFabrics(pickedItems()); else if (tableSel >= 0) binFabrics([items[tableSel]]); }
    return;
  }
  if (e.code === 'Space') spacePressed(e);
  else if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); stepHistory(!e.shiftKey); }
  else if (mod && e.key.toLowerCase() === 'd') { e.preventDefault(); doDuplicate(); }
  else if (mod && e.key.toLowerCase() === 'c') doCopy();
  else if (mod && e.key.toLowerCase() === 'v') doPaste();
  else if (mod) return;
  else if (e.key === 'Delete' || e.key === 'Backspace') {
    e.preventDefault();
    if (view.groupSel) doDeleteGroups();
    else if (selRect()) doClearRect(); // the key never clears everything; the Clear button can
  }
  else if (/^[1-9]$/.test(e.key) && tempoPicked) stepRatio(Number(e.key)); // the picked tempo: threads per tap
  else if (/^[1-9]$/.test(e.key)) void setFactor(Number(e.key)); // inside a region, or a selection: fibres per thread (1 = none)
  else if (e.key === 'Enter' && !fibre && selRect()) enterFibre(selRect()!);
  else if (e.key.toLowerCase() === 'd') setTool('draw');
  else if (e.key.toLowerCase() === 's') { if (!fibre) setTool('select'); }
  else if (e.key.toLowerCase() === 'm') doMergeGroups();
  else if (e.key === 'Escape') { if (fibre) leaveFibre(); else clearSelection(); }
});
window.addEventListener('keyup', (e) => { if (e.key === 'Shift') shiftHeld = false; });
window.addEventListener('blur', () => (shiftHeld = false));

// ---------------------------------------------------------------- frame loop

// How long a string keeps swinging, in cells: heavier beads swing a little longer (§11.2).
// Measured in cells, so faster tempos give shorter wobbles and the grid never looks all-a-shimmer.
const SWING_CELLS: Partial<Record<RowTag, number>> = { BD: 1.6, FT: 1.4, HT: 1.2, DB: 1.1, CG: 1.1, BG: 1.0, SD: 1.0 };

let lastFrame = performance.now();
function frame() {
  tick();
  requestAnimationFrame(frame);
}
/** How a string swings when a note on `row` sounds, for threads `cell` seconds long. */
function swingOf(row: RowTag, cell: number) {
  const cells = SWING_CELLS[row] ?? 0.7;
  return { cells, tau: Math.min(0.35, (cells * cell) / 2.5), freq: Math.max(3, Math.min(16, 1.2 / (cells * cell))) };
}
function tick() {
  guideWatch();
  if (tableOpen && !tableBusy) { moveShuttle(); return; } // the grid is out of sight
  const fired = hear();
  followMusic();
  const real = pattern();
  const nowMs = performance.now(), dt = Math.min(100, nowMs - lastFrame);
  lastFrame = nowMs;
  if (fibre) {
    // Undo or redo can take the region away from under the view: then the view is back outside.
    const r = fibre.region;
    const there = fibre.ids.every((id, i) => real.threads[r.t0 + i]?.id === id);
    if (!there || (zoomGoal === 1 && !allZoomed(r))) { fibre = null; zoomU = zoomGoal = 0; updateLevel(); }
  }
  if (zoomU !== zoomGoal) {
    const step = dt / DIVE_MS;
    zoomU = zoomGoal > zoomU ? Math.min(1, zoomU + step) : Math.max(0, zoomU - step);
    if (zoomU === 0) fibre = null;
  }
  const p = groupPreview ?? real; // while groups are dragged: the threads as they will be
  layout = computeLayout(p, diveSize?.w ?? stage.clientWidth, diveSize?.h ?? stage.clientHeight, stripAnchor?.colW ?? touchColW ?? undefined,
    fibre ? { region: fibre.region, u: ease(zoomU) } : undefined);
  if (stripAnchor && !gesture) view.hover = hitTest(layout, p, stripAnchor.x, stripAnchor.y);
  const cell = threadSeconds(scheduler.bpm?.() ?? projectBpm);
  for (const f of fired) {
    if (f.start) view.playheadId = f.fabric === items[cur].id ? f.threadId : null; // playing elsewhere on the table
    if (f.fabric !== items[cur].id) continue;
    // A note sets its string swinging: the thread's string for a note on the beat, and the
    // fibre's own fine string for a note between the beats.
    const swing = (row: RowTag) => swingOf(row, cell);
    for (const h of f.hits) {
      if (h.slot === 0) continue;
      const w = swing(h.row);
      renderer.pluckFibre(f.threadId, h.row, h.slot, 0.8 + 2.2 * h.v, w.tau, w.freq);
    }
    const onString = f.hits.filter((h) => h.slot === 0);
    if (onString.length) {
      const v = Math.max(...onString.map((h) => h.v));
      const w = onString.map((h) => swing(h.row)).reduce((a, b) => (b.cells > a.cells ? b : a)); // the heaviest bead leads
      renderer.pluck(f.threadId, 0.8 + 2.2 * v, w.tau, w.freq);
    }
  }
  if (playEnded && performance.now() - playEnded > 250) { view.playheadId = null; playEnded = 0; }
  // The zoom diagram hints where you can go: into fibres with a selection, out to fabric without.
  // The zoom button shows where you are (bright) and where a press goes (glowing).
  const hasSel = !!selRect(), inside = !!fibre && zoomGoal === 1;
  const part = (cls: string, here: boolean, go: boolean, breathe = false) => {
    const el = document.querySelector(`#zoom .${cls}`)!;
    el.classList.toggle('here', here);
    el.classList.toggle('go', go);
    el.classList.toggle('breathe', breathe);
  };
  // Only the two levels that matter right now are drawn, stretched to fill the button: fibres
  // and threads with a selection or inside a region, threads and fabric otherwise. (Fabric
  // stays dim until it exists.)
  part('z-fibre', inside, !inside && hasSel, !inside && hasSel);
  part('z-thread', !inside && !tableOpen, inside || tableOpen);
  part('z-fabric', tableOpen, !tableOpen && seen); // dim until the table has been visited once
  const two = !inside && !hasSel && !tableOpen;
  document.querySelector('#zoom .z-fibre')!.classList.toggle('off', !inside && !hasSel);
  document.querySelector('#zoom .z-fabric')!.classList.toggle('off', inside || hasSel);
  document.querySelector('#zoom .z-thread')!.classList.toggle('next', two && items.length > 1);
  $('zoom').classList.toggle('two', two);
  $('zoom').title = tableOpen ? 'Into the picked fabric (Enter)' : inside ? 'Back to the threads (Esc)'
    : hasSel ? 'Go inside the selection: split it into fibres (Enter)'
    : items.length > 1 ? 'Left: on to the next fabric. Right: out to all the fabrics' : 'Out to the table of fabrics';
  const its = mixOf(items[cur]), quiet = ROWS.map((t) => !audible(its, t));
  renderer.draw(p, layout, { ...view, rect: selRect(), quiet, endX: endAnchor?.x, full: !roomForCell() });
}

// The fabric hint: before the table has ever been visited, the dim fabric half of the zoom
// button warms once to the accent and fades back, a quiet "there is more out here". It comes
// when someone has made a beat and stopped to listen: at least 8 notes drawn by them this visit,
// then two times round with no edits (or as long, stopped), on the start of a round. Once per
// visit. (16 Dec 2026: until then it waited for 40 s with no press at all, and never came in
// the interviews: someone who is unsure keeps pressing.)
const HINT_NOTES = 8, HINT_ROUNDS = 2;
let drawnByThem = 0, shimmered = false, hintDue = false;
const hintReady = () => !shimmered && !seen && !welcoming && !document.hidden && !guideShowing()
  && drawnByThem >= HINT_NOTES && $('zoom').classList.contains('two'); // the fabric half is showing (no selection, region or table)
function shimmer() {
  if (!hintReady()) return;
  shimmered = true;
  const el = document.querySelector('#zoom .z-fabric')!;
  el.classList.add('shimmer');
  el.addEventListener('animationend', () => el.classList.remove('shimmer'), { once: true });
}
window.setInterval(() => {
  hintDue = false;
  if (!hintReady()) return;
  const round = pattern().threads.length * threadSeconds(baseBpm());
  if (performance.now() - lastEditAt < HINT_ROUNDS * round * 1000) return;
  if (scheduler.playing) hintDue = true; // on the start of the next round
  else shimmer();
}, 250);
function hintRound(time: number) {
  if (hintDue) window.setTimeout(shimmer, Math.max(0, (time - engine.ctx.currentTime) * 1000));
}
/** A note drawn (or taken away) by the person, by tap, swipe or pluck. */
function drew(added: boolean) {
  if (added) drawnByThem++;
  guideHeard('drew');
}

// ---------------------------------------------------------------- the first-time guide
// (neg2sode, 16 Dec 2026.) In the interviews people enjoyed the opening and pressed Play, then
// didn't know what to do. So, once, after the beat has come round once: someone hidden behind
// a speech cloud says sorry for leaving them hanging, the screen pushes in on the bottom-left
// corner (kick and snare) like a screen recording, a kick and a snare pop in on the beat, it
// pulls back out and hands over. They are someone sure of themselves (the newcomer is unsure),
// playful, and never say what is plainly happening: you hear it. They react once to what the
// person does next, then float off, and don't come back. Their notes are real: one undo step.
// On a friend's link they only ever add.
const GUIDE_KEY = 'orimono.guided';
const cloud = new Cloud();
const camera = new Camera(() => [$('panel'), stage, $('drawer')]);
let pressKind = 'mouse'; // how the last press was made: "click" for a mouse, "tap" otherwise
window.addEventListener('pointerdown', (e) => { pressKind = e.pointerType; }, true);
const tapWord = () => (pressKind === 'mouse' ? 'click' : 'tap');
type GuideStep = 'armed' | 'talk' | 'demo' | 'yourgo' | 'bye';
let guide: {
  step: GuideStep;
  timers: number[];
  added: { id: number; row: RowTag }[]; // the figure's notes, by thread id
  hist: History | null; // the fabric their notes went into (all of them one undo step)
  last: Pattern | null; // the fabric just after their latest note (the next joins the same undo step)
  queue: { id: number; row: RowTag; v: number; ti: number }[]; // their notes still to come, in order
  ready: number; // audio time from which their notes may come (the camera is in)
  lastPop: number;
  minSep: number;
  views: { fromId: number; view: ReturnType<typeof viewOf> }[];
  armedAs: string; // the fabric's threads, groups and tempo when armed (a change: they know their way)
  after: string; // what they say as the camera pulls back
  round: number; // seconds
  friend: number; // notes in the beat they found (a friend's, from a link)
} | null = null;
const guideShowing = () => !!guide && guide.step !== 'armed';

/** What a change to marks someone as knowing their way: threads, groups, tempo, which fabric. */
const armedSig = () => `${items[cur].id}|${baseBpm()}|${pattern().threads.map((t) => `${t.id}.${t.group}`).join()}`;
/**
 * Before the figure has started, on a first visit: someone who does any of these knows their way
 * around, and the figure never comes. Drawing a note; the tempo; threads and groups (the number
 * strip, group actions, Start from scratch); the Select tool or any selection (and with it row
 * levels and regions); out to the table or on to another fabric; saving or opening a project;
 * keyboard shortcuts (not Space or Esc). Not: Play / Stop, Random, Clear, Undo / Redo by button,
 * Share, a row tag's sound, the menu, scrolling. However many of those, the guide still comes.
 * (neg2sode, 16 Dec 2026)
 */
function guideKnows() {
  if (guide?.step !== 'armed') return;
  guide = null;
  store.setItem(GUIDE_KEY, '1');
}
window.addEventListener('keydown', (e) => {
  if (guide?.step !== 'armed' || e.target instanceof HTMLInputElement) return;
  if ([' ', 'Escape', 'Tab', 'Shift', 'Meta', 'Control', 'Alt', 'CapsLock'].includes(e.key)) return;
  guideKnows();
}, true);
/** again: after a pause mid-show (it has started, so it is already marked as seen). */
function armGuide(again = false) {
  if (guide || (!again && store.getItem(GUIDE_KEY))) return;
  guide = { step: 'armed', timers: [], added: [], hist: null, last: null, queue: [], ready: 0, lastPop: -1, minSep: 0, views: [], armedAs: armedSig(), after: '', round: 0, friend: 0 };
}
/** Run fn at audio time t (or now, if that has passed). */
function atAudio(t: number, fn: () => void) {
  guide?.timers.push(window.setTimeout(fn, Math.max(0, (t - engine.ctx.currentTime) * 1000)));
}
/** The cloud's words land on the music's sixteenths (a thread, or a half or double of one, to
 * keep a speaking pace), from the next one on. Stopped: a steady pace. */
function wordPace() {
  if (!scheduler.playing) return { at: (k: number) => 120 + k * 190, step: 0.19, first: engine.ctx.currentTime + 0.12 };
  let step = scheduler.threadDur();
  while (step < 0.16) step *= 2;
  while (step > 0.34) step /= 2;
  const first = lastRound + Math.ceil((engine.ctx.currentTime + 0.03 - lastRound) / step) * step;
  return { at: (k: number) => (first + k * step - engine.ctx.currentTime) * 1000, step, first };
}
// Each word pops with a small sound: the bongo, soft and pitched up, a little different each time.
let wordN = 0;
const WORD_RATES = [1.4, 1.62, 1.3, 1.72, 1.5];
function wordTick() {
  engine.play('BG', 0.3, undefined, true, WORD_RATES[wordN++ % WORD_RATES.length] * (0.97 + Math.random() * 0.06));
}
function say(text: string | string[], gap = Cloud.GAP) {
  const pace = wordPace();
  return cloud.say(text, pace.at, wordTick, gap);
}
/** After "Forgot you're new here lol." they take a longer breath before going on. */
const HELLO_GAP = 5;
const HELLO = "Forgot you're new here lol.";

/**
 * What the figure will add, from what is already there. They only ever add, and always find
 * something to add while there is room: they borrow an idea from one of Random's styles (so it
 * fits the groups on screen), favouring a sound the beat doesn't use yet and a stretch where it
 * is sparse, so what they add is heard and seen even in a crowded beat. Only sounds already
 * loaded. The camera goes wherever their notes go.
 */
type Spot = { ti: number; row: RowTag; v: number };
function guidePlan(p: Pattern, win?: { t0: number; t1: number }): { spots: Spot[]; say: string[]; after: string; look: Rect } {
  // A long fabric: only threads in `win` (a stretch about to play), unless nothing fits there.
  if (win) { const inWin = planIn(p, win); if (inWin.spots.length) return inWin; }
  return planIn(p);
}
function planIn(p: Pattern, win?: { t0: number; t1: number }): { spots: Spot[]; say: string[]; after: string; look: Rect } {
  const n = p.threads.length;
  const has = (ti: number, row: RowTag) => !!p.threads[ti]?.lanes[row]?.slots.some(Boolean);
  const free = (ti: number, row: RowTag) => engine.has(row) && !has(ti, row) && zoomOf(p, ti, row) === 1 && (!win || (ti >= win.t0 && ti <= win.t1));
  const used = (row: RowTag) => p.threads.some((_, ti) => has(ti, row));
  let total = 0;
  for (const t of p.threads) for (const lane of Object.values(t.lanes)) total += lane?.slots.filter(Boolean).length ?? 0;
  const one = <T,>(xs: T[]) => xs[Math.floor(Math.random() * xs.length)];
  const hello = HELLO;
  const yourGo = `Your go! Just ${tapWord()} anywhere on the threads.`;
  const ri = (row: RowTag) => ROWS.indexOf(row);
  const lookAt = (spots: Spot[]): Rect => ({
    t0: Math.min(...spots.map((s) => s.ti)), t1: Math.max(...spots.map((s) => s.ti)),
    r0: Math.min(...spots.map((s) => ri(s.row))), r1: Math.max(...spots.map((s) => ri(s.row))),
  });

  // No kick or snare yet: a kick and a snare on the starts of the first four groups, in turn
  // (1, 5, 9, 13 on 4+4+4+4), shown in the bottom-left corner.
  let starts = runs(p).map((r) => r.start).slice(0, 4);
  if (starts.length < 2) starts = [...new Set([0, n / 4, n / 2, (3 * n) / 4].map(Math.round))].filter((t) => t < n);
  if (win) { // a long fabric: the group starts in the stretch about to play
    const inWin = runs(p).map((r) => r.start).filter((t) => t >= win.t0 && t <= win.t1).slice(0, 4);
    starts = inWin.length >= 2 ? inWin : [...new Set([0, 1, 2, 3].map((k) => win.t0 + Math.round(((win.t1 - win.t0 + 1) * k) / 4)))].filter((t) => t <= win.t1);
  }
  const ks: Spot[] = starts.map((ti, k) => ({ ti, row: (k % 2 ? 'SD' : 'BD') as RowTag, v: DEFAULT_VELOCITY }));
  if (!used('BD') && !used('SD') && ks.every((s) => free(s.ti, s.row))) {
    return {
      spots: ks,
      say: total ? [hello, 'Your friend forgot the kick and snare.', 'Allow me.'] : [hello, 'Watch this.'],
      after: yourGo,
      look: { ...lookAt(ks), r0: ri('HT') },
    };
  }

  // Otherwise an idea from Random: for each style and sound, its notes that land on free cells,
  // all the way round when that is at most eight notes (an idea that stops halfway sounds
  // unfinished), else the busiest stretch of half the fabric, up to four. Scored: more notes,
  // a sound the beat doesn't use yet, a sparse stretch; a little chance on top.
  const span = Math.max(4, Math.ceil(n / 2));
  const hitsIn = (t0: number, t1: number) => {
    let c = 0;
    for (let ti = t0; ti <= t1; ti++) for (const lane of Object.values(p.threads[ti].lanes)) c += lane?.slots.filter(Boolean).length ?? 0;
    return c;
  };
  let best: { spots: Spot[]; score: number; fresh: boolean } | null = null;
  const order = STYLES.map((_, i) => i).sort(() => Math.random() - 0.5);
  for (const si of order) {
    const byRow = new Map<RowTag, Spot[]>();
    for (const [key, v] of sketch(p, si)) {
      const [a, r] = key.split(':'), ti = +a, row = r as RowTag;
      if (row === 'CR' || !free(ti, row)) continue; // a lone crash says little
      if (!byRow.has(row)) byRow.set(row, []);
      byRow.get(row)!.push({ ti, row, v: Math.max(0.6, v) });
    }
    for (const [row, cs] of byRow) {
      cs.sort((a, b) => a.ti - b.ti);
      let pick: Spot[] = cs.length <= 8 ? cs : [];
      if (!pick.length) for (let i = 0; i < cs.length; i++) {
        const w = cs.slice(i).filter((c) => c.ti < cs[i].ti + span).slice(0, 4);
        if (w.length > pick.length) pick = w;
      }
      if (!pick.length) continue;
      const fresh = !used(row);
      const t0 = pick[0].ti, t1 = pick[pick.length - 1].ti;
      const density = hitsIn(t0, t1) / (t1 - t0 + 1);
      const score = Math.min(4, pick.length) * 2 + (pick.length >= 2 ? 2 : 0) + (fresh ? 4 : 0) - density + Math.random() * 1.5;
      if (!best || score > best.score) best = { spots: pick, score, fresh };
    }
  }
  // Nothing from any style (a very full beat): any free cells on group starts, then anywhere,
  // in the sound with the most room.
  if (!best) {
    const rowsByRoom = ROWS.filter((r) => r !== 'CR' && engine.has(r))
      .map((row) => ({ row, cells: [...starts, ...p.threads.keys()].filter((ti, k, a) => a.indexOf(ti) === k && free(ti, row)) }))
      .filter((x) => x.cells.length)
      .sort((a, b) => b.cells.length - a.cells.length);
    if (rowsByRoom.length) {
      const { row, cells } = rowsByRoom[0];
      const spots = cells.slice(0, 3).sort((a, b) => a - b).map((ti) => ({ ti, row, v: DEFAULT_VELOCITY }));
      best = { spots, score: 0, fresh: !used(row) };
    }
  }
  if (!best) {
    const half = Math.ceil(n / 2) - 1;
    return {
      spots: [],
      say: [hello, 'Whoa, your friend gave you a shockwave!'],
      after: `Nothing for me to add lol. Just ${tapWord()} a thread to add a beat, and again to take it away.`,
      look: { t0: 0, t1: half, r0: ri('HT'), r1: ROWS.length - 1 },
    };
  }
  // What they make of the beat, by how many notes it has a thread (the shockwave is for the
  // really packed ones), then what they'll do: something new, or something in the room left.
  const perThread = total / n;
  const take = perThread >= 4 ? one(['Whoa, your friend gave you a shockwave!', 'Whoa. Your friend went all out.'])
    : perThread >= 2.2 ? one(['Busy one!', "Your friend didn't hold back.", 'Ooh, a lot going on here.'])
    : perThread >= 1 ? one(['Nice groove your friend sent.', "Your friend's got taste.", 'Ooh, I like this one.'])
    : one(['Your friend left some room.', 'Ooh, room to play.', 'A nice light one.']);
  const doing = perThread >= 2.2 ? one(["I'll squeeze something in.", 'Let me squeeze one in.'])
    : best.fresh ? one(['It could use something new.', 'Let me throw in a little extra.'])
    : one(['Allow me.', 'Let me add a little something.']);
  return { spots: best.spots, say: [hello, `${take} ${doing}`], after: yourGo, look: lookAt(best.spots) };
}

/** Where the camera looks to show threads t0..t1 and rows r0..r1 (with a row's room around
 * them, and the numbers when they're near the bottom), as big as fits, up to 2.4×. The view
 * never shows past the edges of the grid. B, the screen point it works around, is the middle. */
function viewOf(t0: number, t1: number, r0: number, r1: number) {
  const L = layout, c = canvas.getBoundingClientRect(), st = stage.getBoundingClientRect();
  const left = st.left, right = Math.min(st.right, c.left + L.width), top = st.top;
  const bottom = Math.min(st.bottom, c.top + L.bandTop + L.bandH + 10);
  const x0 = Math.max(left, c.left + (t0 === 0 ? 0 : L.xs[t0] - L.colW * 0.6));
  const x1 = Math.min(right, c.left + L.xs[t1] + L.colW + 10);
  const y0 = Math.max(top, c.top + L.top + L.rowH * (r0 - 0.7));
  const y1 = r1 >= ROWS.length - 3 ? bottom : c.top + L.top + L.rowH * (r1 + 1.7);
  const bx = innerWidth / 2, by = innerHeight / 2;
  const s = Math.max(1, Math.min(2.4, innerWidth / (x1 - x0), innerHeight / Math.max(1, y1 - y0)));
  const hw = innerWidth / (2 * s), hh = innerHeight / (2 * s);
  const fit = (v: number, lo: number, hi: number) => (lo > hi ? (lo + hi) / 2 : Math.max(lo, Math.min(hi, v)));
  return { s, ax: fit((x0 + x1) / 2, left + hw, right - hw), ay: fit((y0 + y1) / 2, top + hh, bottom - hh), bx, by };
}

/** A fabric this long (in seconds) or longer doesn't wait to come round before they speak. */
const GUIDE_LONG = 5;
const guideBusy = () => playId !== items[cur].id || tableOpen || fibre || anySel() || document.hidden || welcoming;
const roundSeconds = () => pattern().threads.length * scheduler.threadDur();
function guideRound(time: number) {
  if (!guide || guide.step !== 'armed' || roundSeconds() > GUIDE_LONG) return;
  if (time - scheduler.startTime < 3) return; // after the beat has come round once (and at least 3 s)
  if (guideBusy()) return; // busy: a later round
  startGuide();
}

function startGuide() {
  const g = guide!;
  g.step = 'talk';
  store.setItem(GUIDE_KEY, '1');
  const p = pattern(), n = p.threads.length, d = scheduler.threadDur(), R = n * d;
  g.round = R;
  g.friend = notesIn(p);
  const CAM = still() ? 0 : 1.1;
  const pace = wordPace();
  // When thread ti next comes round, at or after audio time `after`.
  const occ = (ti: number, after: number) => { const base = lastRound + ti * d; return base + Math.max(0, Math.ceil((after - base - 1e-6) / R)) * R; };
  // A long fabric: their notes go in a stretch of about 3 s that is about to play, so nobody waits
  // a long round for them (on a short one: anywhere).
  let win: { t0: number; t1: number } | undefined;
  // The camera sets off as the second bubble starts ("Watch this."), and their notes can come
  // once it is in, while they finish speaking.
  const camFrom = pace.first + (HELLO.split(/\s+/).length + HELLO_GAP) * pace.step;
  if (R > GUIDE_LONG) {
    const soon = camFrom + CAM;
    const W = Math.max(4, Math.round(3.2 / d));
    let t0 = Math.ceil((((soon - lastRound) % R) + R) % R / d);
    if (t0 + W > n) t0 = 0; // the next round's start
    win = { t0, t1: Math.min(n - 1, t0 + W - 1) };
  }
  const plan = guidePlan(p, win);
  g.after = plan.after;
  // The cloud keeps clear of where their notes go.
  cloud.el.classList.toggle('low', (plan.look.r0 + plan.look.r1) / 2 < ROWS.length / 2);
  void say(plan.say, HELLO_GAP);
  const wordsEnd = pace.first + Cloud.steps(plan.say, HELLO_GAP) * pace.step;
  // Each note lands the next time its thread comes round once the camera is in, in order, as the
  // music books it (so a tempo or thread change meanwhile still lands them on the beat). On a very
  // short loop (under 1.6 s) each is at least 0.4 s after the one before, so they spread over
  // several rounds and each one is seen and heard; otherwise neighbours may be a sixteenth apart.
  g.minSep = R < 1.6 ? 0.4 : 0.001;
  g.ready = camFrom + CAM + 0.05;
  g.lastPop = -1;
  g.queue = [...plan.spots].sort((a, b) => a.ti - b.ti).map((sp) => ({ ...sp, id: p.threads[sp.ti].id }));
  // When the first will come, to have the camera in just before it.
  const firstPop = g.queue.length ? occ(g.queue[0].ti, g.ready) : camFrom + CAM;
  // One view if every note fits big enough; otherwise the first half, then a pan to the rest.
  const { r0, r1 } = plan.look;
  const spots = g.queue.map((q) => ({ ...q }));
  atAudio(Math.max(camFrom, firstPop - 0.15 - CAM), () => {
    if (guide !== g || g.step !== 'talk') return;
    g.step = 'demo';
    if (still()) return;
    const whole = viewOf(plan.look.t0, plan.look.t1, r0, r1);
    const second = spots.find((x) => x.ti >= n / 2);
    if (whole.s >= 1.5 || !second || second === spots[0]) g.views = [{ fromId: spots[0]?.id ?? -1, view: whole }];
    else g.views = [{ fromId: spots[0].id, view: viewOf(plan.look.t0, spots[spots.indexOf(second) - 1].ti, r0, r1) }, { fromId: second.id, view: viewOf(second.ti, plan.look.t1, r0, r1) }];
    const v = g.views[0].view;
    if (v.s < 1.15) return; // nothing to gain from a push-in
    camera.begin(v.bx, v.by);
    const dpr = window.devicePixelRatio || 1;
    renderer.sharp = Math.max(1, Math.min(Math.max(...g.views.map((x) => x.view.s)), 4 / dpr, Math.sqrt(16e6 / Math.max(1, canvas.offsetWidth * canvas.offsetHeight)) / dpr));
    void camera.go(v.s, v.ax, v.ay, CAM * 1000);
  });
  // With nothing to add: a look round, then hand over. Otherwise, should their notes never come
  // (their threads deleted, say), hand over anyway.
  const giveUp = g.queue.length ? firstPop + 2 * R + 4 : Math.max(camFrom, wordsEnd) + CAM + 2.6;
  atAudio(giveUp, () => { if (guide === g && g.step === 'demo') guideYourGo(); });
}

/** The music books a thread: if it is the next of their notes' threads, that note lands on it. */
function guideThread(id: number, time: number) {
  const g = guide;
  if (!g || g.step !== 'demo' || !g.queue.length || playId !== items[cur].id) return;
  const p = pattern();
  g.queue = g.queue.filter((q) => p.threads.some((t) => t.id === q.id)); // threads deleted meanwhile
  const next = g.queue[0];
  if (!next || next.id !== id || time < g.ready || time < g.lastPop + g.minSep) return;
  g.queue.shift();
  g.lastPop = time;
  engine.play(next.row, next.v, time, false, 1, items[cur].id);
  atAudio(time, () => guidePop(next.id, next.row, next.v));
  const d = scheduler.threadDur(), n = p.threads.length, i = p.threads.findIndex((t) => t.id === id);
  // Pan on to the second view between the last note of the first and the first of the second.
  const after = g.queue[0];
  if (after && g.views[1]?.fromId === after.id) {
    const j = p.threads.findIndex((t) => t.id === after.id);
    const gap = ((((j - i) % n) + n) % n) * d;
    atAudio(time + 0.12, () => { if (camera.active && guide === g) void camera.go(g.views[1].view.s, g.views[1].view.ax, g.views[1].view.ay, Math.max(200, Math.min(600, (gap - 0.3) * 1000))); });
  }
  // The last: they hand over when the round ends (within 0.6 to 1.5 s of it).
  if (!g.queue.length) {
    const toEnd = (n - i) * d;
    atAudio(Math.min(Math.max(time + toEnd, time + 0.6), time + 1.5), () => { if (guide === g && g.step === 'demo') guideYourGo(); });
  }
}
scheduler.onThread = guideThread;

/** How many notes a fabric holds (leaving out the figure's, with notTheirs). */
function notesIn(p: Pattern, notTheirs = false) {
  const theirs = new Set(notTheirs ? guide?.added.map((a) => `${a.id}:${a.row}`) : []);
  let c = 0;
  for (const t of p.threads) for (const [row, lane] of Object.entries(t.lanes)) {
    lane?.slots.forEach((h, k) => { if (h && !(k === 0 && theirs.has(`${t.id}:${row}`))) c++; });
  }
  return c;
}

/** One of the figure's notes pops in, on the beat (its sound was booked just before). */
function guidePop(id: number, row: RowTag, v: number) {
  const g = guide;
  if (!g || g.step !== 'demo') return;
  const p = pattern(), ti = p.threads.findIndex((t) => t.id === id);
  if (ti < 0 || getHit(p, ti, row) || zoomOf(p, ti, row) > 1) return;
  // All their notes are one undo step: each after the first joins it, unless something else
  // has been done since.
  const next = setHit(p, ti, row, { v });
  if (g.hist === history && g.last === history.current) history.amend(next);
  else history.apply(next);
  g.hist = history;
  g.last = history.current;
  g.added.push({ id, row });
  // Ringed like Random's glow on your own notes: theirs, held while they're here.
  view.marks = [...(view.marks ?? []), { threadId: id, row, at: performance.now() }];
  view.marksGone = 0;
  const w = swingOf(row, scheduler.threadDur());
  renderer.pluck(id, 0.8 + 2.2 * v, w.tau, w.freq);
}

/** The demo ends: no more notes, the undo step closes, and the camera pulls back. */
function endDemo(ms: number) {
  const g = guide;
  if (!g) return;
  g.timers.forEach((t) => window.clearTimeout(t));
  g.timers = [];
  g.queue = [];
  g.last = null;
  if (camera.active) {
    if (ms <= 0 || still()) { camera.reset(); renderer.sharp = 1; }
    else void camera.out(ms).then(() => { if (!camera.active) renderer.sharp = 1; });
  }
}

function guideYourGo(ms = 1000) {
  const g = guide;
  if (!g) return;
  endDemo(ms);
  g.step = 'yourgo';
  void say(g.after);
  // If nothing happens for a while, they float off by themselves. They don't come back.
  g.timers.push(window.setTimeout(() => { if (guide === g && g.step === 'yourgo') guideBye(); }, Math.max(14000, 4 * g.round * 1000)));
}

function guidePause() {
  guideBye();
  armGuide(true);
}

function guideBye() {
  endDemo(0);
  guide = null;
  void cloud.leave();
  // Their rings fade as they go.
  if (view.marks?.length && !view.marksGone) {
    const marks = view.marks;
    view.marksGone = performance.now();
    window.setTimeout(() => { if (view.marks === marks) { view.marks = []; view.marksGone = 0; } }, 1000);
  }
}

/**
 * Something the person did, which the figure reacts to once before floating off: drawing or
 * taking away a note (they got it), Random (a remix of their notes), or undoing or clearing
 * their notes away.
 */
function guideHeard(what: 'drew' | 'random' | 'took' | 'cleared') {
  const g = guide;
  if (!g || g.step === 'bye') return;
  if (g.step === 'armed') {
    if (what === 'drew') { guide = null; store.setItem(GUIDE_KEY, '1'); } // found it alone: no guide needed
    return;
  }
  // Clearing away most of a friend's beat: that gets its own reaction.
  if (what === 'cleared') what = g.friend > 0 && notesIn((g.hist ?? history).current, true) <= g.friend / 2 ? 'cleared' : 'took';
  if (what === 'took') {
    const p = (g.hist ?? history).current;
    const gone = g.added.some(({ id, row }) => { const ti = p.threads.findIndex((t) => t.id === id); return ti < 0 || !getHit(p, ti, row); });
    if (!gone) return; // something else was undone
  }
  endDemo(350);
  g.step = 'bye';
  const line = what === 'drew' ? 'Yesss' : what === 'random' ? 'love that'
    : what === 'cleared' ? ['Brutal.', 'Your friend will never know lol.'] : 'fine lol all yours then';
  void say(line).then(() => g.timers.push(window.setTimeout(() => { if (guide === g) guideBye(); }, 1700)));
}

// Once they have started, presses don't cut the show short: it goes on around them (the grid
// reads presses through the camera, point()). Drawing, Random, undoing or clearing their notes
// get a reaction (guideHeard); Stop pauses it (guideWatch).
window.addEventListener('resize', () => { if (camera.active) { camera.reset(); renderer.sharp = 1; } });
/** Each frame: playing stopped (or the page went out of view) cuts the show short; out to the
 * table or into a region, they leave. */
function guideWatch() {
  if (!guide) return;
  // A long fabric: they speak about 3.3 s after Play, without waiting for it to come round.
  if (guide.step === 'armed') {
    if (welcoming) return;
    // Someone who knows their way around: the figure never comes.
    if (tableOpen || fibre || anySel() || view.tool === 'select' || armedSig() !== guide.armedAs) return guideKnows();
    if (scheduler.playing && roundSeconds() > GUIDE_LONG && engine.ctx.currentTime - scheduler.startTime >= 3.3 && !guideBusy()) startGuide();
    return;
  }
  // Stopped (or out of view) mid-show: it pauses, and starts again once the beat has come round
  // after the next Play. Notes they already added stay.
  if ((guide.step === 'talk' || guide.step === 'demo') && !scheduler.playing) return guidePause();
  // Out to the table, into a region, or on to another fabric: the grid they were showing is gone.
  if (tableOpen || fibre || welcoming || playId !== items[cur].id) guideBye();
}

restoreAccent(() => { if (tableOpen && !tableBusy) renderTable(); });
updatePanel();
requestAnimationFrame(frame);

// Development-only handle for automated checks; not present in production builds.
if (import.meta.env.DEV) Object.assign(window, { __rg: { engine, scheduler, view, get history() { return history; }, get items() { return items; }, get layout() { return layout; }, idle: () => { drawnByThem = HINT_NOTES; lastEditAt = -1e9; }, get guide() { return guide; }, camera } });
// ---------------------------------------------------------------- notice preview

// orimonoNotices() in the browser console opens a small panel listing every notice and each of
// its states; pressing one shows it exactly as people see it (same words, from notices.ts, and
// same look), one at a time. Its buttons only close it: nothing is saved, reloaded or fetched.
// Not part of the machine. (neg2sode, 14 Dec 2026)
function openNoticePreview() {
  if (document.getElementById('notice-preview')) return;
  let shown: (() => void) | null = null;
  const clear = () => { shown?.(); shown = null; };
  const card = (id: string, title: string, words: string, buttons: string[]) => {
    const c = noticeCard(id, title, words, buttons.map((label, i) => ({ label, primary: i === 0 })));
    return () => c?.remove();
  };
  const short = (text: string) => { toast(text, 3600000); return () => document.getElementById('toast')?.remove(); };
  // Its own copy of the loading note, never the real one (which goes when loading finishes).
  const loadingCopy = (stage: LoadStage, share: number) => {
    const el = loadingNote.cloneNode(true) as HTMLElement;
    el.id = 'loading-preview';
    el.hidden = false;
    el.classList.remove('leaving');
    fillLoading(el, stage, share);
    document.body.append(el);
    return () => el.remove();
  };
  const apology = (w: { title: string; why: string; safe: string; reload: boolean }) => {
    if (document.body.classList.contains('load-failed')) return () => {}; // a real one is up
    fillLoadFailure(w, 'Details: (a preview from orimonoNotices())');
    $('load-failed').hidden = false;
    return () => { $('load-failed').hidden = true; };
  };
  const newer = (what: LinkOrFile, how: NewerState) => {
    const c = newerCard(what, how, undefined, true);
    return () => c?.remove();
  };
  const groups: [string, [string, () => () => void][]][] = [
    ['Loading', [
      ['Loading, no wait yet', () => loadingCopy('quiet', 0.1)],
      ['Waiting on Play', () => loadingCopy('first', 0.4)],
      ['Ready to play', () => loadingCopy('ready', 1)],
      ['The rest on their way', () => loadingCopy('rest', 0.39)],
    ]],
    ['Sound while playing', [
      ['Held back', () => { soundNote('held'); return clearSoundNote; }],
      ['Still won\u2019t start', () => { soundNote('stuck'); return clearSoundNote; }],
      ['Another app took it', () => { soundNote('taken'); return clearSoundNote; }],
    ]],
    ['Short notes', [
      ['Damaged link', () => short(NOTICE.linkDamaged)],
      ['Table full (link)', () => short(NOTICE.linkTableFull)],
      ['Unreadable file', () => short(NOTICE.fileUnreadable)],
      ['Recording waits', () => short(NOTICE.recordingWaits)],
      ['Recording: no sounds', () => short(NOTICE.recordingNoSounds)],
      ['Recording failed', () => short(NOTICE.recordingFailed('RangeError', true))],
    ]],
    ['Cards', [
      ['Can\u2019t save: blocked', () => card('save-note', NOTICE.storage.title, NOTICE.storage.words('blocked'), ['Save project', 'OK'])],
      ['Can\u2019t save: full', () => card('save-note', NOTICE.storage.title, NOTICE.storage.words('full'), ['Save project', 'OK'])],
      ['Newer: fetching', () => newer('link', 'fetching')],
      ['Newer: ready', () => newer('link', 'ready')],
      ['Newer: offline', () => newer('link', 'not-reached')],
      ['Newer: damaged link', () => newer('link', 'up-to-date')],
      ['Newer: no offline copy', () => newer('link', 'plain')],
      ['Newer: project file', () => newer('project', 'ready')],
    ]],
    ['Sounds didn\u2019t load', [
      ['Download failed', () => apology(NOTICE.loadFailed.download(false))],
      ['Offline', () => apology(NOTICE.loadFailed.download(true))],
      ['Can\u2019t play them', () => apology(NOTICE.loadFailed.cantPlay)],
    ]],
    ['New version', [
      ['Dot and menu', () => {
        brand.classList.add('update');
        $('update').hidden = false;
        if (menu.hidden) brand.click();
        return () => { closeMenu(); if (!updateReady) { brand.classList.remove('update'); $('update').hidden = true; } };
      }],
    ]],
  ];
  // A list to pick from; once one is picked the panel shrinks to a bar (‹ name › · list · ✕),
  // so it doesn't cover the notice, and ‹ › step through them all.
  const all = groups.flatMap(([, entries]) => entries);
  const panel = document.createElement('div');
  panel.id = 'notice-preview';
  panel.innerHTML = '<div class="picker-head"><span>Notices</span><button class="np-close" aria-label="Close">\u2715</button></div>'
    + '<div class="np-bar"><button class="np-prev" aria-label="Previous">\u2039</button><span class="np-name"></span><button class="np-next" aria-label="Next">\u203a</button>'
    + '<button class="np-list">List</button><button class="np-close" aria-label="Close">\u2715</button></div><div class="np-items"></div>';
  const list = panel.querySelector('.np-items')!;
  let at = -1;
  const pick = (i: number) => {
    clear();
    at = (i + all.length) % all.length;
    const [label, show] = all[at];
    panel.querySelector('.np-name')!.textContent = `${label} (${at + 1}/${all.length})`;
    panel.classList.add('stepping');
    panel.classList.toggle('low', label === 'Dot and menu'); // the menu needs the top
    shown = show();
  };
  for (const [title, entries] of groups) {
    const h = document.createElement('div');
    h.className = 'np-group';
    h.textContent = title;
    list.append(h);
    for (const [label] of entries) {
      const b = document.createElement('button');
      b.textContent = label;
      b.onclick = () => pick(all.findIndex(([l]) => l === label));
      list.append(b);
    }
  }
  panel.querySelector<HTMLButtonElement>('.np-prev')!.onclick = () => pick(at - 1);
  panel.querySelector<HTMLButtonElement>('.np-next')!.onclick = () => pick(at + 1);
  panel.querySelector<HTMLButtonElement>('.np-list')!.onclick = () => { clear(); panel.classList.remove('stepping', 'low'); };
  for (const c of panel.querySelectorAll<HTMLButtonElement>('.np-close')) c.onclick = () => { clear(); panel.remove(); };
  // Presses on the panel stay on the panel (they'd otherwise wake the sound, close menus…).
  for (const t of ['pointerdown', 'keydown', 'click'] as const) panel.addEventListener(t, (e) => e.stopPropagation());
  document.body.append(panel);
}

// For tracking down sound trouble: type orimonoSound() in the browser console.
Object.assign(window, {
  // To check every notice's words and look: orimonoNotices() opens a panel to show each one.
  orimonoNotices: () => { openNoticePreview(); return 'Pick a notice in the panel to see it as people do.'; },
  // To see the first launch again (the bloom and the welcome): type orimonoWelcome() in the console.
  // For trying accent colours: orimonoAccent() opens a small picker; orimonoAccent('#8bc0bc') sets one directly.
  orimonoAccent: (hex?: string) => { if (hex) setAccent(hex); else openPicker(); },
  orimonoWelcome: () => { store.removeItem(WELCOME_KEY); store.removeItem(GUIDE_KEY); location.reload(); }, // the guide comes after it
  // To see Orimono as someone new does, on a slow connection (Mbps); your own beats are left alone.
  orimonoFirstVisit: (mbps = 1) => {
    if (!(mbps > 0)) return 'Give a speed in Mbps, like orimonoFirstVisit(1).';
    if (items.length && !stale) saveNow();
    startFirstVisit(mbps);
    return 'Opening as on a first visit…';
  },
  // To see the first-time guide again: orimonoGuide() plays the beat, and the figure speaks once it has come round.
  orimonoGuide: () => {
    store.removeItem(GUIDE_KEY);
    guideBye();
    armGuide();
    if (!scheduler.playing) togglePlay();
    return 'The guide speaks once the beat has come round.';
  },
  orimonoSound: () => ({
    audio: engine.ctx.state, clock: engine.ctx.currentTime, sampleRate: engine.ctx.sampleRate, soundsLoaded: engine.loaded,
    ...engine.info(), playing: scheduler.playing, tempo: scheduler.bpm?.(), fabrics: items.length,
    quietRows: ROWS.filter((t) => !audible(mixOf(items[cur]), t)), levels: mixOf(items[cur]),
  }),
});
