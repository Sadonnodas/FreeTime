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
import type { Todo, Note as NoteRow, Project } from './types';

const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const FOLDER_MIME = 'application/vnd.google-apps.folder';

interface FakeFile {
  id: string;
  name: string;
  parentId?: string;
  mimeType?: string;
  content: string;
  modifiedTime: string;
}

/** A Drive that lives in a Map. Counts how many downloads overlap, which is
 *  the only way to see from outside whether they were run together. */
function fakeDrive() {
  const files = new Map<string, FakeFile>();
  /** File names whose DOWNLOAD fails, the way a 5xx or a rate limit does.
   *  Listing and uploading still work, which is the realistic shape: one GET
   *  goes wrong and the rest of the sync is fine. */
  const failReads = new Set<string>();
  let next = 0;
  let inFlight = 0;
  let clock = 0;
  const seen = { waves: 0, maxConcurrentDownloads: 0, downloads: 0, uploads: 0, downloaded: [] as string[] };

  /** Drive moves a file's modifiedTime whenever it is written. Without that
   *  here, "has the remote changed?" could never be answered wrongly, and the
   *  skip below would look correct whatever it did. */
  const stamp = () => new Date(Date.UTC(2026, 0, 1, 0, 0, ++clock)).toISOString();

  const put = (f: Omit<FakeFile, 'id' | 'modifiedTime'>) => {
    const id = `f${++next}`;
    files.set(id, { ...f, id, modifiedTime: stamp() });
    return id;
  };

  /** Edit a file the way another device would: new content, new time. */
  const edit = (name: string, content: string) => {
    const f = [...files.values()].find((x) => x.name === name);
    if (!f) throw new Error(`fake Drive has no ${name}`);
    f.content = content;
    f.modifiedTime = stamp();
  };

  const json = (body: unknown) =>
    new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

  const handler = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = String(input);
    const method = init.method ?? 'GET';

    /*
     * Count WAVES, not requests and not peak concurrency.
     *
     * What costs the time is how many times the app has to wait for Drive
     * before it can ask the next thing — seven requests is nothing, seven
     * round trips in a row is a second and a half. A wave is one batch going
     * out together, so it ticks over only when the connection goes quiet and
     * then busy again. Peak concurrency cannot measure this: two listings that
     * always ran together keep it above 1 however badly everything else is
     * chained, which is exactly how the first version of this test passed
     * against the very thing it was meant to catch.
     */
    if (inFlight === 0) seen.waves++;
    inFlight++;
    await new Promise((r) => setTimeout(r, 0));
    try {
      return await route(url, method, init);
    } finally {
      inFlight--;
    }
  };

  const route = async (url: string, method: string, init: RequestInit): Promise<Response> => {

    // Download.
    const media = url.match(new RegExp(`^${API}/files/([^?]+)\\?alt=media$`));
    if (media && method === 'GET') {
      seen.maxConcurrentDownloads = Math.max(seen.maxConcurrentDownloads, inFlight);
      seen.downloads++;
      const found = files.get(media[1]);
      seen.downloaded.push(found?.name ?? '?');
      if (found && failReads.has(found.name)) {
        return new Response('upstream is having a moment', { status: 500 });
      }
      return new Response(found?.content ?? '', { status: 200 });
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
      return json({ files: matches.map((f) => ({ id: f.id, name: f.name, modifiedTime: f.modifiedTime })) });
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
      if (f) {
        f.content = String(init.body);
        f.modifiedTime = stamp();
      }
      return json({ id: patch[1] });
    }

    throw new Error(`fake Drive got an unexpected ${method} ${url}`);
  };

  return { files, put, edit, handler, seen, failReads };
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
   * A FAILED READ IS NOT AN EMPTY FILE, and conflating the two destroys data.
   *
   * readFile used to answer every failure with null, which readJsonArray
   * turned into []. mergeRecords reads an empty remote as "Drive has nothing",
   * so one transient 5xx on a single GET made this device authoritative and
   * uploaded its copy over a file that was perfectly good — silently, and with
   * the sync still reporting success.
   *
   * If this test ever fails, that is back.
   */
  it('leaves a table alone when Drive\'s copy cannot be read', async () => {
    const root = drive.put({ name: 'FreeTime', mimeType: FOLDER_MIME, content: '' });
    const remote = JSON.stringify([todo({ id: 't-remote', title: 'Written on the laptop' })]);
    drive.put({ name: 'todos.json', parentId: root, content: remote });
    await db.todos.put(todo({ id: 't-local', title: 'Written on the phone' }));

    drive.failReads.add('todos.json');
    await syncNow();

    // Theirs is untouched: nothing was uploaded over a file we could not read.
    const after = [...drive.files.values()].find((f) => f.name === 'todos.json');
    expect(after?.content).toBe(remote);

    // And ours is untouched too — no half-merge from a remote we never saw.
    expect((await db.todos.toArray()).map((t) => t.id)).toEqual(['t-local']);
  });

  it('picks the table up again on the next sync, once the read works', async () => {
    const root = drive.put({ name: 'FreeTime', mimeType: FOLDER_MIME, content: '' });
    drive.put({
      name: 'todos.json',
      parentId: root,
      content: JSON.stringify([todo({ id: 't-remote', title: 'Written on the laptop' })])
    });

    drive.failReads.add('todos.json');
    await syncNow();
    expect(await db.todos.count()).toBe(0);

    drive.failReads.delete('todos.json');
    await syncNow();

    expect((await db.todos.toArray()).map((t) => t.title)).toContain('Written on the laptop');
  });

  /**
   * The three below are about skipping work, and the two that matter are the
   * ones proving an edit still travels. Being wrong in the other direction —
   * deciding nothing changed when something did — means a to-do that quietly
   * never leaves the device it was written on, which is the worst failure this
   * file has.
   */
  it('downloads nothing on a second sync when neither side moved', async () => {
    const root = drive.put({ name: 'FreeTime', mimeType: FOLDER_MIME, content: '' });
    for (const { file } of FILES) drive.put({ name: file, parentId: root, content: '[]' });

    await syncNow();
    expect(drive.seen.downloaded).toEqual(expect.arrayContaining(FILES.map((f) => f.file)));

    drive.seen.downloaded.length = 0;
    await syncNow();

    // Not "downloaded nothing": memos.json is fetched outside the table loop
    // and is not covered by this yet. What must be true is that no TABLE was
    // fetched again, which is where the fifteen round trips were.
    const tablesRefetched = drive.seen.downloaded.filter((n) => FILES.some((f) => f.file === n));
    expect(tablesRefetched).toEqual([]);
  });

  it('still picks up a change made on the other device', async () => {
    const root = drive.put({ name: 'FreeTime', mimeType: FOLDER_MIME, content: '' });
    for (const { file } of FILES) drive.put({ name: file, parentId: root, content: '[]' });

    await syncNow();

    // Somebody else's laptop writes a to-do and Drive moves the file's time.
    drive.edit('todos.json', JSON.stringify([todo({ id: 't-later', title: 'Added elsewhere' })]));
    await syncNow();

    expect((await db.todos.toArray()).map((t) => t.title)).toContain('Added elsewhere');
  });

  it('still sends a local edit when the remote has not moved', async () => {
    const root = drive.put({ name: 'FreeTime', mimeType: FOLDER_MIME, content: '' });
    for (const { file } of FILES) drive.put({ name: file, parentId: root, content: '[]' });

    await syncNow();

    // Nothing happened on Drive; the change is entirely on this device.
    await db.todos.put(todo({ id: 't-here', title: 'Typed here afterwards', updatedAt: '2026-06-01T10:00:00.000Z' }));
    await syncNow();

    const remote = [...drive.files.values()].find((f) => f.name === 'todos.json');
    expect(remote?.content).toContain('Typed here afterwards');
  });

  /**
   * The notes half, which is the only part of a sync whose cost grew with use:
   * one file per note, and the old code read every one of them on every pass
   * purely to compare text.
   */
  describe('project notes as .md', () => {
    const seedNote = async (markdown: string, updatedAt = '2025-01-01T10:00:00.000Z') => {
      await db.projects.put({
        id: 'era-1',
        name: 'Coding',
        archived: false,
        createdAt: '2025-01-01T10:00:00.000Z',
        updatedAt
      } as Project);
      await db.notes.put({
        id: 'n-1',
        projectId: 'era-1',
        markdown,
        createdAt: '2025-01-01T10:00:00.000Z',
        updatedAt
      } as NoteRow);
    };

    it('writes the note out as a readable .md', async () => {
      await seedNote('# Plans\n\nBuild the thing.');

      await syncNow();

      const md = [...drive.files.values()].find((f) => f.name === 'coding.md');
      expect(md?.content).toContain('Build the thing.');
    });

    it('does not read the .md again when nothing has touched it', async () => {
      await seedNote('# Plans');
      await syncNow(); // writes it
      await syncNow(); // reads once, and earns the mark

      drive.seen.downloaded.length = 0;
      await syncNow();

      expect(drive.seen.downloaded).not.toContain('coding.md');
    });

    /**
     * THE RULE THE SHORTCUT MUST NOT BREAK. A .md edited in Drive by hand is
     * never destroyed — it is parked under a "(conflict …)" name first. Editing
     * a file moves its modifiedTime, so a hand-edit can never take the quiet
     * path; if this ever passes while the conflict copy is missing, the
     * shortcut has started overwriting people's prose.
     */
    it('still parks a hand-edited .md before overwriting it', async () => {
      await seedNote('ours');
      await syncNow();
      await syncNow();

      drive.edit('coding.md', 'somebody typed this straight into Drive');
      await syncNow();

      const parked = [...drive.files.values()].filter((f) => f.name.includes('conflict'));
      expect(parked).toHaveLength(1);
      expect(parked[0].content).toBe('somebody typed this straight into Drive');

      const md = [...drive.files.values()].find((f) => f.name === 'coding.md');
      expect(md?.content).toBe('ours');
    });

    /**
     * Same bug, same shape, on prose. A failed read fell through to the
     * overwrite below it with `remoteText === null`, which skips parking the
     * conflict copy — so a flaky GET quietly replaced whatever somebody had
     * typed into Drive. Nothing is written at all now.
     */
    it('does not overwrite a .md it could not read', async () => {
      await seedNote('ours');
      await syncNow();
      await syncNow();

      drive.edit('coding.md', 'somebody typed this straight into Drive');
      drive.failReads.add('coding.md');
      await syncNow();

      const md = [...drive.files.values()].find((f) => f.name === 'coding.md');
      expect(md?.content).toBe('somebody typed this straight into Drive');
      expect([...drive.files.values()].filter((f) => f.name.includes('conflict'))).toHaveLength(0);
    });

    it('still sends a note edited here', async () => {
      await seedNote('first draft');
      await syncNow();
      await syncNow();

      await db.notes.update('n-1', { markdown: 'second draft', updatedAt: '2026-06-01T10:00:00.000Z' });
      await syncNow();

      const md = [...drive.files.values()].find((f) => f.name === 'coding.md');
      expect(md?.content).toBe('second draft');
    });
  });

  /**
   * The requests a quiet sync still makes are a CHAIN, and the chain is what
   * costs the time: seven requests is nothing, seven round trips in a row is a
   * second and a half. Only the first has to go first; the folder lookups, the
   * listings and the downloads are arranged by what they actually need. If
   * this drops to 1 they are queueing again.
   */
  it('waits on Drive four times, not seven', async () => {
    const root = drive.put({ name: 'FreeTime', mimeType: FOLDER_MIME, content: '' });
    for (const { file } of FILES) drive.put({ name: file, parentId: root, content: '[]' });

    await syncNow();
    await syncNow();

    drive.seen.waves = 0;
    await syncNow();

    // Find the app folder; then its two subfolders and its listing together;
    // then the notes listing and the memos lookup together; then memos.json.
    // Seven requests either way — what changed is how often we wait.
    expect(drive.seen.waves).toBe(4);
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
