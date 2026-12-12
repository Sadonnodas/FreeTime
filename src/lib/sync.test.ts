import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mergeRecords } from './merge';
import type { Note } from './types';

/**
 * Notes are the one content table that used to sync ONLY as .md files, and it
 * failed in two ways that both look like nothing happening.
 *
 * The Drive half cannot be exercised without Drive, so what is pinned here is
 * the part that was actually wrong: that a note arrives on a device that has
 * never seen it, and that two notes for the same project stay two notes.
 */
const note = (over: Partial<Note> & { id: string }): Note => ({
  projectId: 'era-1',
  markdown: '',
  createdAt: '2026-09-01T10:00:00.000Z',
  updatedAt: '2026-09-01T10:00:00.000Z',
  ...over
});

describe('notes across devices', () => {
  it('brings down a note the device has never seen', () => {
    // The old mechanism walked LOCAL notes and wrote each to Drive. A phone
    // with no row for a note written on the laptop had nothing to walk, so the
    // note simply never arrived — the exact report.
    const phone: Note[] = [];
    const drive = [note({ id: 'n1', markdown: 'https://claude.ai/share/abc' })];

    const { merged, localChanged } = mergeRecords(phone, drive);

    expect(localChanged).toBe(true);
    expect(merged).toHaveLength(1);
    expect(merged[0].markdown).toBe('https://claude.ai/share/abc');
  });

  it('keeps an era note and its projects notes apart', () => {
    // These used to share one filename — "crafting.md" — so each overwrote the
    // last and only one survived a round trip.
    const local = [
      note({ id: 'era', markdown: 'about the era' }),
      note({ id: 'spd', tag: 'SPD pad', markdown: 'about the pad' }),
      note({ id: 'shelf', tag: 'Shelf', markdown: 'about the shelf' })
    ];

    const { merged } = mergeRecords([], local);

    expect(merged).toHaveLength(3);
    expect(merged.find((n) => n.id === 'spd')!.markdown).toBe('about the pad');
    expect(merged.find((n) => n.id === 'shelf')!.markdown).toBe('about the shelf');
    expect(merged.find((n) => n.id === 'era')!.tag).toBeUndefined();
  });

  it('takes the newer edit when both sides changed', () => {
    const local = [note({ id: 'n1', markdown: 'older', updatedAt: '2026-09-01T10:00:00.000Z' })];
    const remote = [note({ id: 'n1', markdown: 'newer', updatedAt: '2026-09-02T10:00:00.000Z' })];

    expect(mergeRecords(local, remote).merged[0].markdown).toBe('newer');
  });

  it('keeps a deleted note deleted, even against a newer edit', () => {
    // Same rule as everywhere else: a tombstone beats a later write, because
    // nothing ever clears one and the alternative resurrects deleted records.
    const local = [
      note({ id: 'n1', markdown: 'gone', deletedAt: '2026-09-01T10:00:00.000Z' })
    ];
    const remote = [note({ id: 'n1', markdown: 'back', updatedAt: '2026-09-02T10:00:00.000Z' })];

    expect(mergeRecords(local, remote).merged[0].deletedAt).toBeTruthy();
  });
});

// ---------------------------------------------------------------- syncNow

/**
 * `syncNow` itself, driven against a fake Drive served over `fetch`.
 *
 * WHY THIS EXISTS. Everything above tests `mergeRecords`, which is the part
 * that decides what wins. Nothing tested the ORCHESTRATION — the loop that
 * fetches fifteen files, merges each and writes back — and that is the half
 * where a mistake does not pick the wrong record, it silently fails to carry
 * one at all. The file's own header said "the Drive half cannot be exercised
 * without Drive", and that turned out to be truer than it needed to be: Drive
 * is reached through `fetch` and nothing else, so a fake answering `fetch`
 * runs the real drive.ts and the real syncNow against real IndexedDB.
 *
 * Deliberately NOT `vi.mock`: nothing else in this repo mocks a module, and
 * mocking drive.ts would stop testing exactly the code most likely to break.
 * This is the same trick as `fake-indexeddb` — a working implementation of the
 * boundary rather than a stand-in for the thing being tested.
 */
import { db } from './db';
import { syncNow, FILES } from './sync';
import type { Todo } from './types';

const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const FOLDER_MIME = 'application/vnd.google-apps.folder';

interface FakeFile {
  id: string;
  name: string;
  parentId?: string;
  mimeType?: string;
  content: string;
}

/** A Drive that lives in a Map. Counts how many downloads overlap, which is
 *  the only way to see from outside whether they were run together. */
function fakeDrive() {
  const files = new Map<string, FakeFile>();
  let next = 0;
  let inFlight = 0;
  const seen = { maxConcurrentDownloads: 0, downloads: 0, uploads: 0 };

  const put = (f: Omit<FakeFile, 'id'>) => {
    const id = `f${++next}`;
    files.set(id, { ...f, id });
    return id;
  };

  const json = (body: unknown) =>
    new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

  const handler = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = String(input);
    const method = init.method ?? 'GET';

    // Download.
    const media = url.match(new RegExp(`^${API}/files/([^?]+)\\?alt=media$`));
    if (media && method === 'GET') {
      inFlight++;
      seen.maxConcurrentDownloads = Math.max(seen.maxConcurrentDownloads, inFlight);
      seen.downloads++;
      // A real request is not instant; without a turn of the loop every
      // download would resolve before the next one started and the overlap
      // this test is here to measure could never be observed.
      await new Promise((r) => setTimeout(r, 0));
      inFlight--;
      return new Response(files.get(media[1])?.content ?? '', { status: 200 });
    }

    // Listing.
    if (url.startsWith(`${API}/files?`) && method === 'GET') {
      const q = decodeURIComponent(new URL(url).searchParams.get('q') ?? '');
      const name = q.match(/name = '([^']*)'/)?.[1];
      const parent = q.match(/'([^']*)' in parents/)?.[1];
      const wantsFolder = q.includes(FOLDER_MIME);
      const matches = [...files.values()].filter(
        (f) =>
          (name === undefined || f.name === name) &&
          (parent === undefined || f.parentId === parent) &&
          (!wantsFolder || f.mimeType === FOLDER_MIME)
      );
      return json({ files: matches.map((f) => ({ id: f.id, name: f.name, modifiedTime: '2026-01-01T00:00:00.000Z' })) });
    }

    // Create a folder.
    if (url.startsWith(`${API}/files?`) && method === 'POST') {
      const meta = JSON.parse(String(init.body));
      return json({ id: put({ name: meta.name, parentId: meta.parents?.[0], mimeType: FOLDER_MIME, content: '' }) });
    }

    // Upload, new file.
    if (url.startsWith(`${UPLOAD}/files?uploadType=multipart`) && method === 'POST') {
      seen.uploads++;
      const body = String(init.body);
      const meta = JSON.parse(body.match(/\{"name".*?\}(?=\r\n)/)?.[0] ?? '{}');
      const content = body.split('\r\n\r\n')[2]?.replace(/\r\n--.*--$/, '') ?? '';
      return json({ id: put({ name: meta.name, parentId: meta.parents?.[0], content }) });
    }

    // Upload, existing file.
    const patch = url.match(new RegExp(`^${UPLOAD}/files/([^?]+)\\?uploadType=media`));
    if (patch && method === 'PATCH') {
      seen.uploads++;
      const f = files.get(patch[1]);
      if (f) f.content = String(init.body);
      return json({ id: patch[1] });
    }

    throw new Error(`fake Drive got an unexpected ${method} ${url}`);
  };

  return { files, put, handler, seen };
}

const todo = (over: Partial<Todo> & { id: string }): Todo => ({
  title: 'untitled',
  projectId: 'era-1',
  createdAt: '2026-01-01T10:00:00.000Z',
  updatedAt: '2026-01-01T10:00:00.000Z',
  ...over
});

describe('syncNow against a fake Drive', () => {
  let drive: ReturnType<typeof fakeDrive>;

  beforeEach(async () => {
    Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true });
    drive = fakeDrive();
    vi.stubGlobal('fetch', drive.handler);

    for (const table of db.tables) await table.clear();
    await db.settings.put({
      id: 'settings',
      googleConnected: true,
      googleAccessToken: 'test-token',
      googleTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      updatedAt: new Date().toISOString()
    });
  });

  afterEach(() => vi.unstubAllGlobals());

  it('brings down a to-do this device has never seen', async () => {
    const root = drive.put({ name: 'FreeTime', mimeType: FOLDER_MIME, content: '' });
    drive.put({
      name: 'todos.json',
      parentId: root,
      content: JSON.stringify([todo({ id: 't-remote', title: 'Written on the laptop' })])
    });

    const state = await syncNow();

    expect(state.status).toBe('idle');
    expect((await db.todos.toArray()).map((t) => t.title)).toContain('Written on the laptop');
  });

  it('sends a to-do written here up to Drive', async () => {
    await db.todos.put(todo({ id: 't-local', title: 'Written on the phone' }));

    await syncNow();

    const uploaded = [...drive.files.values()].find((f) => f.name === 'todos.json');
    expect(uploaded?.content).toContain('Written on the phone');
  });

  /**
   * THE POINT OF THE REWRITE. The loop used to await each table's download
   * before starting the next, which is fifteen round trips in a row and most
   * of the ten to fifteen seconds a sync took. If this ever drops back to 1,
   * the files are being fetched one at a time again.
   */
  it('fetches the tables together rather than one after another', async () => {
    const root = drive.put({ name: 'FreeTime', mimeType: FOLDER_MIME, content: '' });
    for (const { file } of FILES) drive.put({ name: file, parentId: root, content: '[]' });

    await syncNow();

    expect(drive.seen.downloads).toBeGreaterThanOrEqual(FILES.length);
    expect(drive.seen.maxConcurrentDownloads).toBeGreaterThan(1);
  });
});
