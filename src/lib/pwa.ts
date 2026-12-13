import { registerSW } from 'virtual:pwa-register';
import { base } from '$app/paths';

/**
 * Keeping an installed home-screen app up to date.
 *
 * THE PROBLEM. A PWA on an iPhone home screen is not a page you reload. iOS
 * suspends the web view rather than closing it, so tapping the icon often
 * resumes exactly where you were — days-old code included. The service worker
 * only looks for a new build when the page loads, and that load may never come.
 * The result is an app that silently runs a version from last month while the
 * deploy that fixed something sits on GitHub Pages, already live, unreachable.
 *
 * THE FIX, in three parts:
 *  1. Ask the service worker to check for a new build on a timer, and every
 *     time the app comes back to the foreground.
 *  2. Install what it finds at a moment that cannot cost anything — when the
 *     app is returning to the foreground, never while it is being used.
 *  3. Give the user a button, because "is this the new one?" deserves a real
 *     answer rather than faith.
 *
 * The reload is the part to be careful with. vite-plugin-pwa's 'autoUpdate'
 * mode reloads the moment a new worker takes control, which was harmless when
 * updates were only ever discovered during startup — and would not be once we
 * start checking every half hour. A reload landing mid-sentence would throw
 * away whatever was in the capture box. So this uses 'prompt' registration and
 * chooses the moment itself; nothing here ever prompts.
 */

/** Baked in at build time; see `define` in vite.config.ts. */
export const BUILD_TIME: string = __APP_VERSION__;

/**
 * Survives the reload that installing an update performs, so the app can say
 * "that just happened" on the other side of it.
 *
 * localStorage rather than sessionStorage: a service worker takeover can
 * replace the page in ways that do not always preserve a session, and a missed
 * confirmation is a worse failure here than a stale flag. It is read once and
 * cleared immediately.
 */
const UPDATED_KEY = 'freetime.justUpdated';

/** How often to ask, while the app is actually in front. */
const CHECK_EVERY_MS = 30 * 60 * 1000;

export type UpdateStatus =
  | 'idle'
  | 'checking'
  | 'current'
  | 'ready'
  | 'updating'
  | 'failed';

let status: UpdateStatus = 'idle';
const listeners = new Set<(s: UpdateStatus) => void>();

export function onUpdateStatus(fn: (s: UpdateStatus) => void): () => void {
  listeners.add(fn);
  fn(status);
  return () => listeners.delete(fn);
}

function setStatus(next: UpdateStatus) {
  status = next;
  for (const fn of listeners) fn(next);
}

let registration: ServiceWorkerRegistration | undefined;
let applyUpdate: ((reload?: boolean) => Promise<void>) | undefined;

/**
 * Set while a handover is in flight, so the controllerchange that the handover
 * itself causes cannot re-enter apply() and start a second one.
 */
let applying = false;

/**
 * The worker that was in charge when this page loaded.
 *
 * `apply()` cannot ask "did a handover just happen?" alone, because the
 * handover may have happened minutes earlier: the worker activates and claims
 * the page as soon as it installs, which can be long before anyone presses
 * Update. The page is then running one build's JavaScript against another
 * build's precache — the state that renders nothing if a chunk is asked for —
 * and the cure is simply to reload. Comparing against the worker from page load
 * is what tells those two apart; comparing against the worker from the start of
 * apply() reports "nothing happened" and leaves the page stranded.
 */
let controllerAtLoad: ServiceWorker | null = null;

/**
 * Re-read the registration instead of trusting the handle from startup.
 *
 * A registration can disappear underneath us — Safari evicts service workers
 * for sites left alone for about a week, and a browser can drop one for its own
 * reasons. The stale handle keeps answering `update()` without complaint, so
 * the app would go on reporting "this is the latest version" from a page that
 * has no way left to get a new one. Caught exactly that way in testing.
 */
async function liveRegistration(): Promise<ServiceWorkerRegistration | undefined> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return undefined;
  try {
    registration = (await navigator.serviceWorker.getRegistration()) ?? undefined;
  } catch {
    /* keep whatever we had; a throw here says nothing about the registration */
  }
  return registration;
}

/**
 * Ask the server directly whether it is serving a different build.
 *
 * This is the belt to the service worker's braces, and it exists because the
 * two can fail in the same breath: if the worker is gone, the only thing left
 * telling the app which build to run is the HTTP cache, and GitHub Pages serves
 * index.html with a TTL. A page can then sit on last week's bundle with nothing
 * in a position to notice.
 *
 * Comparing the entry chunk's hashed filename needs no version endpoint and
 * cannot be fooled by a cached response, because the fetch bypasses the cache.
 *
 * AND IT HAS TO BYPASS THE SERVICE WORKER TOO, which is a newer problem: for
 * most of this app's life there was no installed worker to bypass (the built
 * one threw on evaluation and never installed — see vite.config.ts). Now that
 * there is one, a plain `fetch(base + '/')` is answered from the precache,
 * which breaks this check in both directions: online it compares the running
 * build against itself and can never see a new one, and offline it SUCCEEDS
 * and reports "this is the latest version" without having reached anything —
 * the exact false reassurance this file's other rule forbids.
 *
 * `cache: 'no-store'` does not help; it skips the HTTP cache and still goes
 * through the worker. A query parameter does: workbox matches a precache entry
 * by exact URL (it only strips `utm_*` and `fbclid`), and its navigation route
 * only takes requests whose mode is `navigate`, which a `fetch()` is not. So
 * no route claims it and the browser goes to the network — or fails, offline,
 * which is the honest answer.
 */
function loadedEntryScript(): string | null {
  const urls = [...document.querySelectorAll('script[src], link[rel="modulepreload"][href]')]
    .map((el) => el.getAttribute('src') ?? el.getAttribute('href') ?? '')
    .filter((u) => u.includes('/immutable/entry/app.'));
  const first = urls[0];
  return first ? (first.split('/').pop() ?? null) : null;
}

async function servedEntryScript(): Promise<string | null> {
  const res = await fetch(`${base}/?build-check=${Date.now()}`, { cache: 'no-store' });
  const html = await res.text();
  const match = html.match(/immutable\/entry\/app\.[A-Za-z0-9_-]+\.js/);
  return match ? (match[0].split('/').pop() ?? null) : null;
}

/** Throws if the server cannot be reached, so the caller can say "don't know"
 *  rather than "up to date". */
async function servedBuildDiffers(): Promise<boolean> {
  const mine = loadedEntryScript();
  if (!mine) return false; // Cannot tell. Never guess in the direction of alarm.
  const theirs = await servedEntryScript();
  if (!theirs) return false;
  return mine !== theirs;
}

/**
 * When the app started. A build discovered in the first few seconds is a build
 * discovered at launch, and launch is a safe moment by definition — nothing has
 * been typed yet. This is what preserves the old behaviour of swapping in a new
 * version on open, now that the plugin no longer does it for us.
 */
let startedAt = 0;
const LAUNCH_GRACE_MS = 6000;

/**
 * True while the app is hidden. Used to tell "coming back to the app" apart
 * from "still using the app", which is the whole basis for deciding when a
 * reload is safe.
 */
let wasHidden = false;

/**
 * Whether a worker was already in charge when the page loaded.
 *
 * The worker claims its clients as soon as it activates, so `controllerchange`
 * fires both for "a new build has taken over" and for the entirely ordinary
 * "this page has a worker for the first time" on a first-ever visit. Only the
 * first of those means the page is now running against assets from a build it
 * is not itself part of.
 */
let hadControllerAtStart = false;

const atLaunch = () => Date.now() - startedAt < LAUNCH_GRACE_MS;

/** Written immediately before the page is replaced, so "Updated" is only ever
 *  claimed about a reload that is actually about to happen. */
function markUpdated(): void {
  try {
    localStorage.setItem(UPDATED_KEY, String(Date.now()));
  } catch {
    /* blocked site data: the update still happens, it just goes unannounced */
  }
}

/**
 * Resolves once a DIFFERENT worker is in charge of this page than the one that
 * was in charge when we started.
 *
 * That moment is the only one at which a reload is guaranteed to be answered out
 * of the NEW build's precache, and to be answered out of a complete one: a
 * worker cannot activate until its install step has cached every file in its
 * manifest, so by the time it controls the page there are no half-written
 * entries to land on.
 */
function tookControl(before: ServiceWorker | null, timeoutMs = 15_000): Promise<boolean> {
  const sw = navigator.serviceWorker;
  if (!sw || !before) return Promise.resolve(false);
  if (sw.controller !== before) return Promise.resolve(true);

  return new Promise<boolean>((resolve) => {
    const done = (took: boolean) => {
      sw.removeEventListener('controllerchange', onChange);
      clearTimeout(timer);
      resolve(took);
    };
    const onChange = () => done(true);
    sw.addEventListener('controllerchange', onChange);
    // A worker that never hands over must not leave the app sitting on
    // "updating" for good. Re-read rather than assume: the event can arrive
    // between the check above and the listener being attached.
    const timer = setTimeout(() => done(sw.controller !== before), timeoutMs);
  });
}

/**
 * Installs the new build and reloads. Only called when nothing is at stake.
 *
 * THE RELOAD IS ANSWERED BY THE SERVICE WORKER, and that is what this function
 * got wrong for as long as there has been a worker to answer it. Both
 * `location.reload()` and `fetch(base + '/')` go through the controlling worker
 * and come back out of its precache — so while that worker is still the old
 * build, a reload hands back the very build it is trying to leave. It then
 * wrote "just updated" about it, so the next launch announced an update that
 * had not happened, and `justTriedUpdating` blocked the retry that might have
 * worked.
 *
 * Measured against a real build with a newer one on the server: the page
 * reloaded (`navigation.type === 'reload'`) and came back running the same
 * entry chunk, twice.
 *
 * THE FILE ALREADY KNEW THIS ABOUT THE OTHER HALF. `servedEntryScript` carries
 * a paragraph explaining that `cache: 'no-store'` skips the HTTP cache and
 * still goes through the worker, and that a query parameter is what escapes it.
 * That correction never reached its twin down here — this repo's most repeated
 * shape, a rule honoured on one code path and missing from the one beside it.
 *
 * So the worker is asked to hand over FIRST, and the reload happens only once a
 * new worker is genuinely in charge. A reload before that point is what can
 * land on a half-replaced build, and this app's HTML is an empty document that
 * renders everything from JavaScript — so a shell whose chunks resolve to
 * nothing shows nothing at all. In an installed app window there is no browser
 * error page either: just a blank screen that stays blank.
 */
async function apply(): Promise<void> {
  if (status !== 'ready' || applying) return;
  applying = true;
  setStatus('updating');

  try {
    const sw = navigator.serviceWorker;
    const before = sw?.controller ?? null;
    if (before && before !== controllerAtLoad) {
      /*
       * A new worker took over at some earlier point, so this page is already
       * running against a precache it is not part of. No handover is needed —
       * the reload IS the whole of the update.
       *
       * Asked first, before anything waits. The handover has already been and
       * gone, so `tookControl` below would sit out its entire timeout waiting
       * for an event that cannot come again: fifteen seconds of a button that
       * looks broken, which is how the Free Time questions got tapped four
       * times each.
       */
      markUpdated();
      location.reload();
      return;
    }

    const r = await liveRegistration();

    if (r) {
      /*
       * Ask the worker to hand over, then RELOAD OURSELVES once it has.
       *
       * `applyUpdate(true)` is the plugin's own "skip waiting and reload", and
       * it is not reliable here: it reloads from a controllerchange listener it
       * attaches after posting the message, and a worker that skips waiting of
       * its own accord can have taken control before that listener exists. It
       * then resolves having done nothing, which is indistinguishable from
       * having worked. Seen exactly that way — the flag was written, the banner
       * came back, and the build never changed. So it is asked to skip waiting
       * and NOT to reload, and the one reload in this function is the one
       * below, which happens only after the handover is confirmed.
       */
      if (!r.waiting) {
        // Nothing waiting yet: the server has something newer and the worker
        // has not looked. It is the only thing that can replace the precache.
        try {
          await r.update();
          await settle(r);
        } catch {
          /* the checks below still decide what happens; nothing to add here */
        }
      }
      // Asked of the registration rather than remembered from onNeedRefresh,
      // because that callback cannot fire while the worker skips waiting of its
      // own accord — which it does, deliberately; see vite.config.ts.
      if (r.waiting && applyUpdate) {
        try {
          await applyUpdate(false);
        } catch {
          /* it may already have gone; tookControl below is the real answer */
        }
      }
      if (await tookControl(before)) {
        markUpdated();
        location.reload();
        return;
      }
    }

    if (before) {
      /*
       * A worker is in charge and would not hand over, so a reload would be
       * answered out of its precache with the build already running. Say
       * nothing happened rather than reloading into the same thing and
       * announcing an update: the banner stays, with a button, and the next
       * attempt is not blocked because nothing was marked. Same rule as the
       * sign-in notice — report what did not happen, never a recovery that
       * cannot occur.
       */
      setStatus('ready');
      return;
    }

    /*
     * No worker at all, so the HTTP cache is the only thing in the way.
     *
     * Observed before the worker existed: GitHub Pages serves index.html with
     * max-age=600, so a reload inside that window can be answered from cache
     * with exactly the stale document we are trying to escape. Fetching with
     * `cache: 'reload'` forces the network AND rewrites the cached entry, so
     * the reload immediately after it gets the new shell. This branch is the
     * only place that reasoning still holds, because it is the only place
     * where nothing is intercepting the request.
     */
    try {
      await fetch(`${base}/`, { cache: 'reload' });
    } catch {
      /* offline: the reload below will simply do nothing, which is correct */
    }
    markUpdated();
    location.reload();
  } finally {
    applying = false;
  }
}

/**
 * Wait for a worker that is mid-install to finish.
 *
 * `registration.update()` resolves as soon as the new script has been fetched,
 * NOT once it has installed — so without this, a check would report "this is
 * the latest version" a second before the update it just found announced
 * itself. The button would be lying, briefly but visibly.
 */
function settle(r: ServiceWorkerRegistration): Promise<void> {
  if (r.waiting) return Promise.resolve();
  const installing = r.installing;
  if (!installing) return Promise.resolve();

  return new Promise<void>((resolve) => {
    const done = () => resolve();
    installing.addEventListener('statechange', () => {
      if (installing.state !== 'installing') done();
    });
    // A worker that never settles must not leave the button spinning forever.
    setTimeout(done, 10_000);
  });
}

/**
 * @param silent for the checks the app runs on its own — on launch, on
 * foreground, on the timer. A background check that could not reach the server
 * says nothing rather than leaving "couldn't check, you may be offline" sitting
 * on a screen the user never asked to see. Opening the app on a train would
 * otherwise plant a small complaint in Settings about a question nobody asked.
 * A check the user tapped for always reports what happened.
 */
/**
 * Did this page already reload for an update very recently?
 *
 * The belt to the cache-busting braces above. If a reload somehow lands back on
 * the same stale build, applying again would loop forever; after one attempt
 * the app stops trying and shows the banner instead, which puts a person in the
 * loop rather than a timer.
 */
function justTriedUpdating(): boolean {
  try {
    const raw = localStorage.getItem(UPDATED_KEY);
    return !!raw && Date.now() - Number(raw) < 60_000;
  } catch {
    return false;
  }
}

export async function checkForUpdates({ silent = false } = {}): Promise<void> {
  // An update already found and waiting must not be reported as "up to date".
  if (status === 'ready') return;

  setStatus('checking');

  // Asking the server is the check that always works, worker or no worker.
  try {
    if (await servedBuildDiffers()) {
      setStatus('ready');
      // Launch is a safe moment to take it, so long as this is not the second
      // attempt in a row — see justTriedUpdating.
      if (atLaunch() && !justTriedUpdating()) void apply();
      return;
    }
  } catch {
    setStatus(silent ? 'idle' : 'failed');
    return;
  }

  const r = await liveRegistration();
  if (!r) {
    // No worker, but the build comparison above did run and found nothing, so
    // this is genuinely current — just without offline support.
    setStatus('current');
    return;
  }

  try {
    await r.update();
    await settle(r);
  } catch {
    // The server comparison above already succeeded and found nothing new, so
    // a worker hiccup here does not change the answer.
    if (status === 'checking') setStatus('current');
    return;
  }
  if (status === 'checking') setStatus('current');
}

/** The button in Settings: check, and install straight away if there is one. */
export async function checkAndApply(): Promise<void> {
  await checkForUpdates();
  // A deliberate tap on "check for updates" IS the safe moment — they are
  // looking at a settings screen, not part-way through capturing a thought.
  if (status === 'ready') await apply();
}

export function startUpdateWatch(): () => void {
  startedAt = Date.now();
  controllerAtLoad = navigator.serviceWorker?.controller ?? null;
  hadControllerAtStart = !!controllerAtLoad;

  /**
   * The worker activates as soon as it installs (see vite.config.ts), so this
   * is the moment a new build starts being served — while this page is still
   * running the old one. The old build's code-split chunks no longer exist on
   * Pages after a deploy, so a navigation from here could fail. SvelteKit turns
   * a failed chunk import into a full page load, which papers over it, but the
   * honest fix is to reload as soon as it costs nothing.
   */
  const onControllerChange = () => {
    if (!hadControllerAtStart) {
      // First worker this page has ever had. Nothing changed underneath it.
      hadControllerAtStart = true;
      return;
    }
    // A handover apply() started itself: it is waiting on this very event and
    // will reload once it resolves. Anything here would only race it.
    if (applying) return;

    /*
     * A new build has taken over underneath this page. Its chunks are what is
     * served now, and the old build's are gone from Pages after a deploy, so
     * this page is one navigation away from asking for something that no longer
     * exists anywhere. Reload at a moment where that costs nothing; otherwise
     * leave the banner, because reloading a page someone is typing into is the
     * thing 'prompt' registration exists to prevent.
     */
    if ((document.visibilityState === 'hidden' || atLaunch()) && !justTriedUpdating()) {
      markUpdated();
      location.reload();
      return;
    }
    setStatus('ready');
  };
  navigator.serviceWorker?.addEventListener('controllerchange', onControllerChange);

  applyUpdate = registerSW({
    immediate: true,
    onRegisteredSW(_url, r) {
      registration = r;
      // Fires on load too, which is what catches the ordinary case of the app
      // having been closed properly.
      void checkForUpdates({ silent: true });
    },
    onNeedRefresh() {
      setStatus('ready');
      // Two safe moments to take it right now: the app is in the background,
      // where nothing can be lost, or it has only just launched, where nothing
      // has been typed yet.
      if ((document.visibilityState === 'hidden' || atLaunch()) && !justTriedUpdating()) {
        void apply();
      }
    },
    onRegisterError() {
      // Deliberately nothing. A worker that will not register costs offline
      // support, not update checking — checkForUpdates asks the server itself.
    }
  });

  const onVisibility = () => {
    if (document.visibilityState === 'hidden') {
      wasHidden = true;
      return;
    }
    if (!wasHidden) return;
    wasHidden = false;

    // Returning to the app. If a build is already waiting, this is the cheapest
    // possible moment to swap to it — the screen is about to be redrawn anyway.
    if (status === 'ready') {
      void apply();
      return;
    }
    void checkForUpdates({ silent: true });
  };

  document.addEventListener('visibilitychange', onVisibility);
  const timer = setInterval(() => {
    if (document.visibilityState === 'visible') void checkForUpdates({ silent: true });
  }, CHECK_EVERY_MS);

  return () => {
    document.removeEventListener('visibilitychange', onVisibility);
    navigator.serviceWorker?.removeEventListener('controllerchange', onControllerChange);
    clearInterval(timer);
  };
}

/**
 * Did this page load because an update was just installed?
 *
 * Reads once and clears, so the confirmation appears on the launch it belongs
 * to and never again. The window is deliberately short: a flag older than a
 * couple of minutes is a leftover from a reload that never completed, not
 * something worth telling anyone about.
 */
export function consumeJustUpdated(): boolean {
  try {
    const raw = localStorage.getItem(UPDATED_KEY);
    if (!raw) return false;
    localStorage.removeItem(UPDATED_KEY);
    return Date.now() - Number(raw) < 120_000;
  } catch {
    return false;
  }
}

/** "30 Aug 2026, 14:52" — what the Settings screen shows. */
export function buildLabel(iso: string = BUILD_TIME): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'unknown';
  return d.toLocaleString(undefined, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
}
