/**
 * Google Drive REST v3, hand-rolled.
 *
 * The official client library is large, assumes a bundler-unfriendly global,
 * and we need five calls. Raw fetch is smaller and clearer about exactly what
 * crosses the wire.
 *
 * Everything here works within the drive.file scope, which grants access ONLY
 * to files this app created. A practical consequence: `list` cannot see the
 * user's other files at all, so a query that finds nothing means "we never
 * made it", not "it isn't there".
 */

const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const FOLDER_MIME = 'application/vnd.google-apps.folder';

export class DriveAuthError extends Error {
  constructor() {
    super('Drive rejected the access token.');
    this.name = 'DriveAuthError';
  }
}

/**
 * Any other HTTP failure, with the status KEPT.
 *
 * The status is the whole point: 404 means "this file is not there", which is
 * a fact about the data, while a 5xx or a rate limit means "we did not find
 * out", which is a fact about the network. Those two must not reach a caller
 * as the same value — see readFile.
 */
export class DriveHttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
    this.name = 'DriveHttpError';
  }
}

export interface DriveFile {
  id: string;
  name: string;
  modifiedTime?: string;
}

async function call(token: string, url: string, init: RequestInit = {}): Promise<Response> {
  const res = await fetch(url, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, ...(init.headers ?? {}) }
  });
  // 401 means the hour ran out. The caller stops and waits for a safe moment
  // to renew rather than redirecting from inside a background sync.
  if (res.status === 401) throw new DriveAuthError();
  if (!res.ok) {
    throw new DriveHttpError(
      res.status,
      `Drive ${init.method ?? 'GET'} ${res.status}: ${await res.text()}`
    );
  }
  return res;
}

/** Files this app created, optionally within one folder. */
export async function list(
  token: string,
  opts: { name?: string; parentId?: string; mimeType?: string } = {}
): Promise<DriveFile[]> {
  const clauses = ['trashed = false'];
  if (opts.name) clauses.push(`name = '${opts.name.replace(/'/g, "\\'")}'`);
  if (opts.parentId) clauses.push(`'${opts.parentId}' in parents`);
  if (opts.mimeType) clauses.push(`mimeType = '${opts.mimeType}'`);

  const params = new URLSearchParams({
    q: clauses.join(' and '),
    fields: 'files(id,name,modifiedTime)',
    spaces: 'drive',
    pageSize: '200'
  });
  const res = await call(token, `${API}/files?${params}`);
  return (await res.json()).files ?? [];
}

export async function createFolder(
  token: string,
  name: string,
  parentId?: string
): Promise<string> {
  const res = await call(token, `${API}/files?fields=id`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name,
      mimeType: FOLDER_MIME,
      ...(parentId ? { parents: [parentId] } : {})
    })
  });
  return (await res.json()).id;
}

/**
 * A folder by name, made if it is not there.
 *
 * Rediscovered on every sync rather than only remembered — clearing site data
 * must not orphan the user's Drive copy and start a duplicate FreeTime folder
 * next to it. That is three lookups a sync, and they are deliberate; what
 * changed is only that sync.ts now runs the two it can run together, and
 * overlaps them with work that does not depend on them.
 *
 * This used to be wrapped in an `ensureFolders` that did all three in a row.
 * That wrapper is gone rather than left unused: it had exactly one caller, and
 * a function with no call site is a feature that does not exist.
 */
export async function findOrCreateFolder(
  token: string,
  name: string,
  parentId?: string
): Promise<string> {
  const found = await list(token, { name, parentId, mimeType: FOLDER_MIME });
  if (found[0]) return found[0].id;
  return createFolder(token, name, parentId);
}

/**
 * Creates or replaces a file's contents.
 *
 * Creating needs metadata (name, parent) AND bytes in one request, which Drive
 * expresses as a multipart/related body — two parts, a JSON one and a content
 * one, separated by a boundary string. Updating is simpler: the file already
 * knows its name and parent, so uploadType=media sends bare bytes.
 */
export async function writeFile(
  token: string,
  opts: { id?: string; name: string; parentId: string; content: string; mimeType?: string }
): Promise<string> {
  const mimeType = opts.mimeType ?? 'application/json';

  if (opts.id) {
    const res = await call(token, `${UPLOAD}/files/${opts.id}?uploadType=media&fields=id`, {
      method: 'PATCH',
      headers: { 'Content-Type': mimeType },
      body: opts.content
    });
    return (await res.json()).id;
  }

  const boundary = `ft${crypto.randomUUID().replace(/-/g, '')}`;
  const body =
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${JSON.stringify({ name: opts.name, parents: [opts.parentId] })}\r\n` +
    `--${boundary}\r\n` +
    `Content-Type: ${mimeType}\r\n\r\n` +
    `${opts.content}\r\n` +
    `--${boundary}--`;

  const res = await call(token, `${UPLOAD}/files?uploadType=multipart&fields=id`, {
    method: 'POST',
    headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
    body
  });
  return (await res.json()).id;
}

/**
 * The same, for bytes.
 *
 * Kept separate from writeFile rather than folded into it, because the two
 * differ in more than a type: a multipart body containing binary cannot be
 * assembled as a string. Concatenating a Blob into a template literal
 * stringifies it to "[object Blob]" and uploads nineteen bytes of nonsense with
 * a perfectly successful 200 — a corruption that only shows up later, on
 * another device, when the audio will not play. Building the body as a Blob of
 * parts keeps the bytes intact.
 */
export async function writeBlob(
  token: string,
  opts: { id?: string; name: string; parentId: string; blob: Blob; mimeType?: string }
): Promise<string> {
  const mimeType = opts.mimeType ?? opts.blob.type ?? 'application/octet-stream';

  if (opts.id) {
    const res = await call(token, `${UPLOAD}/files/${opts.id}?uploadType=media&fields=id`, {
      method: 'PATCH',
      headers: { 'Content-Type': mimeType },
      body: opts.blob
    });
    return (await res.json()).id;
  }

  const boundary = `ft${crypto.randomUUID().replace(/-/g, '')}`;
  const body = new Blob([
    `--${boundary}\r\n`,
    `Content-Type: application/json; charset=UTF-8\r\n\r\n`,
    `${JSON.stringify({ name: opts.name, parents: [opts.parentId] })}\r\n`,
    `--${boundary}\r\n`,
    `Content-Type: ${mimeType}\r\n\r\n`,
    opts.blob,
    `\r\n--${boundary}--`
  ]);

  const res = await call(token, `${UPLOAD}/files?uploadType=multipart&fields=id`, {
    method: 'POST',
    headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
    body
  });
  return (await res.json()).id;
}

/** File contents as bytes, or null if the id no longer resolves. */
export async function readBlob(token: string, id: string): Promise<Blob | null> {
  try {
    const res = await call(token, `${API}/files/${id}?alt=media`);
    return await res.blob();
  } catch (err) {
    if (err instanceof DriveAuthError) throw err;
    return null;
  }
}

/**
 * Really deletes, which almost nothing in this app does.
 *
 * Used only for the audio of a memo the user deleted. The memo's own row stays
 * as a tombstone the way every other record does; it is the megabytes that go,
 * because keeping audio somebody explicitly threw away is not what "nothing is
 * ever hard-deleted" was protecting.
 */
export async function deleteFile(token: string, id: string): Promise<void> {
  try {
    await call(token, `${API}/files/${id}`, { method: 'DELETE' });
  } catch (err) {
    if (err instanceof DriveAuthError) throw err;
    // Already gone is the desired state, so a 404 here is success.
  }
}

/**
 * Rename a file in place.
 *
 * This is the whole reason the era and project live in the NAME rather than in
 * a folder tree. Re-file a memo or rename an era and correcting Drive is one
 * metadata patch on one file — where a tree would mean moving files between
 * folders, creating the ones that do not exist yet, and leaving a half-moved
 * structure behind if any of it fails or the device is offline.
 */
export async function renameFile(token: string, id: string, name: string): Promise<void> {
  try {
    await call(token, `${API}/files/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name })
    });
  } catch (err) {
    if (err instanceof DriveAuthError) throw err;
    // A name is cosmetic. The audio is still there under the old one, and the
    // next sync tries again — never worth failing a sync over.
  }
}

/**
 * File contents as text, or null if the id no longer resolves.
 *
 * NULL MEANS GONE, AND NOTHING ELSE. This used to swallow every failure and
 * return null for all of them, which quietly conflated "there is nothing in
 * this file" with "we could not read it" — and the callers act on the first.
 * The merge reads an empty remote as "Drive has nothing" and answers by
 * uploading this device's copy over it, so one transient 5xx or rate limit on
 * a single GET was enough to push a stale table over a perfectly good one.
 * syncNotes had the same shape: a failed read fell through to overwriting a
 * .md that may have been edited in Drive by hand.
 *
 * So only a status that really says the file is not there returns null. Every
 * other failure throws and the caller skips that file for this pass, leaving
 * both sides exactly as they were.
 */
export async function readFile(token: string, id: string): Promise<string | null> {
  try {
    const res = await call(token, `${API}/files/${id}?alt=media`);
    return await res.text();
  } catch (err) {
    if (err instanceof DriveAuthError) throw err;
    if (err instanceof DriveHttpError && (err.status === 404 || err.status === 410)) return null;
    throw err;
  }
}

/**
 * Reads and parses a JSON array.
 *
 * Returning [] is kept for the two cases where it is genuinely true: the file
 * is gone, or it was FETCHED and will not parse. For the second, treating the
 * remote as empty is the recovery — the next write restores the full local
 * set over the corruption.
 *
 * It no longer covers a failed read, which is not the same thing at all and
 * now throws. See readFile.
 */
export async function readJsonArray<T>(token: string, id: string): Promise<T[]> {
  const text = await readFile(token, id);
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}
