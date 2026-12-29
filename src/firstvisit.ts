// orimonoFirstVisit() in the browser console: see Orimono as someone new does, on a slow
// connection, without losing anything of your own. For that one opening the page reads and writes
// nothing kept on the device (storage.ts works from memory, the kept sounds are left alone), and
// the sounds come through a pipe of the speed asked for. A refresh is back to normal.
// (neg2sode, 29 Dec 2026)

const KEY = 'orimono.firstvisit';
const LATENCY_MS = 200;

/** The pretend first visit's speed in megabits a second; 0 for an ordinary opening. */
export const firstVisit = (() => {
  try {
    const mbps = Number(sessionStorage.getItem(KEY)) || 0;
    sessionStorage.removeItem(KEY); // this opening only
    return mbps;
  } catch { return 0; }
})();
if (firstVisit) console.info(`Orimono as on a first visit, sounds at ${firstVisit} Mbps. Nothing made here is kept; refresh to go back to your own beats.`);

/** Open the page again as a first visit (no shared link in the address). */
export function startFirstVisit(mbps: number) {
  sessionStorage.setItem(KEY, String(mbps));
  window.history.replaceState(null, '', location.pathname + location.search);
  location.reload();
}

const wait = (ms: number) => new Promise<void>((done) => { window.setTimeout(done, ms); });
let free = 0; // when the pipe, shared by all the downloads, has room again

/** fetch, or on a pretend first visit fetch through the slow pipe. */
export async function pipedFetch(url: string, init?: RequestInit): Promise<Response> {
  if (!firstVisit) return fetch(url, init);
  await wait(LATENCY_MS);
  const res = await fetch(url, init);
  if (!res.body) return res;
  const reader = res.body.getReader(), perMs = (firstVisit * 1e6) / 8 / 1000;
  const slow = new ReadableStream<Uint8Array>({
    async pull(to) {
      const { done, value } = await reader.read();
      if (done) return to.close();
      for (let at = 0; at < value.length; at += 2048) {
        const piece = value.subarray(at, at + 2048), now = performance.now();
        free = Math.max(free, now) + piece.length / perMs;
        await wait(free - now);
        to.enqueue(piece);
      }
    },
    cancel: (why) => reader.cancel(why),
  });
  return new Response(slow, { status: res.status, statusText: res.statusText, headers: res.headers });
}
