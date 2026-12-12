import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { db } from '../db';
import {
  startRenewalWatch, needsSilentRenewal, beginSignIn, rememberAccount, renewIfSafe,
  handleRedirect
} from './auth';

/**
 * A token lasts an hour and cannot be refreshed without a backend, so the app
 * lives or dies on renewing at the right moments. There were supposed to be
 * two — app start and coming back to the front — and only the first was ever
 * wired, which is why a phone left alone for a day came back signed out. The
 * second one fires no UI and leaves no trace when it works, so nothing but a
 * test can tell whether it is still connected.
 */

const listeners = new Map<string, () => void>();
let assigned: string[] = [];

function stubBrowser(opts: { visible?: boolean; typingIn?: string | null } = {}) {
  const active = opts.typingIn ? { tagName: opts.typingIn, isContentEditable: false } : null;
  vi.stubGlobal('document', {
    visibilityState: opts.visible === false ? 'hidden' : 'visible',
    activeElement: active,
    addEventListener: (name: string, fn: () => void) => listeners.set(name, fn),
    removeEventListener: (name: string) => listeners.delete(name),
    hasFocus: () => true
  });
  const store = new Map<string, string>();
  vi.stubGlobal('sessionStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
    removeItem: (k: string) => store.delete(k)
  });
  vi.stubGlobal('location', {
    origin: 'https://sadonnodas.github.io',
    pathname: '/FreeTime/',
    search: '',
    assign: (url: string) => assigned.push(url)
  });
}

/** Connected before, and holding a token that ran out an hour ago. */
async function expiredSession() {
  await db.settings.put({
    id: 'settings',
    googleConnected: true,
    googleAccessToken: 'old',
    googleTokenExpiresAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    updatedAt: new Date().toISOString()
  });
}

beforeEach(async () => {
  await Promise.all(db.tables.map((t) => t.clear()));
  listeners.clear();
  assigned = [];
});

/*
 * LET ANY RENEWAL IN FLIGHT LAND BEFORE THE NEXT TEST BEGINS.
 *
 * This is what made this file fail about one run in twenty, and it was read as
 * a timing margin twice and widened twice. It is not a margin.
 *
 * `renewIfSafe` is started with `void` — nothing awaits it — and it reaches
 * IndexedDB before assigning to `location`. A tick firing near the end of a
 * test can therefore still be in flight when the test ends. `location` is a
 * GLOBAL and the next test re-stubs it, so the stray redirect is recorded
 * against whichever test happens to be running by then, and fails there as
 * `expected [ Array(1) ] to deeply equal []` — in a test that did nothing
 * wrong. Capturing the array at stub time does not help for the same reason:
 * the call resolves `location` when it happens, not when it was set up.
 *
 * So the drain goes here, BEFORE the globals are restored: afterwards there is
 * no stub left to catch the assignment and it would reach the real one.
 * `beforeEach` then clears the array, so anything that did land is discarded.
 */
afterEach(async () => {
  await new Promise((r) => setTimeout(r, 40));
  vi.unstubAllGlobals();
});

describe('renewing when the app comes back to the front', () => {
  it('goes to Google when a suspended app returns with a dead token', async () => {
    stubBrowser();
    await expiredSession();

    const stop = startRenewalWatch();
    listeners.get('visibilitychange')!();
    await vi.waitFor(() => expect(assigned).toHaveLength(1));

    // Silent: prompt=none never shows the user anything when it works.
    expect(assigned[0]).toContain('prompt=none');
    stop();
  });

  it('does not redirect out from under someone who is typing', async () => {
    stubBrowser({ typingIn: 'TEXTAREA' });
    await expiredSession();

    const stop = startRenewalWatch();
    listeners.get('visibilitychange')!();
    await new Promise((r) => setTimeout(r, 20));
    expect(assigned).toEqual([]);
    stop();
  });

  it('leaves a device that never signed in alone', async () => {
    stubBrowser();
    // No settings row at all: nothing has ever consented here, and a silent
    // renewal for a device Google has never seen can only fail.
    expect(await needsSilentRenewal()).toBe(false);

    const stop = startRenewalWatch();
    listeners.get('visibilitychange')!();
    await new Promise((r) => setTimeout(r, 20));
    expect(assigned).toEqual([]);
    stop();
  });

  it('RENEWS A WINDOW THAT IS SIMPLY LEFT OPEN', async () => {
    // The gap this was written for: a laptop window that is never closed,
    // never reloaded and never hidden fires neither of the other two
    // triggers, so the hour ran out with nothing ever having tried. Reported
    // as needing to sign in again when the app was left open, while quitting
    // and reopening always worked — which is the cold-launch trigger.
    stubBrowser();
    await expiredSession();

    const stop = startRenewalWatch({ every: 5, idle: 0 });
    await vi.waitFor(() => expect(assigned).toHaveLength(1));
    expect(assigned[0]).toContain('prompt=none');
    stop();
  });

  it('waits for a pause before taking the page away', async () => {
    // A redirect loses a drag, a Free Time flow and the assistant's unsent
    // proposals, none of which hold focus — so idleness is the guard, not
    // just an unfocused field.
    stubBrowser();
    await expiredSession();

    /*
     * THE CLOCK IS CONTROLLED, THE TIMERS ARE NOT, and the split is the whole
     * point.
     *
     * This used to type for 25ms at a time against a 300ms idle window and
     * trust the wall clock to keep the gaps short. It did not: in a full
     * parallel run the machine can stall for longer than that between two
     * `setTimeout(25)`s, the watch then sees a genuine pause, and it fires —
     * correctly. The test failed about one run in twenty, always as
     * `expected [ Array(1) ] to deeply equal []`, and widening the margin only
     * made it rarer. **A deliberate negative cannot be measured against a
     * clock the test does not own.**
     *
     * So `Date.now` is stubbed, which is what the idle check actually reads,
     * while real timers keep running underneath — the renewal awaits
     * IndexedDB, and fake timers never let that settle (that one cost a hung
     * run to learn). The keystrokes are then 25ms apart BY DEFINITION, so this
     * half cannot be flaky however loaded the machine is.
     *
     * The clock starts ten seconds in the past so that putting it back makes
     * the pause real and the second half can run against the true clock,
     * where `vi.waitFor` behaves normally.
     */
    const clock = vi.spyOn(Date, 'now');
    let now = Date.now() - 10_000;
    clock.mockImplementation(() => now);

    const stop = startRenewalWatch({ every: 5, idle: 300 });
    for (let i = 0; i < 6; i++) {
      now += 25;
      listeners.get('keydown')!();
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(assigned).toEqual([]);

    // Hands off, and the next look takes it.
    clock.mockRestore();
    await vi.waitFor(() => expect(assigned).toHaveLength(1));
    stop();
  });

  it('leaves a hidden window alone', async () => {
    stubBrowser({ visible: false });
    await expiredSession();

    const stop = startRenewalWatch({ every: 5, idle: 0 });
    await new Promise((r) => setTimeout(r, 60));
    expect(assigned).toEqual([]);
    stop();
  });

  it('stops listening when torn down', async () => {
    stubBrowser();
    await expiredSession();
    startRenewalWatch()();
    expect(listeners.has('visibilitychange')).toBe(false);
  });
});

/**
 * Renewing only AFTER the token died meant the attempt landed the next
 * morning, when Google is least likely to say yes quietly — and if it said no,
 * the app then sat for half an hour before trying again. Both were reported as
 * one thing: *"it's kind of annoying I have to log in every day almost."*
 */
describe('renewing before the hour is up', () => {
  const session = (minutesLeft: number, extra: Record<string, unknown> = {}) =>
    db.settings.put({
      id: 'settings',
      googleConnected: true,
      googleAccessToken: 'live',
      googleTokenExpiresAt: new Date(Date.now() + minutesLeft * 60 * 1000).toISOString(),
      updatedAt: new Date().toISOString(),
      ...extra
    });

  it('leaves a token with most of its hour left alone', async () => {
    stubBrowser();
    await session(40);
    expect(await needsSilentRenewal()).toBe(false);
  });

  it('renews while the token is still alive but nearly out', async () => {
    stubBrowser();
    await session(5);
    expect(await needsSilentRenewal()).toBe(true);
  });

  it('waits a few minutes after a refusal, not half an hour', async () => {
    stubBrowser();
    await session(5, { lastSilentAuthAt: new Date(Date.now() - 60 * 1000).toISOString() });
    expect(await needsSilentRenewal()).toBe(false);

    await session(5, { lastSilentAuthAt: new Date(Date.now() - 6 * 60 * 1000).toISOString() });
    expect(await needsSilentRenewal()).toBe(true);
  });
});

/**
 * *"Google wants a fresh sign-in — it would not renew quietly
 * (interaction_required)"*, from a laptop that was signed in to Google at that
 * very moment in the same browser. That combination rules out the session: what
 * is left is that prompt=none means "without showing me anything", and a
 * browser holding two Google accounts cannot pick one without the chooser.
 */
describe('naming the account on a silent renewal', () => {
  const connected = (extra: Record<string, unknown> = {}) =>
    db.settings.put({
      id: 'settings',
      googleConnected: true,
      googleTokenExpiresAt: new Date(Date.now() - 1000).toISOString(),
      updatedAt: new Date().toISOString(),
      ...extra
    });

  const lastUrl = () => new URL(assigned.at(-1)!);

  it('sends login_hint so Google never needs the account chooser', async () => {
    stubBrowser();
    await connected({ googleAccountId: '11822838' });
    await beginSignIn(true);

    expect(lastUrl().searchParams.get('prompt')).toBe('none');
    expect(lastUrl().searchParams.get('login_hint')).toBe('11822838');
  });

  it('still offers the chooser on a sign-in the user tapped', async () => {
    // The only moment a different account can be picked. Pinning the hint to
    // every trip would quietly make this a one-account app.
    stubBrowser();
    await connected({ googleAccountId: '11822838' });
    await beginSignIn(false);

    expect(lastUrl().searchParams.get('login_hint')).toBeNull();
    expect(lastUrl().searchParams.get('prompt')).toBeNull();
  });

  it('renews exactly as before when no account is known', async () => {
    // Every install that predates this has no id stored, and a failed lookup
    // leaves none. Neither may break renewal — the hint is an optimisation.
    stubBrowser();
    await connected();
    await beginSignIn(true);

    expect(lastUrl().searchParams.has('login_hint')).toBe(false);
    expect(lastUrl().searchParams.get('prompt')).toBe('none');
  });

  it('learns the account on a device that has never stored one', async () => {
    // Every install that predates this. Waiting for the next manual sign-in to
    // learn the id would mean waiting for the exact failure it prevents, so it
    // is picked up at app start while a working token is still in hand.
    stubBrowser();
    await db.settings.put({
      id: 'settings',
      googleConnected: true,
      googleAccessToken: 'live',
      googleTokenExpiresAt: new Date(Date.now() + 50 * 60 * 1000).toISOString(),
      updatedAt: new Date().toISOString()
    });
    vi.stubGlobal('fetch', async () => ({ ok: true, json: async () => ({ sub: '11822838' }) }));

    await renewIfSafe();

    expect((await db.settings.get('settings'))?.googleAccountId).toBe('11822838');
    // And a token with most of its hour left is still left alone.
    expect(assigned).toHaveLength(0);
  });

  it('uses the email as the hint when Google gives no sub', async () => {
    // The real case, and the one that cost a day: our scopes carry no identity
    // claim, so tokeninfo can answer 200 with nothing in it. Drive still says
    // whose Drive it is, and login_hint takes an email just as happily.
    stubBrowser();
    await connected();
    vi.stubGlobal('fetch', async (url: string) =>
      String(url).includes('tokeninfo')
        ? { ok: true, json: async () => ({ scope: 'drive.file' }) }
        : { ok: true, json: async () => ({ user: { emailAddress: 'toon@example.com' } }) }
    );

    await rememberAccount('live-token');
    const saved = await db.settings.get('settings');
    expect(saved?.googleAccountId).toBeUndefined();
    expect(saved?.googleAccountEmail).toBe('toon@example.com');

    await beginSignIn(true);
    expect(lastUrl().searchParams.get('login_hint')).toBe('toon@example.com');
  });

  it('still asks Drive when tokeninfo says nothing useful', async () => {
    // The first version returned out of the whole function when tokeninfo was
    // not ok, so one failure took out the fallback for itself.
    stubBrowser();
    await connected();
    vi.stubGlobal('fetch', async (url: string) =>
      String(url).includes('tokeninfo')
        ? { ok: false, json: async () => ({}) }
        : { ok: true, json: async () => ({ user: { emailAddress: 'toon@example.com' } }) }
    );

    await rememberAccount('live-token');
    expect((await db.settings.get('settings'))?.googleAccountEmail).toBe('toon@example.com');
  });

  it('remembers the account from a token, and swallows a lookup that fails', async () => {
    stubBrowser();
    await connected();

    vi.stubGlobal('fetch', async () => ({ ok: true, json: async () => ({ sub: '11822838' }) }));
    await rememberAccount('live-token');
    expect((await db.settings.get('settings'))?.googleAccountId).toBe('11822838');

    vi.stubGlobal('fetch', async () => {
      throw new Error('offline');
    });
    await rememberAccount('live-token');
    // Unchanged rather than cleared: a lookup that could not run says nothing
    // about which account this is.
    expect((await db.settings.get('settings'))?.googleAccountId).toBe('11822838');
  });
});

/**
 * A renewal fails overnight. The reason used to be wiped by the reconnect
 * that fixes it, so reading it meant noticing the notice and deliberately NOT
 * tapping it — asking someone to debug instead of getting on with their
 * morning. It is kept now, with the time it happened.
 */
describe('remembering why Google refused', () => {
  function stubReturn(hash: string, silent: boolean) {
    stubBrowser();
    sessionStorage.setItem('freetime.oauth.state', 'st');
    sessionStorage.setItem('freetime.oauth.silent', silent ? '1' : '');
    vi.stubGlobal('location', {
      origin: 'https://sadonnodas.github.io',
      pathname: '/FreeTime/',
      search: '',
      hash,
      assign: (url: string) => assigned.push(url)
    });
    vi.stubGlobal('history', { replaceState: () => {} });
  }

  it('records the refusal and when it happened', async () => {
    stubReturn('#error=interaction_required&state=st', true);
    await handleRedirect();

    const s = await db.settings.get('settings');
    expect(s?.lastSilentError).toBe('interaction_required');
    expect(s?.lastSilentErrorAt).toBeTruthy();
  });

  it('keeps it through the sign-in that fixes it', async () => {
    stubReturn('#error=interaction_required&state=st', true);
    await handleRedirect();

    // The tap on Reconnect: a normal, non-silent sign-in that works.
    stubReturn('#access_token=fresh&expires_in=3600&state=st', false);
    vi.stubGlobal('fetch', async () => ({ ok: true, json: async () => ({ sub: '1' }) }));
    await handleRedirect();

    const s = await db.settings.get('settings');
    expect(s?.googleAccessToken).toBe('fresh');
    // Still there the next morning, which is the entire point.
    expect(s?.lastSilentError).toBe('interaction_required');
    // And nothing claims a renewal is in flight any more.
    expect(s?.lastSilentAuthAt).toBeUndefined();
  });
});
