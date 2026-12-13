/**
 * The complete data model (spec section 3).
 *
 * Two rules run through all of it:
 *  - Nothing is ever hard-deleted. `deletedAt` is a tombstone, so a delete on
 *    one device can propagate to another instead of the record silently
 *    reappearing on the next sync.
 *  - `updatedAt` is the sync tiebreaker. Every write must bump it.
 */
export interface Base {
  id: string;
  createdAt: string;
  updatedAt: string;
  deletedAt?: string;
}

/** Flat. One level. No workstreams, no sub-projects. (spec 3.1) */
export interface Project extends Base {
  name: string;
  color?: string;
  archived: boolean;
  /**
   * A colour per project inside this era, keyed by the project's name.
   *
   * Keyed by name rather than by an id because that is what `tags` already is,
   * and what every `tag` field on a to-do, note, memo, block and buy item
   * already points at. Introducing ids here would mean migrating five tables to
   * fix a problem nobody has; renameProjectTag carries the colour across
   * instead, which is the only place a name-key actually costs anything.
   *
   * Assigned automatically when a project is created, so making one is still
   * one tap and one field, and changeable afterwards.
   */
  tagColors?: Record<string, string>;
  /**
   * A line of description per project inside this era, keyed by name like
   * tagColors. Optional everywhere — a project is still one tap and one field,
   * and this is the sentence you write when the name alone will not remind you
   * in three weeks what it was for.
   */
  tagDescriptions?: Record<string, string>;
  /**
   * The order this era's projects draw their sections in, keyed by project
   * name like `tagColors`. Absent means the default order; see sections.ts,
   * including why a saved order is a preference rather than a whitelist.
   */
  tagSections?: Record<string, string[]>;
  /** Cover photo, as a hard-resized data URL. See images.ts for the cap.
   *  Recognising a logo or a photo of the actual campervan is faster than
   *  reading a word, which is the whole point of the picture grid. */
  image?: string;
  /**
   * Named sections within the project — Creating / Mixing / Mastering for
   * Music, one per song or side-project for Coding.
   *
   * This is NOT a second level of hierarchy, and the difference matters. Tags
   * are a filter over one flat list, so the project still has exactly three
   * tabs and nothing is ever more than two taps deep. The old system's fatal
   * move was making each of these a page you had to navigate into; here the
   * whole set is visible as a row of chips and switching is one tap with no
   * navigation at all.
   *
   * Ordered, because the order is the user's, and stored on the project rather
   * than derived from the to-dos so a section can exist before it has anything
   * in it and does not vanish when it is emptied.
   */
  tags?: string[];
  /**
   * Projects inside this era that have been put to sleep, by name.
   *
   * Not deleted and not finished — set aside. Twenty songs you mean to finish
   * one day will drown the three you are actually working on, and the answer
   * cannot be to throw seventeen of them away. A sleeping project keeps
   * everything it has and is one tap from waking.
   *
   * Keyed by name like tagColors and tagDescriptions, for the same reason: that
   * is what every `tag` field already points at.
   */
  sleepingTags?: string[];
  /**
   * Projects inside this era that are FINISHED, and when — name → ISO time.
   *
   * Asked for with a real one: *"I just finished building a closet in our
   * bedroom that was a big project. I would be satisfied if I could check that
   * whole project off as completed or achieved."* A to-do could be ticked and a
   * project could only be put to sleep, which says "not now" about something
   * that is DONE. Finishing is the project-sized tick.
   *
   * Never hidden, by the hard rule on completed work: a finished project leaves
   * the list of ones in progress and joins a visible "Finished" list on its era,
   * keeps everything it holds, opens as before, and is one tap from being
   * unfinished. It counts as a win. Keyed by name like its siblings, and the
   * time is the value because "finished in September" is half the point.
   */
  finishedTags?: Record<string, string>;
}

/**
 * No priority field, by design. `energy` and `date` carry the load.
 * `date` is ONLY for real obligations — an undated todo waits patiently
 * forever and is never "overdue".
 */
export type Energy = 'quick' | 'moderate' | 'focus';

export interface Todo extends Base {
  title: string;
  notes?: string;
  /** The web page it came from — clipped by the extension or a Shortcut
   *  (clip.ts). Shown as "Open link" in the row's editor. */
  url?: string;
  projectId?: string;
  /** One of the parent project's `tags`. One at a time, deliberately: a to-do
   *  that is in three sections at once is how a filter row stops being a
   *  glance and becomes a query builder. Nothing requires it. */
  tag?: string;
  /**
   * How much of your head it takes. NOT how long it takes — those are two
   * different things and were conflated here for months. Sanding a board for
   * two hours is a quick win that eats an afternoon; a decision you have been
   * avoiding is twenty minutes of hard thinking. One is filtered by how your
   * head is, the other by how much clock you have.
   */
  energy?: Energy;
  /** How long it takes, in the same buckets Free Time asks about. */
  takes?: TimeBucket;
  /**
   * The to-do this one has to wait for. "Sow the grass" comes AFTER "clean up
   * the garden", because the second is not possible until the first is done.
   *
   * ONE predecessor, never a list. The same argument as one tag per to-do: a
   * chain is a line you can read down, while several predecessors is a graph,
   * and a graph needs a diagram to understand. If a job really waits on two
   * things, chain them — the resulting order is the same one you wanted.
   *
   * This is NOT a sub-task and NOT a level of hierarchy. It is a sideways link
   * between two to-dos in the same list; the two levels are still era and
   * project, and adding a third is the thing the depth rule forbids.
   *
   * A dangling one — the to-do it names was deleted — must never block. See
   * order.ts: a link into nothing is treated as no link at all, because a job
   * frozen forever by an invisible reference is unfixable from the screen.
   */
  after?: string;
  date?: string; // YYYY-MM-DD
  /**
   * A DEADLINE: the day it has to be done before. The car's inspection is the
   * case it was built for — *"if I don't go there before a certain date I'll
   * get a fine."*
   *
   * NOT the same thing as `date`, and the two can both be set. `date` is a day
   * YOU chose to do it on and may move as often as you like; `by` is a fact
   * about the world that nobody in this app gets to move. So a to-do can be
   * planned for Thursday and needed before the 15th, and changing the plan
   * leaves the deadline where it was.
   *
   * **It still never becomes an overdue state.** A deadline inside
   * `BY_WINDOW` days — or already past — brings the to-do onto Today under
   * "Coming up" and offers it to Free Time's obligation slot, and that is the
   * whole of what it does. The row reads "Before Fri 15 Nov" on the fifth of
   * the month and on the twentieth: same words, no colour, no count of days
   * late, no escalation. The day passing changes nothing the app does, because
   * the app is not the one handing out the fine.
   *
   * Never with `repeatDays`: a chore that comes round every Thursday has no
   * one day to be done before. `setTodoRepeat` clears it.
   */
  by?: string; // YYYY-MM-DD
  /**
   * A photo of the thing, resized hard (THUMB_EDGE) — the screenshot of the
   * error you are going to fix, the wall you are going to drill.
   *
   * Same shape and same cap as `BuyItem.image`, on purpose: one editor control
   * serves both, so they cannot end up offering different things in different
   * places. The cap is the load-bearing part — a to-do row rides inside
   * todos.json on every sync, and that file is re-uploaded whole whenever any
   * to-do changes. If these ever grow into hundreds, the fix is to move photos
   * into a file of their own rather than to raise the cap.
   */
  image?: string;
  /**
   * RETIRED. Marked a to-do as a shopping trip that opened its project's To
   * buy list — replaced a day later by the one shopping list in Brain → Buy
   * (see shoppingList.ts), because it took three concepts to make a list.
   * Kept only so records that carry it still type-check; nothing reads it.
   */
  shopping?: boolean;
  /**
   * Your own place for it in a list, set by dragging (rank.ts). Lower is higher
   * up; unset sorts by when it was written, newest first. One order per item,
   * shared by every screen that lists it, so a filtered list agrees with the
   * full one.
   */
  rank?: number;
  completedAt?: string;
  /**
   * The weekdays it comes round on (0 = Sunday), for something that repeats:
   * the bins go out every Thursday.
   *
   * **A RECURRING TO-DO IS NEVER "OVERDUE", and the model is what guarantees
   * it.** It holds no date; it appears on Today when the weekday matches and
   * is simply absent otherwise, and being done is recorded per day in
   * `TodoLog` rather than in `completedAt`. So a missed Thursday leaves
   * nothing behind to accumulate — which the obvious alternative (generating a
   * dated to-do per week) would not: Free Time's obligation slot takes dated
   * to-dos oldest first, so one missed bin day would have become the first
   * thing it offered, forever.
   *
   * Mutually exclusive with `date`: a thing that happens every Thursday is not
   * also promised for the 14th.
   */
  repeatDays?: number[];
}

/**
 * A thought with no action attached. Promoting keeps a backlink. (spec 3.3)
 *
 * Ideas absorbed two things that used to have their own tabs, because both
 * turned out to be the same shape:
 *
 *  - THE INBOX. Anything typed or spoken into the capture box lands here with
 *    no group. An unfiled capture IS a thought you have not decided about yet,
 *    which is the definition of an idea, and keeping them apart meant sorting
 *    had two buttons where one would do.
 *  - LISTS. "Read Sapiens" is a want, not a task — the reason the spec kept
 *    lists away from to-dos — but it is a thought with no action attached, so
 *    Ideas was already the right home. `group` is the old list's name.
 */
export interface Idea extends Base {
  text: string;
  /** The web page it came from — clipped by the extension or a Shortcut
   *  (clip.ts). Shown as "Open link" in the row's editor. */
  url?: string;
  /** The era it belongs to, if any. */
  projectId?: string;
  /**
   * The project inside that era, as `Todo.tag`. An idea is not a to-do — "an
   * ear-training game" may need thinking about for months, or turn out not to
   * be a good idea at all — but it belongs to a project in exactly the same
   * way, so it uses exactly the same address. Carried by rename, move and
   * remove like every other kind a project holds.
   */
  tag?: string;
  promotedToTodoId?: string;
  /**
   * When this idea became a project of its own. The idea is filed INTO that
   * project at the same moment, so the thought that started it stays attached
   * to it — and since the address is the project's tag, a later rename carries
   * it, where a stored project name would silently go stale.
   */
  becameProjectAt?: string;
  /** A named collection — Books, Albums, Lyrics. Undefined means unfiled. */
  group?: string;
  /**
   * Finished with. Books get read, albums get listened to; a want can be
   * completed without ever having been a task. Counts as a win (spec 6), which
   * is what the old ListItem 'done' state did.
   */
  doneAt?: string;
  /**
   * Your own place for it in a list, set by dragging (rank.ts). Lower is higher
   * up; unset sorts by when it was written, newest first. One order per item,
   * shared by every screen that lists it, so a filtered list agrees with the
   * full one.
   */
  rank?: number;
}

export interface BuyItem extends Base {
  name: string;
  /** The project inside the era, exactly as Todo.tag. */
  tag?: string;
  url?: string;
  /**
   * How many. Undefined means one — a quantity nobody set should not read as
   * "1 ×" on every row of a list where most things are singular.
   */
  qty?: number;
  /**
   * Price of ONE of them, in cents. The line total is qty × this, and the
   * list's total is the sum of those; storing the line total instead would make
   * changing the quantity silently wrong.
   */
  priceCents?: number;
  /**
   * What it looks like, resized hard (THUMB_EDGE). For the bracket you found
   * once and would not recognise again from its part number.
   */
  image?: string;
  currency?: string;
  projectId?: string;
  purchasedAt?: string;
  /**
   * ON THE SHOPPING LIST. The field name is older than the meaning, and
   * stayed because it is schema (like `projectId` meaning the era): it began
   * as a "needed soon" star, and "needed soon" and "on the next shopping
   * list" turned out to be the same thing said twice, so they became one.
   * A bought item keeps the flag and simply stops showing on the list.
   *
   * Deliberately a flag and not a priority. The spec bans priority fields
   * because a scale is a second axis you have to maintain and feel bad about,
   * and it always rots. A star cannot become a ranking exercise: it is on or
   * off, it sorts to the top, and forgetting to set it costs nothing.
   */
  needed?: boolean;
  /**
   * Your own place for it in a list, set by dragging (rank.ts). Lower is higher
   * up; unset sorts by when it was written, newest first. One order per item,
   * shared by every screen that lists it, so a filtered list agrees with the
   * full one.
   */
  rank?: number;
}

export interface List extends Base {
  name: string;
  icon?: string;
}

/**
 * Structurally separate from Todo and never shown on Today. A book you want to
 * read is a want, not a task — surfacing it as a task turns it into a debt.
 */
/** @deprecated Lists folded into Ideas; kept so old rows can be migrated. */
export type ListItemState = 'want' | 'doing' | 'done';

export interface ListItem extends Base {
  listId: string;
  text: string;
  url?: string;
  state: ListItemState;
}

/**
 * Three states, never inferred. Moving a habit to dormant is always an explicit
 * user choice — the app does not decide you've abandoned something.
 */
export type HabitState = 'active' | 'dormant' | 'retired';

export interface Habit extends Base {
  name: string;
  state: HabitState;
  stateChangedAt: string;
  /**
   * Where it sits in the row on Today, set by dragging it there. Unset sorts
   * after every ordered habit, oldest first, so a new habit joins at the end.
   * A position you chose, never a rank — nothing reads anything into it.
   */
  order?: number;
  /**
   * Its own colour, from the project palette. Handed out at creation so a new
   * habit is still one field; a habit from before colours gets one derived
   * from its id (`habitColor`), so every device agrees without a migration.
   */
  color?: string;
  /**
   * How often it is meant to come round, when that is not "most days": 3 for
   * "three times a week, no particular days". Unset is the original habit —
   * something you look at every day — and stays the default.
   *
   * THIS IS A RHYTHM THAT CAN BE SATISFIED, NEVER A TARGET THAT CAN BE MISSED,
   * and habits.ts holds the rules that keep it that way. Nothing counts what
   * is left, nothing reports a week that came up short, and the number is only
   * ever one the user typed — the app never infers one.
   */
  timesPerWeek?: number;
}

/** Append-only. Survives every state change, forever. */
export interface HabitLog extends Base {
  habitId: string;
  date: string; // YYYY-MM-DD
}

/**
 * One entry per explicit state change, so the detail view can show a real cycle
 * history rather than just the current state.
 *
 * `Habit.stateChangedAt` only records when the CURRENT cycle began, which is
 * enough to say "dormant since March" but not "this is the fourth time you have
 * come back to it" — and that second framing is the entire point of showing
 * cycles instead of streaks. Only the app's own state changes are recorded;
 * nothing is ever inferred from a gap in logging (spec 3.6).
 */
export interface HabitStateChange extends Base {
  habitId: string;
  state: HabitState;
  at: string; // ISO
}

/**
 * The unlock mechanic (spec 5.3) lives here. `slots.length` may never exceed
 * `unlockedCount`, which starts at 3 and only ever grows one at a time, after
 * the day has already been marked closed.
 */
export interface Day extends Base {
  date: string; // YYYY-MM-DD
  slots: string[];
  unlockedCount: number;
  closedAt?: string;
  /**
   * The order of this date's DAY LIST — to-dos dated this day that are not in
   * `slots` — as dragged on Today. Kept on the day rather than on each to-do
   * because it is a fact about that day's plan, and a to-do moved to another
   * day should not carry a position with it. Ids not in here sort after, oldest
   * first; ids in here that are no longer dated this day are simply ignored.
   */
  listOrder?: string[];
  /** The shopping list is planned for this day. At most one upcoming day
   *  carries it; see shoppingList.ts. */
  shopping?: boolean;
}

/**
 * Anything typed into the capture box before it's been sorted. Living in the
 * inbox is a valid resting state, not a backlog to clear.
 */
export interface Capture extends Base {
  text: string;
  sortedAt?: string;
}

/**
 * Project notes are plain markdown, one per project, and sync to Drive as real
 * .md files. Kept as a row here only so it works offline; the Drive copy is the
 * readable artifact. If this app is abandoned, the notes are not trapped in it.
 */
export interface Note extends Base {
  projectId: string;
  markdown: string;
  /** Which section of the project this belongs to — in practice, which song.
   *  Undefined is the project's own note, the one that predates sections. */
  tag?: string;
}

/**
 * A quick note: the measurement you just took, a number to remember.
 *
 * Asked for as *"like opening Notes on my iPhone — if I have to write down
 * something super quickly, like I just took a measurement"*. Deliberately NOT
 * an idea (a measurement is not a thought to develop) and NOT a project note
 * (there is no project yet, and choosing one is the delay being avoided). It
 * belongs nowhere, and that is its whole point. Plain text, first line as its
 * title, the way Notes does it.
 */
export interface QuickNote extends Base {
  text: string;
  /**
   * A name for the note, in a field of its own above the writing box.
   *
   * Asked for with the alternative ruled out in the same breath: *"not like on
   * the notes app where the first thing you type is kind of like a title. I
   * want a separate field."* That distinction is the whole design — the first
   * line of a quick note is usually the measurement, and promoting it to a
   * title would both name the note wrongly and make the first thing you type
   * mean something you did not intend.
   *
   * Optional, and stays optional: a quick note is for the thing you need
   * written down before you forget it, so naming one must never be in the way
   * of writing it. A note with no title falls back to its first line, which is
   * what every note did before this existed.
   */
  title?: string;
  /**
   * When this note was pinned to the top of the list, if it is.
   *
   * A timestamp rather than a flag, like `doneAt` and `becameProjectAt`: it
   * records WHEN, which is free to keep and occasionally worth knowing, and
   * "is it pinned" is `!!pinnedAt` either way.
   *
   * It is an order, not a state about the note — nothing anywhere else reads
   * it, nothing counts pinned notes, and a note that stays pinned for a year
   * is never mentioned. The list is sorted by most recently touched, which is
   * right until one note is the one you keep coming back to.
   */
  pinnedAt?: string;
  /**
   * One photo, as a resized data URL — *"maybe a way to add media to a note?
   * Like a photo"*.
   *
   * A FIELD, not something embedded in the text, and that is the whole shape
   * of it. The text is plain Markdown that round-trips through a
   * contenteditable (richText.ts), and the rule there is absolute: opening a
   * note must never change it. A data URL living inside the prose would be
   * tens of thousands of characters for the editor to carry in and write back
   * untouched, and the first time it did not survive that trip the photo would
   * be gone along with whatever line it sat on. As a field it cannot be
   * touched by the editor at all.
   *
   * Capped at THUMB_EDGE like a to-do's and a buy item's, and **the cap is the
   * load-bearing part**: these ride inside `quick-notes.json`, which the
   * generic sync re-uploads WHOLE whenever any note changes, so a phone photo
   * left at full size would put megabytes on the wire every time a
   * measurement is typed. If these ever grow into the hundreds the fix is to
   * move photos into a file of their own, NOT to raise the cap.
   *
   * ONE, not several, matching `Todo.image` and `BuyItem.image`. An array is a
   * different shape — a gallery to lay out, a thumb that has to choose which
   * one to show, and a file that grows without a ceiling.
   */
  image?: string;
}

/**
 * A recording waiting to be transcribed (spec 7.2).
 *
 * Queued whenever the app is offline or Gemini fails. The spec is emphatic
 * about this: losing a brain-dump because there was no signal is the worst
 * possible failure for this app, so the bytes are written to IndexedDB before
 * anything is attempted over the network.
 */
export interface QueuedAudio extends Base {
  /** 16 kHz mono WAV, ready to send. Stored as a Blob — IndexedDB takes them
   *  natively, so there is no base64 inflation sitting on disk. */
  blob: Blob;
  durationMs: number;
  attempts: number;
  lastError?: string;
  processedAt?: string;
}

/**
 * A kept audio recording (a song idea, a riff, a melody hummed at a bus stop).
 *
 * Structurally separate from QueuedAudio, and the difference is the point:
 * QueuedAudio is a brain-dump on its way to becoming to-dos, and its bytes are
 * thrown away once it has been transcribed. A Memo IS the artifact. Nothing
 * consumes it, nothing converts it, and it is never deleted for being old.
 *
 * WHY THE METADATA. The voice-memo app this replaces records perfectly well
 * and then loses the recording, because an untitled file among two hundred
 * untitled files is not findable. Time, date and place are captured
 * automatically precisely so that nothing has to be typed at the moment of
 * recording — you can name it later, or never, and still find it by "August,
 * somewhere near Marseille".
 */
export interface Memo extends Base {
  /**
   * As the browser recorded it — opus in webm on Chrome and Android, aac in
   * mp4 on Safari. Deliberately NOT re-encoded the way Gemini audio is: this
   * is the master, and every re-encode is a generation of quality gone.
   *
   * Optional only because deleting a memo clears the bytes while keeping the
   * row. A tombstone has to survive to propagate, but keeping tens of
   * megabytes of audio the user explicitly deleted would be a strange reading
   * of "nothing is ever hard-deleted".
   */
  blob?: Blob;
  mime: string;
  durationMs: number;
  /** Local ISO time. The single most useful thing about a recording. */
  recordedAt: string;
  /** Optional, always. An untitled memo is findable by when and where. */
  title?: string;
  projectId?: string;
  /** A section of that project — in practice, which song it belongs to. */
  tag?: string;

  /**
   * Where it was recorded, if the device offered it in time. Never waited for:
   * the permission sheet can sit there for ten seconds and the recording has
   * to start immediately, so location is attached if it arrives and silently
   * skipped if it does not.
   */
  lat?: number;
  lng?: number;
  /** Human-readable, filled in later when there is a connection. */
  place?: string;

  /**
   * The audio's own file in Drive.
   *
   * The bytes never go into memos.json — an hour of recordings would make the
   * metadata file bigger than the entire rest of the database, and base64 adds
   * a third on top. They are uploaded as real audio files instead, so they can
   * be played and shared straight from Drive by someone who has never heard of
   * this app. Present on a memo means "the audio exists in Drive"; combined
   * with a missing `blob` it means "not on this device yet", which is a
   * different thing from gone.
   */
  driveFileId?: string;
  /**
   * What that file is currently CALLED in Drive.
   *
   * Remembered so a rename can be spotted without fetching every file's
   * metadata on every sync: the desired name is computed from the era, the
   * project, the date and the title, and if it differs from this one the file
   * is renamed and this is updated. Absent on memos uploaded before names
   * carried the era, which simply get renamed on the next sync.
   */
  driveName?: string;
}

/**
 * A block on a project page.
 *
 * These sit ABOVE the project's three tabs rather than becoming a fourth one.
 * The spec says a project has exactly three tabs and means it — depth is what
 * killed the last system — so the widgets are a header you arrange, and Notes /
 * To-dos / Buy stay exactly as they were.
 *
 * Deliberately absent from the kinds below: anything that renders as progress.
 * No percentage, no bar, no target. `counts` shows two plain numbers and
 * `activity` is a heatmap of what happened, neither measured against a goal.
 */
export type WidgetKind =
  | 'countdown' | 'note' | 'activity' | 'counts' | 'links' | 'image' | 'memos';

export interface WidgetLink {
  label: string;
  url: string;
}

export interface Widget extends Base {
  projectId: string;
  /**
   * The project inside the era this block belongs to (Project.tags).
   *
   * Without it a schematic photographed for one build sat on the era itself,
   * alongside every other project's blocks, which is not where it was put. Same
   * field and same meaning as Todo.tag and Note.tag; undefined means the block
   * belongs to the era as a whole rather than to any one project in it.
   */
  tag?: string;
  kind: WidgetKind;
  /** Shown as the block's small caps header. Optional. */
  title?: string;
  size: 'small' | 'wide';
  order: number;

  /** countdown */
  date?: string; // YYYY-MM-DD
  /** note — plain text pinned to the top of the project */
  text?: string;
  /** links */
  links?: WidgetLink[];
  /** image — a resized data URL. See widgets.ts for why it is capped. */
  image?: string;
}

/** Quiet insurance for the rare sync overwrite (spec 8.3). Surfaced in Settings. */
export interface ConflictLog extends Base {
  table: string;
  recordId: string;
  overwrittenJson: string;
}

/** Single-row app config. Secrets stay in IndexedDB, never in the repo. */
export interface Settings {
  id: 'settings';
  geminiApiKey?: string;

  /**
   * Google gives a browser app a 1-hour access token and no refresh token —
   * the spec's original plan (PKCE, public client, store a refresh token) is
   * not something Google supports for a static site. So this is short-lived by
   * nature and is renewed by a full-page redirect; see google/auth.ts.
   */
  googleAccessToken?: string;
  googleTokenExpiresAt?: string;
  googleGrantedScopes?: string;
  /** Has the user ever completed consent? Gates silent renewal attempts. */
  googleConnected?: boolean;
  /** Backoff marker so a failing silent renewal can't loop. */
  lastSilentAuthAt?: string;
  /** Google's own error code from the last failed sign-in, shown in Settings.
   *  Worth surfacing verbatim: the useful ones are self-explanatory
   *  (redirect_uri_mismatch, access_denied) and guessing at them wastes time. */
  lastAuthError?: string;
  /**
   * Why Google refused the last SILENT renewal — login_required,
   * interaction_required, consent_required. Kept because "it would not renew
   * quietly" is three different problems with three different answers, and
   * without the word Google used they are indistinguishable from the outside.
   */
  lastSilentError?: string;
  /**
   * When that refusal happened — and BOTH SURVIVE A SUCCESSFUL RECONNECT.
   *
   * They used to be cleared the moment a sign-in worked, which meant the
   * evidence was destroyed by the very action taken to fix the problem: the
   * only way to read the reason was to notice the notice, resist tapping it,
   * and go to Settings first. Diagnosing a failure that happens overnight
   * cannot depend on catching it in the act.
   */
  lastSilentErrorAt?: string;
  /** Whether that attempt named the account (`login_hint`). A refusal means
   *  different things with and without it. */
  lastSilentHinted?: boolean;
  /**
   * The signed-in account's email address, read from Drive's own `about`.
   *
   * Diagnostic, and device-local like the rest of Settings. It exists to make
   * ONE failure visible: FreeTime signed in as one Google account while the
   * browser's live session belongs to another, which no hint can fix and
   * nothing else on screen would reveal.
   */
  googleAccountEmail?: string;
  /**
   * What language dictation listens for (BCP-47), or empty to follow the
   * device. A Dutch phone asked to hear English produces confident nonsense,
   * and nothing on screen would say why — so this exists, and it is two taps.
   */
  dictationLang?: string;
  /**
   * Which Google account this device is signed in as (the `sub` identifier).
   *
   * Sent as `login_hint` on a SILENT renewal only. With prompt=none and no
   * hint, a browser holding more than one Google account cannot be renewed at
   * all — Google needs the account chooser and answers `interaction_required`,
   * which is exactly what a laptop reported. Device-local like everything else
   * in Settings, and correctly so: which account a browser is signed in as is
   * a fact about that browser.
   */
  googleAccountId?: string;

  /** Drive ids, remembered to save a lookup. Rediscoverable if lost. */
  driveFolderId?: string;
  driveNotesFolderId?: string;
  driveFileIds?: Record<string, string>;
  /**
   * Per Drive file: the `modifiedTime` it had, and the fingerprint our own
   * table had, at the end of a sync that left the two IDENTICAL. That is the
   * only claim it makes, and it is what lets the next sync skip a file whose
   * both sides still match — see `fingerprint` in sync.ts.
   *
   * Safe to lose: an absent entry means "check properly", which is exactly
   * what every sync did before this existed.
   */
  driveSeen?: Record<string, { modifiedTime: string; fingerprint: string }>;

  lastSyncAt?: string;
  lastMonthlySummaryShown?: string; // YYYY-MM
  /** The Monday (YYYY-MM-DD) of the week the weekly look-back was last shown in. */
  lastWeeklySummaryShown?: string;
  /** questionId -> ISO timestamp last shown, so nothing repeats within 7 days. */
  questionHistory?: Record<string, string>;
  updatedAt: string;
}

// -------------------------------------------------- the Free Time flow (5)

/** Always asked, though the wording varies. */
export type TimeBucket = '20min' | '1-2h' | 'half day' | 'all day';

/**
 * One day a recurring to-do was done. Append-only, exactly like a habit's log,
 * and for the same reason: a to-do that comes round every Thursday cannot
 * record "done" in a single `completedAt` — there is one row and many
 * Thursdays.
 */
export interface TodoLog extends Base {
  todoId: string;
  date: string; // YYYY-MM-DD
}
export type BrainState = 'fried' | 'normal' | 'sharp';

/**
 * What the flow learned. `projectPullId` comes from the "what do you secretly
 * wish you were working on" question and drives the pull slot; undefined means
 * they skipped it or said nothing in particular.
 */
export interface FreeTimeAnswers {
  time: TimeBucket;
  brain: BrainState;
  projectPullId?: string;
}

export type SlotKind = 'pull' | 'neglected' | 'obligation';

export interface PlannedSlot {
  kind: SlotKind;
  todo: Todo;
  /** One line, shown under the title. Deterministic — no model involved. */
  reason: string;
}
