// The words of every notice, in one place: what Orimono shows, and what orimonoNotices() in the
// browser console previews. The rule (neg2sode, 14 Dec 2026): each says what to do, and shows
// only when something really won't work, whatever is tried.

import { FILE_EXT, MAX_FABRICS } from './project';

export type LinkOrFile = 'link' | 'project';
/** How fetching a newer Orimono went: still fetching, ready, this is the newest, or not reached. */
export type NewerState = 'fetching' | 'plain' | 'ready' | 'up-to-date' | 'not-reached';

export const NOTICE = {
  loading: (done: number, total: number) => `Loading sounds… ${done}/${total}`,
  loadingRest: (done: number, total: number) =>
    `The rest of the sounds are on their way (${done}/${total}). Each joins in as soon as it arrives.`,

  sound: {
    held: 'Orimono is playing, but the browser is holding the sound back. Tap or click anywhere to let it through.',
    stuck: 'The sound still won’t start. Press Stop, then Play, to start it afresh.',
    taken: 'Another app took over the sound (a call, an alarm, Siri, or other audio), so Orimono stopped. Press Play when it has finished.',
  },

  linkDamaged: 'This link couldn’t be opened: part of it is missing, which happens when a link is cut short as it’s copied. Copy the whole link again, or ask for it again.',
  linkTableFull: `The table is full (${MAX_FABRICS} fabrics), so the linked beat wasn’t added. Throw some fabrics in the bin or put them in the drawer, then refresh the page and it comes in.`,
  fileUnreadable: `This file couldn’t be opened: it isn’t an Orimono project, or part of it is missing. Choose a file saved with Save project (its name ends in ${FILE_EXT}).`,

  recordingWaits: 'Waiting for the rest of the sounds to arrive, then recording…',
  recordingNoSounds: 'The sounds didn’t load, so nothing could be recorded. Reload the page (the message above explains), then export again.',
  recordingFailed: (why: string, wholeTable: boolean) =>
    `The recording couldn’t be made (${why}). Please try again${wholeTable ? '; if it keeps failing, record one fabric instead of the whole table, which needs less memory' : ', or reload the page and try once more'}.`,

  // Cards: a title and words (HTML: only <strong> is used).
  keep: {
    title: 'Welcome back',
    words: 'Some browsers, Safari among them, clear what a website keeps when it isn’t opened for 7 days, and that would include the beats here. To keep them for sure, save the project as a file: it opens again with <strong>Open project</strong> behind the name.',
  },
  storage: {
    title: 'Orimono can’t save here',
    words: (why: 'blocked' | 'full') => `${{
      blocked: 'This browser isn’t letting Orimono keep anything (a private window, or a setting that blocks website data), so your beats will be gone when this page closes.',
      full: 'This device’s storage for websites is full, so Orimono couldn’t save your latest changes, and they’ll be gone when this page closes.',
    }[why]} To keep them, save the project as a file: it opens again with <strong>Open project</strong> behind the name.`,
  },
  newer: {
    title: 'A newer Orimono is needed',
    words: (what: LinkOrFile, how: NewerState) => {
      const after = what === 'link' ? ', and the beat opens.' : ', then open the file again.';
      const made = `This ${what} was made by a newer version of Orimono`;
      switch (how) {
        case 'fetching': return `${made}. It’s being fetched now (this needs a connection); when it’s ready, press Reload${after}`;
        case 'plain': return `${made}. Press Reload to get it${after}`;
        case 'ready': return `${made}, and it’s ready now. Press Reload${after}`;
        case 'not-reached': return `${made}, and it couldn’t be fetched just now (no connection?). Press Reload when you’re online${after}`;
        case 'up-to-date': return what === 'link'
          ? 'This link looks as if a newer Orimono made it, but this is already the newest one, so the link is probably damaged. Copy the whole link again, or ask for it again.'
          : 'This file looks as if a newer Orimono saved it, but this is already the newest one, so the file is probably damaged. Try another copy of it.';
      }
    },
  },

  // The full-screen apology when the sounds don't load. `reload`: whether Reload can help.
  loadFailed: {
    download: (offline: boolean) => ({
      title: 'Sorry, the sounds didn’t load',
      why: offline
        ? 'Your device seems to be offline. Orimono downloads its drum sounds the first time it opens on a device (and again when they change), so it needs a connection for that.'
        : 'Orimono downloads its drum sounds the first time it opens on a device (and again when they change), and this time the download didn’t finish. Usually that is a weak or dropped connection, or the page was put away while it was loading.',
      safe: 'Your beats are safe. <strong>Please reload the page</strong> to try again.',
      reload: true,
    }),
    cantPlay: {
      title: 'Sorry, this browser can’t play Orimono’s sounds',
      why: 'The sounds arrived, but this browser can’t play them, and reloading won’t change that.',
      safe: 'Your beats are safe. <strong>Please open Orimono in an up-to-date browser</strong> (Safari, Chrome, Firefox or Edge).',
      reload: false,
    },
  },
};
