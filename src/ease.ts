// Things that come and go do it softly: what appears fades in, what goes fades out where it was, and
// what stays glides to its new place. The page itself changes at once (so a press, or a test, always meets
// things as they are); only the picture catches up. Nothing here runs with "less motion" on.

const MS = 200, EASE = 'cubic-bezier(0.3, 0.8, 0.3, 1)';
const still = () => matchMedia('(prefers-reduced-motion: reduce)').matches || document.hidden;

/** Fade an element in, from `dx`, `dy` px away. */
export function fadeIn(el: HTMLElement, dx = 0, dy = 0) {
  if (still()) return;
  el.animate([{ opacity: 0, translate: `${dx}px ${dy}px` }, { translate: '0 0' }], { duration: MS, easing: EASE });
}

/** How an element looks and where it is, noted while it can still be seen. */
const lookOf = (el: HTMLElement) => {
  const s = getComputedStyle(el);
  return { box: el.getBoundingClientRect(), display: s.display === 'inline' ? 'block' : s.display, font: s.font, color: s.color, opacity: s.opacity, space: s.whiteSpace };
};

/** Leave a picture of an element where it was, and fade that out. Call it just before the element goes, or with how it looked. */
export function fadeOut(el: HTMLElement, into = el.parentElement, was = lookOf(el)) {
  const { box } = was;
  if (still() || !into || !box.width) return;
  const pic = el.cloneNode(true) as HTMLElement;
  const values = el.querySelectorAll('input'); // a copy forgets where its faders stood
  pic.querySelectorAll('input').forEach((f, i) => { f.value = values[i].value; });
  pic.classList.add('ghost-out');
  pic.setAttribute('aria-hidden', 'true');
  pic.inert = true;
  pic.hidden = false;
  // It stays among its own kind, so the same styles apply; but out of the flow, and out of reach.
  for (const [k, v] of Object.entries({ position: 'fixed', left: `${box.left}px`, top: `${box.top}px`, right: 'auto', bottom: 'auto', width: `${box.width}px`, height: `${box.height}px`,
    display: was.display, visibility: 'visible', font: was.font, color: was.color, margin: '0', transform: 'none', 'box-sizing': 'border-box', 'max-width': 'none', 'white-space': was.space, 'pointer-events': 'none' })) pic.style.setProperty(k, v, 'important');
  into.append(pic);
  const a = pic.animate([{ opacity: was.opacity }, { opacity: 0 }], { duration: MS * 0.75, easing: 'ease-out', fill: 'forwards' });
  a.onfinish = a.oncancel = () => pic.remove();
}

/** Make a change to a row of things, and ease every one of them from how it was to how it is. */
export function easeRow(row: HTMLElement, pick: string, change: () => void) {
  if (still()) return change();
  const all = [...row.querySelectorAll<HTMLElement>(pick)].filter((el) => !el.closest('.ghost-out'));
  const home = row.getBoundingClientRect();
  const seen = (el: HTMLElement) => !!el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden';
  const was = all.map((el) => ({ el, seen: seen(el), look: lookOf(el) }));
  change();
  const now = row.getBoundingClientRect();
  for (const { el, seen: before, look } of was) {
    const { box } = look;
    for (const a of el.getAnimations()) if (a.id === 'ease-row') a.cancel();
    const after = seen(el);
    if (before && !after) fadeOut(el, el.closest<HTMLElement>('.length-wrap, .zoom-wrap') ?? row, look);
    else if (after && !before) fadeIn(el, 8);
    else if (after) {
      const b = el.getBoundingClientRect();
      // Kept at its right end if it only changed width: that is the side this row is lined up on.
      const same = Math.abs(box.right - b.right) < 1, dx = same ? 0 : box.left - home.left - (b.left - now.left), dy = box.top - home.top - (b.top - now.top);
      if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) el.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }], { id: 'ease-row', duration: MS, easing: EASE });
    }
  }
}
