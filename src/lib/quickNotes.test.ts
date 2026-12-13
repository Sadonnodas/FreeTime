import { describe, it, expect, beforeEach } from 'vitest';
import { db } from './db';
import {
  createQuickNote, updateQuickNote, softDelete, createProject, setProjectTags, setProjectTagSleeping,
  saveNote, getNote, quickNoteToProjectNote, quickNoteToProject, setQuickNoteImage
} from './store';

beforeEach(async () => {
  await Promise.all(db.tables.map((t) => t.clear()));
});

describe('quick notes', () => {
  it('are written, rewritten and deleted by tombstone like everything else', async () => {
    const id = await createQuickNote('Hall');
    await updateQuickNote(id, 'Hall\n2.43 m by 1.10 m');
    const note = (await db.quickNotes.get(id))!;
    expect(note.text).toBe('Hall\n2.43 m by 1.10 m');
    expect(note.updatedAt >= note.createdAt).toBe(true);

    await softDelete('quickNotes', id);
    // Kept as a tombstone so the delete syncs instead of the note resurrecting.
    expect((await db.quickNotes.get(id))!.deletedAt).toBeTruthy();
  });
});

describe('a quick note moving on', () => {
  it("is appended to a project's notes, never replacing them, and leaves", async () => {
    const home = await createProject('Home');
    await setProjectTags(home, ['Bedroom']);
    await saveNote(home, 'Paint: Farrow 239', 'Bedroom');
    const id = await createQuickNote('Wall 3.20 wide');
    expect(await quickNoteToProjectNote(id, home, 'Bedroom')).toBe(true);
    expect((await getNote(home, 'Bedroom'))!.markdown).toBe('Paint: Farrow 239\n\nWall 3.20 wide');
    expect((await db.quickNotes.get(id))!.deletedAt).toBeTruthy();
    // A project name the era does not have lands on the era's own note.
    const other = await createQuickNote('Fuse box: left');
    await quickNoteToProjectNote(other, home, 'Nope');
    expect((await getNote(home))!.markdown).toBe('Fuse box: left');
  });

  it('becomes a project, named by the user, with the note as its notes', async () => {
    const home = await createProject('Home');
    await setProjectTags(home, ['Attic']);
    await setProjectTagSleeping(home, 'Attic', true);
    const id = await createQuickNote('Shed\nbase 2x3 m, slab 10cm');
    expect(await quickNoteToProject(id, home, 'Attic')).toBe('name-taken');
    expect(await quickNoteToProject(id, home, 'Shed')).toBe('started');
    const era = (await db.projects.get(home))!;
    expect(era.tags).toEqual(['Attic', 'Shed']);
    expect(era.sleepingTags).toEqual(['Attic']);
    expect((await getNote(home, 'Shed'))!.markdown).toBe('Shed\nbase 2x3 m, slab 10cm');
    expect((await db.quickNotes.get(id))!.deletedAt).toBeTruthy();
  });
});

/**
 * A photo on a quick note (`QuickNote.image`).
 *
 * What is pinned here is the half that fails SILENTLY. Both ways a note moves
 * on carry its words and then tombstone the note, so a photo they forgot would
 * not be deleted — it would be invisible, with the note it belonged to gone
 * and nothing on any screen to say a picture had ever existed. That is the
 * single most repeated failure in this project's notes, and it is why these
 * assert the destination rather than only that the move returned true.
 */
describe('a photo on a quick note', () => {
  const PIXEL = 'data:image/jpeg;base64,/9j/aaa';

  it('is removed by undefined rather than blanked, so its bytes leave the row', async () => {
    const id = await createQuickNote('Hall');
    await setQuickNoteImage(id, PIXEL);
    expect((await db.quickNotes.get(id))!.image).toBe(PIXEL);

    await setQuickNoteImage(id, undefined);
    // Dexie's update() DELETES a property given undefined. Load-bearing: a
    // blanked-but-present photo would ride inside quick-notes.json on every
    // sync for ever, which is exactly what the THUMB_EDGE cap exists to stop.
    expect('image' in (await db.quickNotes.get(id))!).toBe(false);
  });

  it("becomes a photo block when the note is appended to a project's notes", async () => {
    const home = await createProject('Home');
    await setProjectTags(home, ['Bedroom']);
    const id = await createQuickNote('Wall 3.20 wide', 'Bedroom wall');
    await setQuickNoteImage(id, PIXEL);

    expect(await quickNoteToProjectNote(id, home, 'Bedroom')).toBe(true);
    const blocks = await db.widgets.where('projectId').equals(home).toArray();
    expect(blocks).toHaveLength(1);
    expect(blocks[0].kind).toBe('image');
    expect(blocks[0].image).toBe(PIXEL);
    // On the project the words went to, not loose on the era.
    expect(blocks[0].tag).toBe('Bedroom');
    expect(blocks[0].title).toBe('Bedroom wall');
  });

  it('becomes a photo block on the new project when the note becomes one', async () => {
    const home = await createProject('Home');
    const id = await createQuickNote('Studs every 40cm');
    await setQuickNoteImage(id, PIXEL);

    expect(await quickNoteToProject(id, home, 'Closet')).toBe('started');
    const blocks = await db.widgets.where('projectId').equals(home).toArray();
    expect(blocks).toHaveLength(1);
    expect(blocks[0].image).toBe(PIXEL);
    expect(blocks[0].tag).toBe('Closet');
  });

  it('leaves no block behind when there was no photo', async () => {
    const home = await createProject('Home');
    const id = await createQuickNote('Just words');
    await quickNoteToProject(id, home, 'Closet');
    expect(await db.widgets.where('projectId').equals(home).toArray()).toHaveLength(0);
  });
});
