import { db } from './db';
import type { Base, Settings, ConflictLog } from './types';
import { now, uid } from './store';
import { mergeRecords, conflictFileName } from './merge';
import { getAccessToken, isConnected } from './google/auth';
import { clearCalendarCache } from './google/calendar';
import {
  findOrCreateFolder, list, readFile, readJsonArray, writeFile, writeBlob, readBlob,
  deleteFile, renameFile, DriveAuthError
} from './google/drive';
import type { DriveFile } from './google/drive';
import { DRIVE_FOLDER, DRIVE_NOTES_FOLDER, DRIVE_MEMOS_FOLDER, isGoogleConfigured } from './config';
import type { Memo } from './types';
import { fileName } from './memos';

/**
 * Background reconciliation (spec 8).
 *
 * Sync is never in the interaction path. Nothing in the app awaits it, no write
 * blocks on it, and a total failure here is invisible apart from a line in
 * Settings. That is the whole reason the local store is the source of truth.
 */

/** Table name in Dexie -> file name in Drive. The Drive names are the spec's. */
export const FILES: { table: keyof typeof db & string; file: string }[] = [
  { table: 'projects', file: 'projects.json' },
  { table: 'todos', file: 'todos.json' },
  { table: 'ideas', file: 'ideas.json' },
  { table: 'buyItems', file: 'buy.json' },
  { table: 'lists', file: 'lists.json' },
  { table: 'listItems', file: 'list-items.json' },
  { table: 'todoLogs', file: 'todo-logs.json' },
  { table: 'habits', file: 'habits.json' },
  { table: 'habitLogs', file: 'habit-logs.json' },
  { table: 'days', file: 'days.json' },
  { table: 'captures', file: 'captures.json' },
  { table: 'habitStateChanges', file: 'habit-state-changes.json' },
  { table: 'widgets', file: 'widgets.json' },
  /*
   * Notes go through the generic per-record merge like everything else, and
   * that is a FIX, not a duplication of syncNotes below.
   *
   * syncNotes writes one readable .md per note into Drive (spec 8.2) and used
   * to be the whole mechanism, which failed in two ways at once. It walks the
   * LOCAL notes, so a note written on the laptop and never seen by the phone
   * was never looked at there — nothing pulled it down, which is exactly the
   * "I added a note on my laptop and it is not on my phone" report. And it
   * named files after the project alone, so once a project could hold a note
   * per section, an era's note and all of its projects' notes wrote to one
   * filename and overwrote each other.
   *
   * The JSON file is now what makes notes correct; the .md files are the
   * readable copy in Drive.
   */
  { table: 'notes', file: 'notes.json' },
  { table: 'quickNotes', file: 'quick-notes.json' }
];

export type SyncState =
  | { status: 'idle'; lastSyncAt?: string }
  | { status: 'syncing' }
  | {
      status: 'paused';
      /**
       * 'signed-out' and 'no-token' look identical from here — neither has a
       * token — but they are opposite situations and must not share a message.
       * A device that has NEVER been connected will not fix itself, because
       * silent renewal only runs for a device that has consented before; one
       * whose hour simply ran out fixes itself at the next launch with no UI.
       * Telling the first it would reconnect on next open is how a laptop sat
       * for days showing none of the projects made on a phone.
       */
      reason: 'signed-out' | 'no-token' | 'offline' | 'not-configured';
    }
  | { status: 'error'; message: string };

let current: SyncState = { status: 'idle' };
const listeners = new Set<(s: SyncState) => void>();

export function onSyncState(fn: (s: SyncState) => void): () => void {
  listeners.add(fn);
  fn(current);
  return () => listeners.delete(fn);
}

function setState(s: SyncState) {
  current = s;
  for (const fn of listeners) fn(s);
}

async function settings(): Promise<Settings | undefined> {
  return db.settings.get('settings');
}

async function patchSettings(fields: Partial<Settings>): Promise<void> {
  const existing = await settings();
  const t = now();
  if (existing) await db.settings.update('settings', { ...fields, updatedAt: t });
  else await db.settings.add({ id: 'settings', ...fields, updatedAt: t });
}

/**
 * A cheap stand-in for "what this table currently holds".
 *
 * Used for one decision only: has our side changed since the last sync that
 * left us equal to Drive? So it has to change whenever the table's content
 * does, and it does not have to be a real hash.
 *
 * Three parts, because any one alone has a hole. The COUNT catches rows
 * appearing or being hard-deleted. The NEWEST `updatedAt` catches an edit,
 * since every write in this app bumps it — that is a hard rule, and this is
 * the second thing relying on it after the merge itself. The SUM catches the
 * contrived rest: one row added and another removed in the same window, where
 * the count comes back level and the newest timestamp is unmoved. It is added
 * rather than concatenated so the order Dexie happens to return rows in cannot
 * change the answer.
 *
 * Being wrong in the "looks unchanged when it is not" direction would mean an
 * edit never leaving this device, which is why it is belt and braces for the
 * sake of a few hundred microseconds.
 */
function hash(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return h;
}

function fingerprint(rows: Base[]): string {
  let newest = '';
  let sum = 0;
  for (const row of rows) {
    if (row.updatedAt > newest) newest = row.updatedAt;
    sum = (sum + hash(row.id + row.updatedAt)) | 0;
  }
  return `${rows.length}:${newest}:${sum}`;
}

/** The same question for one note's prose: is this still the text we wrote? */
function textPrint(text: string): string {
  return `${text.length}:${hash(text)}`;
}

/** The marks carried through a sync: what was true at the end of the last one,
 *  and what will be true at the end of this one. `next` is written into. */
type Marks = {
  seen: Record<string, { modifiedTime: string; fingerprint: string }>;
  next: Record<string, { modifiedTime: string; fingerprint: string }>;
};

/** A short, plain-language note for Settings when a near-simultaneous edit was
 *  discarded. Quiet by default — the user is never interrupted for this. */
async function logOverwrites(table: string, overwrites: { overwritten: Base }[]): Promise<void> {
  if (!overwrites.length) return;
  const rows: ConflictLog[] = overwrites.map((o) => ({
    id: uid(),
    table,
    recordId: o.overwritten.id,
    overwrittenJson: JSON.stringify(o.overwritten),
    createdAt: now(),
    updatedAt: now()
  }));
  await db.conflicts.bulkAdd(rows);
}

/**
 * Project notes, as real .md files in Drive (spec 8.2) — readable and editable
 * by someone who has never heard of this app.
 *
 * EXPORT ONLY. Which version of a note wins is settled by the JSON merge before
 * this runs, so this no longer reads anything back into the database. It used
 * to, and that was the mechanism by which a note could not arrive on a second
 * device at all: this loop walks local notes, and a device that had never seen
 * the note had none to walk.
 *
 * It still refuses to destroy prose. If the file in Drive differs from what we
 * are about to write and was touched more recently than our note, the remote
 * text is parked under a "(conflict <date>)" name first. Losing a paragraph
 * someone wrote is far worse than leaving two files to reconcile.
 */
async function syncNotes(
  token: string,
  notesFolderId: string,
  remote: DriveFile[],
  marks: Marks
): Promise<void> {
  const [notes, projects] = await Promise.all([db.notes.toArray(), db.projects.toArray()]);

  const slug = (name: string) =>
    name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'project';

  for (const note of notes.filter((n) => !n.deletedAt)) {
    const project = projects.find((p) => p.id === note.projectId);
    if (!project) continue;

    // The project inside the era belongs in the name. Without it, an era's own
    // note and every one of its projects' notes are all "crafting.md" and
    // silently overwrite one another on every sync.
    const fileName = note.tag
      ? `${slug(project.name)}--${slug(note.tag)}.md`
      : `${slug(project.name)}.md`;
    const existing = remote.find((f) => f.name === fileName);

    if (!existing) {
      await writeFile(token, {
        name: fileName,
        parentId: notesFolderId,
        content: note.markdown,
        mimeType: 'text/markdown'
      });
      delete marks.next[fileName];
      continue;
    }

    /*
     * ONE READ PER NOTE, EVERY SYNC, WAS THE THING THAT GREW.
     *
     * The table files are fifteen however much you write; notes are one file
     * each, so this loop was the only part of a sync whose cost went up with
     * use — ten more projects meant ten more round trips on every pass,
     * forever, purely to compare text that is almost never different.
     *
     * The read is still what decides, and it still runs whenever Drive's
     * `modifiedTime` is not exactly the one we recorded after our own last
     * write. That is the whole protection: editing a .md in Drive by hand
     * MOVES that time, so a hand-edit can never take the quiet path and can
     * never be overwritten without being parked as a "(conflict …)" copy
     * first. What the mark removes is only the case where nothing has touched
     * the file since we wrote it and our note still says the same thing.
     */
    const mark = marks.seen[fileName];
    const untouched =
      !!existing.modifiedTime && !!mark && mark.modifiedTime === existing.modifiedTime;

    if (untouched && mark.fingerprint === textPrint(note.markdown)) continue;

    if (untouched) {
      // Ours changed, theirs did not. No conflict is possible, so there is
      // nothing to read and nothing to park.
      await writeFile(token, {
        id: existing.id,
        name: fileName,
        parentId: notesFolderId,
        content: note.markdown,
        mimeType: 'text/markdown'
      });
      delete marks.next[fileName];
      continue;
    }

    let remoteText: string | null;
    try {
      remoteText = await readFile(token, existing.id);
    } catch (err) {
      if (err instanceof DriveAuthError) throw err;
      // We do not know what their file says, so we cannot tell whether it was
      // edited in Drive by hand. Writing now would overwrite that edit with no
      // conflict copy parked first — the one thing this function exists to
      // prevent. The mark is untouched, so the next pass reads it again.
      continue;
    }
    if (remoteText === note.markdown) {
      // Identical right now, so this is the moment a mark is earned — which is
      // what makes the pass after an edit the last one to read this file.
      if (existing.modifiedTime) {
        marks.next[fileName] = {
          modifiedTime: existing.modifiedTime,
          fingerprint: textPrint(note.markdown)
        };
      }
      continue;
    }

    // Someone edited the .md in Drive directly since we last wrote it. The
    // database has already decided which note wins, so this keeps their text
    // rather than adopting it.
    const remoteNewer = !!existing.modifiedTime && existing.modifiedTime > note.updatedAt;
    if (remoteNewer && remoteText !== null) {
      await writeFile(token, {
        name: conflictFileName(fileName),
        parentId: notesFolderId,
        content: remoteText,
        mimeType: 'text/markdown'
      });
    }

    await writeFile(token, {
      id: existing.id,
      name: fileName,
      parentId: notesFolderId,
      content: note.markdown,
      mimeType: 'text/markdown'
    });
    delete marks.next[fileName];
  }
}

/**
 * Voice memos: metadata like everything else, audio as real files.
 *
 * The audio cannot ride in memos.json. An hour of recordings is around 50 MB,
 * base64 adds a third, and it would make the metadata file larger than the
 * whole rest of the database — re-uploaded in full every time a title changed.
 * So the bytes go to Drive as ordinary audio files, which has the pleasant
 * side effect that they can be played and shared from Drive directly.
 *
 * THE DANGEROUS PART is the metadata merge. Running memos through the generic
 * table loop would `JSON.stringify` a Blob into `{}` and then bulkPut that back
 * over the local row — silently destroying the only copy of a recording. So the
 * blob is stripped before merging and reattached from the local row afterwards,
 * and it is never taken from the remote side at all.
 *
 * Downloads are deliberately NOT done here. Metadata is small and syncs
 * everywhere; the audio is fetched on demand the first time you press play, so
 * a laptop does not quietly pull down every recording ever made.
 */
async function syncMemos(
  token: string,
  memosFolderId: string,
  remoteFile: DriveFile | undefined
): Promise<void> {
  const local = await db.memos.toArray();
  const localById = new Map(local.map((m) => [m.id, m]));

  const remoteMeta = remoteFile ? await readJsonArray<Memo>(token, remoteFile.id) : [];

  // Blobs are never serialised, never compared, and never merged.
  const strip = (m: Memo): Memo => ({ ...m, blob: undefined });
  const { merged, overwrites, localChanged, remoteChanged } = mergeRecords(
    local.map(strip),
    remoteMeta.map(strip)
  );
  await logOverwrites('memos', overwrites);

  if (localChanged) {
    applyingRemote = true;
    try {
      await db.memos.bulkPut(
        merged.map((m) => {
          const mine = localById.get(m.id);
          // A tombstone drops the bytes; otherwise whatever this device already
          // holds is kept exactly as it was.
          return { ...m, blob: m.deletedAt ? undefined : mine?.blob };
        })
      );
    } finally {
      applyingRemote = false;
    }
  }

  /*
   * Names carry the era and the project, so the flat folder in Drive groups
   * itself and Drive's own search finds "every Valerie recording" without the
   * app. Resolved here because a memo stores ids, and a file name has to be
   * words — and words that follow a rename.
   */
  const eras = await db.projects.toArray();
  const whereOf = (memo: Memo) => {
    const era = eras.find((p) => p.id === memo.projectId);
    return { era: era?.name, project: memo.tag };
  };

  // Upload anything recorded here that Drive has not got yet.
  const fresh = await db.memos.toArray();
  let uploaded = false;
  for (const memo of fresh) {
    if (memo.deletedAt || memo.driveFileId || !memo.blob) continue;
    const name = fileName(memo, whereOf(memo));
    const id = await writeBlob(token, {
      name,
      parentId: memosFolderId,
      blob: memo.blob,
      mimeType: memo.mime
    });
    // Bookkeeping, so it must not look like a user edit to the next merge.
    applyingRemote = true;
    try {
      await db.memos.update(memo.id, { driveFileId: id, driveName: name, updatedAt: now() });
    } finally {
      applyingRemote = false;
    }
    uploaded = true;
  }

  /*
   * And keep the names true afterwards.
   *
   * A memo filed a week later, an era renamed, a title finally typed — all
   * change where the recording belongs, and a file called after the old answer
   * is worse than one called nothing, because it reads as fact. `driveName`
   * remembers what it is called so this costs one comparison rather than
   * fetching every file's metadata every time.
   */
  for (const memo of fresh) {
    if (memo.deletedAt || !memo.driveFileId) continue;
    /*
     * Never rename on the strength of something this device does not know yet.
     *
     * A memo pointing at an era whose record has not arrived here resolves to
     * no era, and renaming on that would STRIP the era from the file — then the
     * device that does know would put it back on its next sync, and the two
     * would take turns renaming the same file forever. The generic table loop
     * runs before this and brings the eras down, so the gap is small; small is
     * not the same as closed.
     */
    if (memo.projectId && !eras.some((p) => p.id === memo.projectId)) continue;
    const want = fileName(memo, whereOf(memo));
    if (want === memo.driveName) continue;
    await renameFile(token, memo.driveFileId, want);
    applyingRemote = true;
    try {
      await db.memos.update(memo.id, { driveName: want, updatedAt: now() });
    } finally {
      applyingRemote = false;
    }
  }

  // Audio the user deleted goes for real, on every device and in Drive.
  for (const memo of fresh) {
    if (!memo.deletedAt || !memo.driveFileId) continue;
    await deleteFile(token, memo.driveFileId);
    applyingRemote = true;
    try {
      await db.memos.update(memo.id, { driveFileId: undefined, updatedAt: now() });
    } finally {
      applyingRemote = false;
    }
    uploaded = true;
  }

  if (remoteChanged || !remoteFile || uploaded) {
    const toWrite = (await db.memos.toArray()).map(strip);
    await writeFile(token, {
      id: remoteFile?.id,
      name: 'memos.json',
      parentId: memosFolderId,
      content: JSON.stringify(toWrite, null, 2)
    });
  }
}

/**
 * Fetch one recording's audio, the first time it is played on this device.
 *
 * Returns null when there is nothing to fetch — no connection, signed out, or
 * the memo genuinely has no audio anywhere. The caller says so rather than
 * pretending the recording is broken.
 */
export async function downloadMemoAudio(memoId: string): Promise<Blob | null> {
  const memo = await db.memos.get(memoId);
  if (!memo || memo.deletedAt) return null;
  if (memo.blob) return memo.blob;
  if (!memo.driveFileId || !navigator.onLine) return null;

  const token = await getAccessToken();
  if (!token) return null;

  const blob = await readBlob(token, memo.driveFileId);
  if (!blob) return null;

  applyingRemote = true;
  try {
    await db.memos.update(memoId, { blob });
  } finally {
    applyingRemote = false;
  }
  return blob;
}

/**
 * One full pass: pull every file, merge per record, write back whatever
 * changed on either side.
 *
 * DOWNLOADS GO TOGETHER, UPLOADS GO ONE AT A TIME, and the split is the point.
 *
 * This used to be wholly sequential, on the reasoning that "ten concurrent
 * uploads to Drive invites rate limiting, and there is no deadline here worth
 * defending". The first half of that is still true and is why the writes below
 * are still a plain loop. The second half stopped being true the moment a sync
 * took long enough to notice: fifteen tables fetched one after another is
 * fifteen round trips to wait through, and reported as *"syncing now takes
 * about 10 to 15 seconds"*. Fifteen parallel GETs are one wait and are nothing
 * to Drive, which counts requests per minute in the thousands.
 *
 * It also makes a failure cleaner than it was. Fetch-then-merge means a
 * download that dies halfway writes NOTHING, where the old loop had already
 * merged and uploaded the tables it got to before the one that failed.
 */
export async function syncNow(): Promise<SyncState> {
  // The calendar is a read, not part of Drive reconciliation — but "sync" is
  // reasonably taken to mean "go and get the latest", and a test event added
  // in Google two minutes ago should turn up when asked for. Clearing costs
  // nothing: the next read fetches, and nothing fetches on its own.
  clearCalendarCache();
  if (!isGoogleConfigured()) {
    const s: SyncState = { status: 'paused', reason: 'not-configured' };
    setState(s);
    return s;
  }
  if (!navigator.onLine) {
    const s: SyncState = { status: 'paused', reason: 'offline' };
    setState(s);
    return s;
  }

  if (!(await isConnected())) {
    // Never signed in on this device, or signed out on purpose. Nothing is
    // wrong and nothing is pending — there is just no account to sync with.
    const s: SyncState = { status: 'paused', reason: 'signed-out' };
    setState(s);
    return s;
  }

  const token = await getAccessToken();
  if (!token) {
    // The hour ran out. Local writes carry on regardless; the next safe moment
    // renews the token and this picks up where it left off.
    const s: SyncState = { status: 'paused', reason: 'no-token' };
    setState(s);
    return s;
  }

  setState({ status: 'syncing' });

  try {
    /*
     * WHAT IS LEFT IS A CHAIN, SO THE CHAIN IS WHAT GETS SHORTENED.
     *
     * Once the table files stopped being downloaded on a quiet sync, the floor
     * was seven requests that each waited for the one before: find FreeTime,
     * find notes, find memos, list FreeTime, list notes, look for memos.json,
     * read memos.json. Seven requests is nothing; seven round trips in a row
     * is a second and a half, and it was most of what was still felt.
     *
     * Only the first genuinely has to go first. Everything else is arranged by
     * what it actually depends on:
     *
     *   1. the app folder
     *   2. the two folders inside it, AND its listing — all three need only (1)
     *   3. the table downloads, the notes listing and the memos lookup — these
     *      need (2) but not each other
     *   4. memos.json, which needs its id from (3)
     *
     * Four waits instead of seven, with no request added or removed and
     * nothing about the merging changed.
     */
    const folderId = await findOrCreateFolder(token, DRIVE_FOLDER);

    const [notesFolderId, memosFolderId, remoteFiles] = await Promise.all([
      findOrCreateFolder(token, DRIVE_NOTES_FOLDER, folderId),
      findOrCreateFolder(token, DRIVE_MEMOS_FOLDER, folderId),
      list(token, { parentId: folderId })
    ]);
    const ids: Record<string, string> = {};

    /*
     * WHAT A QUIET SYNC COSTS, which until now was the same as a busy one.
     *
     * Every pass downloaded all fifteen files in order to discover that
     * fourteen of them had not changed. The listing above already carries each
     * file's `modifiedTime` and it was being thrown away.
     *
     * So a file is skipped when BOTH sides are provably the same as they were
     * at the end of a sync that left them equal: Drive's `modifiedTime` is
     * byte-identical to the one recorded then, and our own table still
     * fingerprints the same. Anything else — no record, no modifiedTime, the
     * file missing from Drive, either side moved — takes the full path.
     *
     * THE INVARIANT IS WRITTEN AT THE OTHER END. `nextSeen[file]` is set only
     * where no upload was needed, which is precisely the case where local and
     * remote were found to be identical, and it is DELETED whenever we upload,
     * because Drive's new modifiedTime belongs to our own write and we were
     * not told it. The cost of that is one extra download, next sync, for the
     * one or two files that actually changed. The alternative was asking Drive
     * to hand the new time back on every write, which widens drive.ts's API
     * for every caller to save a request on a file that just changed anyway.
     *
     * A sync that throws partway writes no settings at all, so a half-finished
     * pass leaves the old marks in place and the next one re-checks everything.
     */
    const saved = await settings();
    const seen = saved?.driveSeen ?? {};
    const nextSeen: Record<string, { modifiedTime: string; fingerprint: string }> = { ...seen };

    // Every table's local rows and, for the ones that need it, its remote
    // contents — fetched together. Nothing is written here.
    const [fetched, noteFiles, memoFiles] = await Promise.all([
      Promise.all(
        FILES.map(async ({ table, file }) => {
          const existing = remoteFiles.find((f) => f.name === file);
          const local = (await (db[table] as never as { toArray(): Promise<Base[]> }).toArray()) ?? [];
          const print = fingerprint(local);

          const mark = seen[file];
          const settled =
            !!existing &&
            !!existing.modifiedTime &&
            !!mark &&
            mark.modifiedTime === existing.modifiedTime &&
            mark.fingerprint === print;

          /*
           * A read that FAILED is not an empty file, and the difference is
           * destructive. mergeRecords reads an empty remote as "Drive has
           * nothing", makes this device authoritative and uploads its copy
           * over a file that was perfectly good. So a table whose remote
           * could not be read is skipped for this pass and both sides are
           * left exactly as they are.
           */
          let remote: Base[] = [];
          let unread = false;
          if (existing && !settled) {
            try {
              remote = await readJsonArray<Base>(token, existing.id);
            } catch (err) {
              if (err instanceof DriveAuthError) throw err;
              unread = true;
            }
          }

          return { table, file, existing, local, settled, remote, unread };
        })
      ),
      list(token, { parentId: notesFolderId }),
      list(token, { parentId: memosFolderId, name: 'memos.json' })
    ]);

    for (const { table, file, existing, local, settled, remote, unread } of fetched) {
      if (settled && existing) {
        // Neither side has moved since they were last found identical.
        ids[file] = existing.id;
        continue;
      }

      if (unread) {
        // Nothing is written in either direction. The mark is left alone too,
        // so the next pass finds this file unsettled and reads it again.
        if (existing) ids[file] = existing.id;
        continue;
      }

      const { merged, overwrites, localChanged, remoteChanged } = mergeRecords(local, remote);

      if (localChanged) {
        applyingRemote = true;
        try {
          await (db[table] as never as { bulkPut(rows: Base[]): Promise<unknown> }).bulkPut(merged);
        } finally {
          applyingRemote = false;
        }
      }
      await logOverwrites(table, overwrites);

      if (remoteChanged || !existing) {
        const id = await writeFile(token, {
          id: existing?.id,
          name: file,
          parentId: folderId,
          content: JSON.stringify(merged, null, 2)
        });
        ids[file] = id;
        // Drive's modifiedTime is now our own write's, and it was not reported
        // back. Forget the mark rather than record one that is a guess.
        delete nextSeen[file];
      } else if (existing) {
        ids[file] = existing.id;
        // Nothing needed sending, which is the same as saying the two sides
        // are identical right now. That is the only moment a mark is earned.
        if (existing.modifiedTime) {
          nextSeen[file] = { modifiedTime: existing.modifiedTime, fingerprint: fingerprint(merged) };
        }
      }
    }

    await syncNotes(token, notesFolderId, noteFiles, { seen, next: nextSeen });
    await syncMemos(token, memosFolderId, memoFiles[0]);

    const lastSyncAt = now();
    await patchSettings({
      driveFolderId: folderId,
      driveNotesFolderId: notesFolderId,
      driveFileIds: ids,
      driveSeen: nextSeen,
      lastSyncAt
    });

    const s: SyncState = { status: 'idle', lastSyncAt };
    setState(s);
    return s;
  } catch (err) {
    if (err instanceof DriveAuthError) {
      const s: SyncState = { status: 'paused', reason: 'no-token' };
      setState(s);
      return s;
    }
    const s: SyncState = { status: 'error', message: (err as Error).message };
    setState(s);
    return s;
  }
}

// ------------------------------------------------------------- triggers (8.4)

let debounceTimer: ReturnType<typeof setTimeout> | undefined;
let intervalTimer: ReturnType<typeof setInterval> | undefined;
let running = false;

/** Serialised: a second pass never starts on top of a first. */
async function runOnce(): Promise<void> {
  if (running) return;
  running = true;
  try {
    await syncNow();
  } finally {
    running = false;
  }
}

/** Called after any write. Debounced, so a burst of captures is one sync. */
export function scheduleSync(delayMs = 10_000): void {
  if (applyingRemote) return;
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => void runOnce(), delayMs);
}

/**
 * Set while sync writes merged records into the local store. Without it, our
 * own bulkPut would look like a user edit, schedule another sync, and the app
 * would chase its own tail — harmlessly, but forever.
 */
let applyingRemote = false;

/**
 * Subscribes to every table's writes via Dexie's own hooks, rather than making
 * store.ts call out to sync after each mutation. One registration covers every
 * write path there will ever be, including the Gemini assistant's in phase 4 —
 * a list of manual call sites would have quietly missed those.
 */
function watchWrites(): () => void {
  const events = ['creating', 'updating', 'deleting'] as const;
  const bump = () => scheduleSync();
  const registered: { table: { hook: (n: string) => { unsubscribe(f: unknown): void } }; event: string }[] = [];

  for (const table of db.tables) {
    // Sync writes its own bookkeeping here; watching it would be self-referential.
    if (table.name === 'settings' || table.name === 'conflicts') continue;
    for (const event of events) {
      (table as unknown as { hook(n: string, f: unknown): void }).hook(event, bump);
      registered.push({ table: table as never, event });
    }
  }

  return () => {
    for (const { table, event } of registered) table.hook(event).unsubscribe(bump);
  };
}

/**
 * Wires up the spec's triggers: at start, after writes (via scheduleSync), on
 * the way back to the foreground, when the network returns, and on a slow
 * interval. Nothing here is awaited by the UI.
 *
 * THE INTERVAL IS NOT CLEARED WHEN THE TAB IS HIDDEN — it keeps ticking and
 * checks `visibilityState` itself, so a hidden tab costs one comparison every
 * five minutes and makes no Drive calls. (This comment used to claim the timer
 * was cleared, which it never was. Same outcome, but the next person to read
 * it would have gone looking for a clearInterval that does not exist.)
 *
 * **The same code syncs very differently on the two devices, and that is iOS
 * rather than anything here.** A browser window behind another window is still
 * `visible`, so a laptop left open reconciles every five minutes all day — the
 * same fact that makes the Google token's renewal watch necessary. An
 * installed app on a phone is SUSPENDED, so its timers do not run at all:
 * there it syncs when you bring it to the front, ten seconds after an edit,
 * and on the interval only while you are actually looking at it.
 */
export function startSync(): () => void {
  const onVisible = () => {
    if (document.visibilityState === 'visible') void runOnce();
  };

  const stopWatching = watchWrites();

  void runOnce();
  document.addEventListener('visibilitychange', onVisible);
  window.addEventListener('online', onVisible);
  intervalTimer = setInterval(() => {
    if (document.visibilityState === 'visible') void runOnce();
  }, 5 * 60 * 1000);

  return () => {
    stopWatching();
    document.removeEventListener('visibilitychange', onVisible);
    window.removeEventListener('online', onVisible);
    clearInterval(intervalTimer);
    clearTimeout(debounceTimer);
  };
}
