import { describe, it, expect, beforeEach } from 'vitest';
import { db } from './db';
import {
  createProject,
  setProjectTags,
  getNote,
  saveNote,
  renameProjectTag,
  removeProjectTag,
  createTodo,
  updateTodo,
  createBuyItem,
  updateBuyItem,
  setProjectTagColor,
  setProjectTagDescription,
  projectTagColor,
  moveProjectTag,
  setProjectTagSleeping
} from './store';
import { addWidget, setWidgetTag, widgetsFor } from './widgets';

/**
 * A project holds a note per section, which is what makes "lyrics for this song,
 * separate from lyrics for the next" work.
 *
 * The pairing is matched in code rather than by a compound index: IndexedDB
 * skips a record when any part of a compound key is undefined, so every
 * project-level note that predates sections would have dropped straight out of
 * the index meant to keep it unique.
 */

async function reset() {
  await Promise.all(db.tables.map((t) => t.clear()));
}
beforeEach(reset);

describe('notes per section', () => {
  it('keeps a section note apart from the project note', async () => {
    const p = await createProject('Music');
    await saveNote(p, 'general studio notes');
    await saveNote(p, 'verse one goes like this', 'Remi');

    expect((await getNote(p))!.markdown).toBe('general studio notes');
    expect((await getNote(p, 'Remi'))!.markdown).toBe('verse one goes like this');
  });

  it('keeps two songs apart', async () => {
    const p = await createProject('Music');
    await saveNote(p, 'lyrics A', 'Remi');
    await saveNote(p, 'lyrics B', 'Bridge Kid');

    expect((await getNote(p, 'Remi'))!.markdown).toBe('lyrics A');
    expect((await getNote(p, 'Bridge Kid'))!.markdown).toBe('lyrics B');
    expect(await db.notes.count()).toBe(2);
  });

  it('updates in place rather than making a second note', async () => {
    const p = await createProject('Music');
    await saveNote(p, 'first', 'Remi');
    await saveNote(p, 'second', 'Remi');

    expect(await db.notes.count()).toBe(1);
    expect((await getNote(p, 'Remi'))!.markdown).toBe('second');
  });

  it('treats a note written before sections existed as the project note', async () => {
    const p = await createProject('Music');
    // No tag at all, the shape every existing row has.
    await db.notes.add({
      id: 'legacy',
      projectId: p,
      markdown: 'from before',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    });
    expect((await getNote(p))!.markdown).toBe('from before');
    expect(await getNote(p, 'Remi')).toBeUndefined();
  });
});

describe('renaming a section', () => {
  it('brings its to-dos, its note and its recordings with it', async () => {
    const p = await createProject('Music');
    await setProjectTags(p, ['Remi']);
    const todo = await createTodo('re-amp guitars', { projectId: p });
    await updateTodo(todo, { tag: 'Remi' });
    await saveNote(p, 'verse one', 'Remi');
    await db.memos.add({
      id: 'm1',
      mime: 'audio/wav',
      durationMs: 1000,
      recordedAt: '2026-08-01T00:00:00.000Z',
      projectId: p,
      tag: 'Remi',
      createdAt: '2026-08-01T00:00:00.000Z',
      updatedAt: '2026-08-01T00:00:00.000Z'
    });

    await renameProjectTag(p, 'Remi', 'Remi (final)');

    // Missing any one of the three would silently detach a song's lyrics from
    // the song they belong to.
    expect((await db.projects.get(p))!.tags).toEqual(['Remi (final)']);
    expect((await db.todos.get(todo))!.tag).toBe('Remi (final)');
    expect((await db.memos.get('m1'))!.tag).toBe('Remi (final)');
    expect((await getNote(p, 'Remi (final)'))!.markdown).toBe('verse one');
  });

  it('carries a blocks and shopping through a rename too', async () => {
    // Everything a project inside an era owns has to move together. A block or
    // a part left on the old name is not deleted, it is invisible — the
    // schematic is simply not on the build any more and nothing says why.
    const p = await createProject('Crafting');
    await setProjectTags(p, ['SPD pad']);

    const block = await addWidget(p, 'image', 'SPD pad');
    const part = await createBuyItem('Piezo discs', { projectId: p, tag: 'SPD pad' });

    await renameProjectTag(p, 'SPD pad', 'Trigger pad');

    expect((await db.widgets.get(block))!.tag).toBe('Trigger pad');
    expect((await db.buyItems.get(part))!.tag).toBe('Trigger pad');
  });

  it('moves a block out to the era, and Dexie really deletes the tag', async () => {
    // update() with undefined REMOVES the property rather than ignoring it,
    // which is exactly what "belongs to the era, not a project in it" needs.
    const p = await createProject('Crafting');
    await setProjectTags(p, ['SPD pad']);
    const block = await addWidget(p, 'note', 'SPD pad');

    await setWidgetTag(block, undefined);

    expect((await db.widgets.get(block))!.tag).toBeUndefined();
    expect((await widgetsFor(p)).length).toBe(1);
  });

  it('carries a colour and a description through a rename', async () => {
    // Both are keyed by NAME, which is the one place that choice costs
    // anything. Miss either and renaming a project silently recolours it or
    // drops the line explaining what it was for.
    const p = await createProject('Bearfeet');
    await setProjectTags(p, ['Shoe last']);
    await setProjectTagColor(p, 'Shoe last', '#c765c7');
    await setProjectTagDescription(p, 'Shoe last', 'Carving a wooden last');

    await renameProjectTag(p, 'Shoe last', 'Left last');

    const era = (await db.projects.get(p))!;
    expect(era.tagColors?.['Left last']).toBe('#c765c7');
    expect(era.tagColors?.['Shoe last']).toBeUndefined();
    expect(era.tagDescriptions?.['Left last']).toBe('Carving a wooden last');
  });

  it('forgets a colour and description once the project is gone', async () => {
    const p = await createProject('Bearfeet');
    await setProjectTags(p, ['Shoe last']);
    await setProjectTagDescription(p, 'Shoe last', 'Carving a wooden last');

    await removeProjectTag(p, 'Shoe last');

    const era = (await db.projects.get(p))!;
    expect(era.tagDescriptions?.['Shoe last']).toBeUndefined();
    expect(era.tagColors?.['Shoe last']).toBeUndefined();
  });

  it('colours a project that predates colours by its position', async () => {
    // No migration ever ran over anyone's data, so this fallback is what makes
    // every project made before colours existed still look deliberate.
    expect(projectTagColor(['A', 'B'], undefined, 'B')).not.toBe(
      projectTagColor(['A', 'B'], undefined, 'A')
    );
    expect(projectTagColor(['A'], { A: '#123456' }, 'A')).toBe('#123456');
  });

  it('leaves a block behind when its project is removed, rather than deleting it', async () => {
    // Same contract as a note: removing a project unfiles what it held. The
    // photo is still there, and recreating the project brings it back.
    const p = await createProject('Crafting');
    await setProjectTags(p, ['SPD pad']);
    const block = await addWidget(p, 'image', 'SPD pad');

    await removeProjectTag(p, 'SPD pad');

    expect((await db.widgets.get(block))!.tag).toBe('SPD pad');
  });
});

describe('removing a section', () => {
  it('unfiles its to-dos and recordings without deleting them', async () => {
    const p = await createProject('Music');
    await setProjectTags(p, ['Remi']);
    const todo = await createTodo('bounce stems', { projectId: p });
    await updateTodo(todo, { tag: 'Remi' });

    await removeProjectTag(p, 'Remi');

    expect((await db.projects.get(p))!.tags).toEqual([]);
    const row = await db.todos.get(todo);
    expect(row!.tag).toBeUndefined();
    expect(row!.deletedAt).toBeUndefined();
  });

  it('does not overwrite the project note with the removed section note', async () => {
    const p = await createProject('Music');
    await setProjectTags(p, ['Remi']);
    await saveNote(p, 'the project note', undefined);
    await saveNote(p, 'the song lyrics', 'Remi');

    await removeProjectTag(p, 'Remi');

    // Kept against the old name rather than merged: recreate the section and
    // the lyrics come back, and nothing was silently clobbered.
    expect((await getNote(p))!.markdown).toBe('the project note');
    expect((await getNote(p, 'Remi'))!.markdown).toBe('the song lyrics');
  });
});

/**
 * Moving a whole project between eras.
 *
 * The same warning renaming carries: miss one of the five kinds and it is not
 * deleted, it is invisible, which is worse.
 */
describe('moving a project to another era', () => {
  beforeEach(reset);

  it('takes its to-dos, recordings, blocks, shopping and note with it', async () => {
    const music = await createProject('Music');
    const learning = await createProject('Learning');
    await setProjectTags(music, ['Mixing course']);

    const todo = await createTodo('Watch module 3', { projectId: music, tag: 'Mixing course' });
    await createBuyItem('Monitor stand', { projectId: music, tag: 'Mixing course' });
    await db.memos.add({
      id: 'm1', blob: new Blob(['x']), mime: 'audio/mp4', durationMs: 1,
      recordedAt: '2026-09-01T10:00:00.000Z', projectId: music, tag: 'Mixing course',
      createdAt: '2026-09-01T10:00:00.000Z', updatedAt: '2026-09-01T10:00:00.000Z'
    });
    await db.widgets.add({
      id: 'w1', projectId: music, tag: 'Mixing course', kind: 'note', size: 'small',
      order: 0, text: 'EQ cheatsheet',
      createdAt: '2026-09-01T10:00:00.000Z', updatedAt: '2026-09-01T10:00:00.000Z'
    });
    await saveNote(music, 'notes on compression', 'Mixing course');

    expect(await moveProjectTag(music, 'Mixing course', learning)).toBe('moved');

    expect((await db.projects.get(learning))!.tags).toContain('Mixing course');
    expect((await db.projects.get(music))!.tags).not.toContain('Mixing course');

    expect((await db.todos.get(todo))!.projectId).toBe(learning);
    expect((await db.memos.get('m1'))!.projectId).toBe(learning);
    expect((await db.widgets.get('w1'))!.projectId).toBe(learning);
    expect((await db.buyItems.toArray())[0]!.projectId).toBe(learning);
    expect((await getNote(learning, 'Mixing course'))!.markdown).toBe('notes on compression');
    // And nothing is left behind pointing at the era it came from.
    expect(await getNote(music, 'Mixing course')).toBeUndefined();
  });

  it('carries the colour, so a moved project does not change identity', async () => {
    const from = await createProject('Music');
    const to = await createProject('Weddings');
    await setProjectTags(from, ['Cover: Valerie']);
    await setProjectTagColor(from, 'Cover: Valerie', '#4f9de8');
    await setProjectTagDescription(from, 'Cover: Valerie', 'in G, capo 2');

    await moveProjectTag(from, 'Cover: Valerie', to);

    const dest = (await db.projects.get(to))!;
    expect(dest.tagColors?.['Cover: Valerie']).toBe('#4f9de8');
    expect(dest.tagDescriptions?.['Cover: Valerie']).toBe('in G, capo 2');
    // And the era it left forgets it, rather than keeping a colour for a name
    // it no longer has.
    expect((await db.projects.get(from))!.tagColors?.['Cover: Valerie']).toBeUndefined();
  });

  it('refuses when the destination already has that name, rather than merging', async () => {
    // Two projects called "Mixing" silently becoming one cannot be undone
    // without knowing which of the two each to-do came from.
    const from = await createProject('Music');
    const to = await createProject('Learning');
    await setProjectTags(from, ['Mixing']);
    await setProjectTags(to, ['Mixing']);

    expect(await moveProjectTag(from, 'Mixing', to)).toBe('name-taken');
    expect((await db.projects.get(from))!.tags).toContain('Mixing');
  });
});

describe('putting a project to sleep', () => {
  beforeEach(reset);

  it('is remembered by name, and wakes again', async () => {
    const era = await createProject('Songwriting');
    await setProjectTags(era, ['Bridge Kid', 'Valerie']);

    await setProjectTagSleeping(era, 'Valerie', true);
    expect((await db.projects.get(era))!.sleepingTags).toEqual(['Valerie']);

    await setProjectTagSleeping(era, 'Valerie', false);
    expect((await db.projects.get(era))!.sleepingTags).toEqual([]);
  });

  it('is forgotten when the project itself is gone', async () => {
    // Same rule as colours and descriptions: the map must not fill up with
    // names nothing points at any more.
    const era = await createProject('Songwriting');
    await setProjectTags(era, ['Valerie']);
    await setProjectTagSleeping(era, 'Valerie', true);

    await setProjectTags(era, []);
    expect((await db.projects.get(era))!.sleepingTags).toEqual([]);
  });
});

describe('a note that did not change', () => {
  /**
   * `updatedAt` decides which device wins a merge, so a write that changes no
   * text is not harmless — it is a counterfeit "newest". This is the store-level
   * half of the quick-notes fix; see CLAUDE.md.
   */
  it('is not restamped when the markdown is identical', async () => {
    const era = await createProject('Coding');
    await saveNote(era, 'the same words');

    // Pinned to an impossible date, not just read back. Comparing two live
    // stamps cannot tell "nothing was written" from "written inside the same
    // millisecond", so that version of this test passed against the very
    // mutation it was written to catch.
    const note = await getNote(era);
    await db.notes.update(note!.id, { updatedAt: '2020-01-01T00:00:00.000Z' });

    await saveNote(era, 'the same words');

    expect((await getNote(era))?.updatedAt).toBe('2020-01-01T00:00:00.000Z');
  });

  it('is still saved when the markdown really changed', async () => {
    const era = await createProject('Coding');
    await saveNote(era, 'first');

    // Two writes back to back share a millisecond on a fast runner, so the
    // stamp is pinned to something unmistakable rather than trusting the clock
    // to move. Exactly the tie readyFirst hit on CI, and this test shipped
    // with the same mistake in it.
    const note = await getNote(era);
    await db.notes.update(note!.id, { updatedAt: '2020-01-01T00:00:00.000Z' });

    await saveNote(era, 'second');

    const after = await getNote(era);
    expect(after?.markdown).toBe('second');
    expect(after?.updatedAt).not.toBe('2020-01-01T00:00:00.000Z');
  });
});
