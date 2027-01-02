# Orimono

*織物, woven cloth.* A drum machine whose grid is made of rubber: a familiar 16-step grid of coloured threads
that you stretch, cut and regroup into any length, so you can wander from 4+4+4+4 to something like
62 = 18+15+14+15 one cell at a time. Hits are beads on vibrating threads.

## Run it

```sh
npm install
npm run dev        # then open the address it prints (usually http://localhost:5173)
```

Other commands:

- `npm test` — model, colour and Random tests (Vitest)
- `npm run build` — type-check and build to `dist/`
- `npm run kit` — rebuild the sample kit in `public/kit/` from the libraries in the project folder
  (needs `sox` and `ffmpeg`; the row picks live at the top of `tools/build_kit.py`)

## Using it

- **Draw (D):** tap a cell to add or remove a hit. Swipe to paint: the first cell decides fill or erase.
  Hold still ~0.4 s, then pull sideways to pluck: the further you pull, the louder the hit.
- **Group bars in Draw:** click a group's coloured bar to nudge it to a nearby colour (each click, the next nearest).
- **Select (S, or hold Shift):** drag a rectangle in the grid (Clear, Copy, Paste, Random),
  or click/drag the coloured bars under the numbers to pick groups (Merge, Duplicate, Delete, drag to move).
- **Moving beats:** with Select, drag from inside the box you picked; its beats go along, to other threads or other
  instruments. Drag from outside it to pick afresh. Pasted beats are picked where they land, ready to drag.
- **Copy / Paste (⌘C / ⌘V):** copies the selection, or the whole fabric if nothing is selected. A copied selection
  lands at the top left of the next one. Copied groups take the place of the picked groups, length and colour too, or with nothing
  selected are added at the front. Copied rows bring their levels when pasted onto picked rows: undo once to keep just the levels; a copied fabric takes the place of the one you're on (groups, colours and
  notes, and its own tempo and levels if its bow is cut). Both work from one fabric to another.
- **Number strip:** hover a number for "+" (add an empty cell after it, top half) and "–" (delete it, bottom half).
  Hover between two numbers: ✂ splits a group there, ⋈ merges two groups. The "+" at either end adds a new group;
  press it again in the same place to add cells to that group.
- **Row names:** with Select, click a row's name for its level fader, mute and solo. Levels follow the same string as the
  tempo: tied fabrics share the table's, and one whose bow is cut has its own.
- **Random:** fills your groups (or the selection) with a beat in one of twelve styles, a different one each press
  (Shift-click: the same style again). Notes you drew yourself stay.
- **Tempo knob:** drag up or right for faster, down or left for slower (Shift for fine), or scroll.
  Or tap a steady beat on it: from the third tap, the tempo follows, to one decimal from the 8th. To start right on a beat of the music, hold Play (or Space) down and let go on the beat. Double-tap the number to type an exact tempo.
- Space: Play/Stop · ⌘S / ⌘O: save / open the project · ⌘Z / ⇧⌘Z: undo/redo · Delete: clear selection · M: merge · ⌘D: duplicate · Esc: deselect.
- Everything autosaves in the browser. Click the length readout to start a fabric from scratch
  (with only one fabric, that resets the tempo and row levels too). On the table, the same readout clears the
  table to one new fabric and resets the tempo and levels; the drawer is kept.
- **Save and open a project:** press the name, **Orimono**, for Save project, Open project and About the sounds.
  Saving downloads a `.orimono` file holding the table, the drawer, the tempo and the row levels (not the undo
  history). Opening one asks first, then replaces all of that. You can also drop a file onto the window.
  It's the way to move work between browsers and devices, and a safety net if the browser clears its storage.
- **Export WAV / Export MIDI** (same menu): what Play plays, one time round: the open fabric, or on the table every
  fabric in order. The WAV is recorded with the same sounds and levels you hear, as a seamless loop; the MIDI holds
  the notes on drum channel 10 (General MIDI drums), strengths as velocities, with each fabric's tempo.
- **Share:** opens the share sheet where the browser has one (or else copies) with a link that holds the open fabric (its beat, tempo and row levels; not the sounds). Opening a link
  adds that fabric at the end of the table, its bow cut if its tempo or levels differ from the table's, so it sounds as it did
  where it was made; tie the bow to make it part of your table. Nothing is sent to a server: the beat is in the address itself.
- The first launch shows a short welcome; `orimonoWelcome()` in the browser console shows it again.
- After Play, someone behind a speech cloud shows how to draw once: the view pushes in on a corner and they add a few notes on the beat (only adding, on a friend's beat). `orimonoGuide()` shows it again.
- The interface is neutral grey so that the threads' colours stand out; `orimonoAccent()` in the console opens a
  small picker for trying other accent colours.
- One red marks only what removes things (Clear, deleting a thread, emptying the bin); trouble is never red: a
  notice about it is calm grey words, with the accent on what to do.
- Every notice says what to do, and shows only when something really won't work; `orimonoNotices()` in the console
  opens a panel to see each one (and each of its states) as people do, and `orimonoSound()` reports on the sound.
- The sounds the opening beat needs load first, and Play turns on as soon as they're in. A small line at the bottom
  says so meanwhile; only when Play is there and still off does it become a full bar, which fills up to Play turning on.
- `orimonoFirstVisit()` in the console opens Orimono as someone new sees it, on a slow connection (1 Mbps, or the
  speed given: `orimonoFirstVisit(0.3)`), without touching what you have; refresh to go back.

### Three levels: fibres, threads, fabrics

The button at the top right shows where you are and where a press takes you.

- **Fibres:** select some cells and press the button (or Enter) to go inside them. Each thread there is split into
  finer steps (×2 to ×7, chosen with the stepper), for rolls, triplets and polyrhythms. Draw on the fibres, press
  Play to hear just that region once, and use the tempo knob to listen slower. Press outside, or Esc, to come back.
  Out among the threads a region shows as a soft patch: press it to go in.
- **Fabrics:** one whole screen of threads is a fabric. Press the right half of the button to zoom out to the table,
  where fabrics lie side by side in playing order, each as wide as it is long in time. Split cells show their fibres. Click a fabric to go in; click
  its number to pick it; drag it by its number or its cloth to move it (on a touchscreen, rest a finger on the cloth
  first). On a computer, ⌘/Shift-click or drag a box over the bare table to pick several, ⌘A for all. The dashed "+"
  adds a new fabric of 4+4+4+4 and goes straight into it.
- **The bin:** the grey can in the table's bottom-right corner. Drop fabrics on it to throw them away; press it to
  look inside and put one back where it was; Empty bin (it asks once more) is the only way anything is gone for good.
  Play runs a shuttle through all of them, round and round, from wherever the shuttle rests (drag it to choose).
  Among the threads, the left half of the button slides on to the next fabric.
- **Playing the table:** Play on the table runs through every fabric, round and round. Go into one and the music
  carries on unbroken, and the view slides on to the next fabric when the music gets there. It waits while you are
  in the middle of something (drawing, a selection, inside a region). To loop one fabric, press Stop and then Play inside it.
- **Tempo on the table:** the thread along the top carries the table's tempo to every fabric through a tie with a
  bow. Pick a fabric's number, then press its bow to cut it: that fabric keeps a tempo of its own, set inside it
  with the tempo knob. Press again to tie it back. (Unpicked, the bow is just there to be plucked.)
- **The drawer:** scroll up over the toolbar (on a touchscreen: swipe down on it), or press the drawer's handle, to
  pull it out. Drag a fabric onto it, open or shut, to keep a copy there (the fabric stays on the table);
  drag a stored fabric back down for a copy on the table.

## Code map

| File | What it does |
|---|---|
| `src/model.ts` | The pattern and every edit (pure functions), dye shelf colour rules |
| `src/colour.ts` | OKLab colour distance, for nudging colours |
| `src/history.ts` | Undo/redo, one gesture per step |
| `src/picker.ts` | The accent picker (console only) |
| `src/link.ts` | A fabric packed into a link, and back |
| `src/project.ts` | The project file (`.orimono`): save, open, strict checks |
| `src/export.ts` | Export WAV (rendered offline, seamless loop) and MIDI |
| `src/confetti.ts` | The confetti for the gift box |
| `src/random.ts` | Random fill into the user's groups (twelve styles) |
| `src/audio.ts` | Sample playback: velocity → strength, random takes, spill-over, choke, and fast playing (below) |
| `src/scheduler.ts` | Lookahead scheduler on the audio clock |
| `src/layout.ts` | Geometry and hit-testing |
| `src/render.ts` | Canvas drawing: strings, beads, string physics, number strip |
| `src/notices.ts` | The words of every notice, shared by the app and `orimonoNotices()` |
| `src/storage.ts` | Saving to the browser, working on from memory when it's blocked or full |
| `src/firstvisit.ts` | `orimonoFirstVisit()`: a pretend first visit, from memory and through a slow pipe |
| `src/main.ts` | Wiring: controls, gestures, keyboard, autosave |
| `tools/build_kit.py` | Builds `public/kit/` (trimmed FLAC, Opus copies, manifest with file fingerprints) from the source libraries |
| `public/sw.js` | Service worker: opens from the device (offline too), fetches a new version in the background and says when it's ready; the way to switch it off is in its header |
| `public/icons/` | The icon (the bow on the accent): SVG for tabs, PNGs for older browsers and home screens |

## Sounds

Drums (mixed from their per-microphone recordings to stereo, EQ'd towards a sound picked by ear,
some shortened; see `tools/drums.py`):

- Kick, crash, high tom: [MuldjordKit](https://www.drumgizmo.org/wiki/doku.php?id=kits:muldjordkit)
  by Lars Muldjord and the DrumGizmo team — [CC-BY 4.0](https://creativecommons.org/licenses/by/4.0/)
- Hi-hats, floor tom: [DRSKit](https://www.drumgizmo.org/wiki/doku.php?id=kits:drskit)
  by the DrumGizmo team (Lars Muldjord, Bent Bisballe Nyeng) and Jes Eiler of DRSDrums —
  [CC-BY 4.0](https://creativecommons.org/licenses/by/4.0/)
  (both from the [SFZ Instruments](https://sfzinstruments.github.io/drums) conversions)
- Ride: [Big Rusty Drums](https://sfzinstruments.github.io/drums/big_rusty_drums) by Karoryfer Samples — CC0
- Snare: [Virtuosity Drums](https://github.com/sfzinstruments/virtuosity_drums)
  by Versilian Studios and Karoryfer Samples — CC0

Percussion, all CC0: [VCSL](https://github.com/sgossner/VCSL) by Versilian Studios, and
[FreePats World Percussion](https://freepats.zenvoid.org/Percussion/world-and-rare-percussion.html) (egg shaker).

Changes made to all of them: hits trimmed, mixed to stereo, EQ'd, some shortened, levels set.
### Fast playing

Hits that come faster than a person could play them are not just the same sample cut short again and again:

- **More players join in.** On most rows a second player (for claps up to four) takes turns with the first, each a
  little early or late, with a pitch and a place in the stereo of their own. Your rhythm stays as drawn.
- **The snare rolls:** from 150 BPM on every thread it eases into lighter strokes that buzz on into each other,
  complete at 230. The first hit and accents stay full.
- **Two crashes,** left and right, take turns, and both ring on.

What counts is the time between hits, so a split thread at a slow tempo does the same. The settings are at the top of
`src/audio.ts`.

The processed sounds in `public/kit/` are under the same licences as their sources.

`tools/build_kit.py` builds `public/kit/` (trimmed FLAC + `manifest.json`) from those libraries, which live
outside this repo (`npm run kit`).

## Deploying

Every push to `main` runs the tests, builds, and publishes to GitHub Pages via
`.github/workflows/deploy.yml` (repo Settings → Pages → Source: GitHub Actions).
