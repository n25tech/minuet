/*
 * Notes-and-calendar linking logic with no DOM, shared by the browser and the server (the build
 * copies this file and calendar-core.js into functions/api/_lib/core.js): the default Pomodoro
 * notes, linking real calendar events/tasks to notes or checklist items, bidirectional completion
 * sync, migrating legacy note-stored calendar fields, and applying suggested/committed rules.
 *
 * A calendar event or task links back to a note or checklist item via:
 *   link: { noteId: string, itemId?: string }
 */

/*
 * The Pomodoro page's to-do list and distraction diary are two default notes, labelled
 * "pomodoro". They have fixed ids so every device (and the server) agrees on which notes
 * they are, and they can be edited like any other note but not deleted.
 */
const POMODORO_LABEL = "pomodoro";
const TODO_NOTE_ID = "pomodoro-todo";
const DIARY_NOTE_ID = "pomodoro-diary";
const isDefaultNote = note => note.id === TODO_NOTE_ID || note.id === DIARY_NOTE_ID;

function newDefaultNote(id) {
	const note = { id, title: "", text: "", items: [], color: "default", labels: [POMODORO_LABEL], pinned: false, createdAt: Date.now() };
	return id === TODO_NOTE_ID ? { ...note, type: "list", title: "To-do list" } : { ...note, type: "text", title: "Distraction diary" };
}

/*
 * Any other note labelled "pomodoro" can be used on the Pomodoro page too: checklists in the to-do panel
 * and plain notes in the diary panel. pomodoroNotes(notes, "list" | "text") lists the ones of a kind, the
 * default note first (even if its label was removed), then the rest by name.
 */
const hasPomodoroLabel = note => (note.labels || []).some(label => String(label).trim().toLowerCase() === POMODORO_LABEL);

function pomodoroNotes(notes, type) {
	const defaultId = type === "list" ? TODO_NOTE_ID : DIARY_NOTE_ID;
	const others = notes.filter(note => !isDefaultNote(note) && !note.archived && hasPomodoroLabel(note) && (note.type === "list") === (type === "list"))
		.sort((a, b) => noteHeading(a).localeCompare(noteHeading(b)));
	return [notes.find(note => note.id === defaultId) || newDefaultNote(defaultId), ...others];
}

/* To-do items as they were stored before the to-do list became a note ({ text, complete, ... }), as checklist entries. */
function legacyTodoItems(list, newId) {
	return (Array.isArray(list) ? list : []).filter(item => item && typeof item.text === "string").map(item => ({
		id: String(item.id || newId()),
		text: item.text,
		done: !!item.complete,
		...(item.due ? { due: item.due } : {}),
		...(item.calendar ? { calendar: true } : {}),
	}));
}

// Everything that puts a note or an entry on the calendar.
const TASK_FIELDS = ["calendar", "due", "repeat", "status", "exdates", "moves"];

const composeDue = (date, time) => date ? (time ? `${date}T${time}` : date) : "";

function clearTask(source) {
	for (const field of TASK_FIELDS) delete source[field];
}

function setRepeat(source, freq) {
	if (freq) source.repeat = { freq, until: null };
	else delete source.repeat;
	// Skipped and moved occurrences belonged to the old pattern.
	delete source.exdates;
	delete source.moves;
}

function setStatus(source, status) {
	if (status === "committed") source.status = "committed";
	else delete source.status;
}

/* What a note is called where there is only room for one line (calendar entries). */
function noteHeading(note) {
	return note.title || (note.text || "").trim().split("\n")[0] || ((note.items || [])[0] || {}).text || "(Untitled note)";
}

const NOTE_PRIORITIES = ["", "low", "medium", "high"];
const PRIORITY_RANK = { high: 3, medium: 2, low: 1, "": 0 };
const LABEL_COLOR_PALETTE = ["blue", "green", "purple", "orange", "teal", "yellow", "red"];

function normalizePriority(value) {
	return value === "high" || value === "medium" || value === "low" ? value : "";
}

function priorityRank(note) {
	return PRIORITY_RANK[normalizePriority(note && note.priority)] || 0;
}

/*
 * Assign each label a colour from Minuet's soft note palette. "pomodoro" always gets green (to match
 * the Pomodoro page); every other label hashes to a starting slot and probes for an unused colour so
 * up to 7 labels never collide. Returns Map(lowercase label -> colour name).
 */
function labelColorMap(notes) {
	const names = new Set();
	for (const note of notes || []) {
		for (const raw of note.labels || []) {
			const key = String(raw).trim().toLowerCase();
			if (key) names.add(key);
		}
	}
	const colors = new Map();
	const used = new Set();
	if (names.has(POMODORO_LABEL)) {
		colors.set(POMODORO_LABEL, "green");
		used.add("green");
		names.delete(POMODORO_LABEL);
	}
	const hash = text => {
		let h = 2166136261;
		for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
		return h >>> 0;
	};
	for (const key of [...names].sort()) {
		const start = hash(key) % LABEL_COLOR_PALETTE.length;
		let chosen = LABEL_COLOR_PALETTE[start];
		if (used.size < LABEL_COLOR_PALETTE.length) {
			for (let step = 0; step < LABEL_COLOR_PALETTE.length; step++) {
				const candidate = LABEL_COLOR_PALETTE[(start + step) % LABEL_COLOR_PALETTE.length];
				if (!used.has(candidate)) {
					chosen = candidate;
					break;
				}
			}
		}
		colors.set(key, chosen);
		used.add(chosen);
	}
	return colors;
}

/* Effective card tint for a note: an explicit colour wins; otherwise inherit the first label's colour. */
function effectiveNoteColor(note, colors) {
	if (note && note.color && note.color !== "default") return note.color;
	const first = note && Array.isArray(note.labels) && note.labels[0];
	if (first && colors) {
		const mapped = colors.get(String(first).trim().toLowerCase());
		if (mapped) return mapped;
	}
	return "default";
}

const NOTE_TO_EVENT_COLORS = { red: "red", orange: "orange", yellow: "orange", green: "green", teal: "teal", blue: "blue", purple: "purple" };

/* Map a note's effective colour to a calendar event colour, or null if default/unmapped. */
function noteColorToEventColor(noteColor) {
	return NOTE_TO_EVENT_COLORS[noteColor] || null;
}

/* Validated link from a calendar event/task to a note or checklist item: { noteId, itemId? } or null. */
function calendarLinkOf(event) {
	const link = event && event.link;
	if (!link || typeof link !== "object" || typeof link.noteId !== "string" || !link.noteId) return null;
	return typeof link.itemId === "string" && link.itemId
		? { noteId: link.noteId, itemId: link.itemId }
		: { noteId: link.noteId };
}

/* Calendar events/tasks linked to a whole note (itemId = null) or to a specific checklist entry. */
function linkedEventsFor(events, noteId, itemId = null) {
	if (!noteId || !Array.isArray(events)) return [];
	return events.filter(event => {
		const link = calendarLinkOf(event);
		if (!link || link.noteId !== noteId) return false;
		return itemId ? link.itemId === itemId : !link.itemId;
	});
}

/* Every calendar event/task linked to a note (whole note or any of its checklist items). */
function allLinkedEventsForNote(events, noteId) {
	if (!noteId || !Array.isArray(events)) return [];
	return events.filter(event => {
		const link = calendarLinkOf(event);
		return !!link && link.noteId === noteId;
	});
}

/* Build a real calendar task from a { due, repeat?, status?, exdates?, moves? } source and a note/item link. */
function linkedTaskFromDue(id, source, { title, link, priority = "", done = false, color = "green" }) {
	if (!source || typeof source.due !== "string") return null;
	const timed = source.due.includes("T");
	const start = parseLocal(source.due);
	if (Number.isNaN(start.getTime())) return null;
	const freq = source.repeat && REPEAT_FREQS.includes(source.repeat.freq) ? source.repeat.freq : null;
	const repeat = freq ? { freq, until: source.repeat.until || null } : null;
	const prio = normalizePriority(priority);
	const task = {
		id,
		type: "task",
		title: (title || "").trim() || "(Untitled)",
		description: "",
		color: color || "green",
		...(prio ? { priority: prio } : {}),
		allDay: !timed,
		start: source.due,
		end: timed ? toLocalISO(new Date(start.getTime() + 30 * 60 * 1000)) : source.due,
		status: source.status === "committed" ? "committed" : "suggested",
		repeat,
		exdates: Array.isArray(source.exdates) ? [...source.exdates] : [],
		...(source.moves && Object.keys(source.moves).length ? { moves: { ...source.moves } } : {}),
		...(repeat ? { completed: [] } : { done: !!done }),
		link,
	};
	return task;
}

/*
 * Migrate legacy note-stored calendar fields (calendar: true, due, repeat, status, exdates, moves)
 * into real calendar tasks with `link: { noteId, itemId? }` and strip those legacy fields from notes.
 * Deterministic ids ("note:<id>", "item:<noteId>:<itemId>") keep offline multi-device migrations idempotent.
 */
function migrateLegacyNoteTasks(events, notes) {
	const hasLegacy = (notes || []).some(note =>
		note && (note.calendar || (note.type === "list" && (note.items || []).some(item => item && item.calendar))));
	if (!hasLegacy) return { events, notes, changedEvents: [], changedNotes: [], migratedCount: 0 };

	const colors = labelColorMap(notes);
	const existingIds = new Set((events || []).map(event => event.id));
	const nextEvents = [...(events || [])];
	const changedEvents = [];
	const changedNotes = [];

	const nextNotes = notes.map(note => {
		const noteHasLegacy = !!note.calendar;
		const itemsHaveLegacy = note.type === "list" && (note.items || []).some(item => item && item.calendar);
		if (!noteHasLegacy && !itemsHaveLegacy) return note;

		const next = { ...note };
		const eventColor = noteColorToEventColor(effectiveNoteColor(note, colors)) || "green";

		if (noteHasLegacy) {
			if (!note.archived && typeof note.due === "string") {
				const id = `note:${note.id}`;
				if (!existingIds.has(id)) {
					const created = linkedTaskFromDue(id, note, {
						title: noteHeading(note),
						link: { noteId: note.id },
						priority: note.priority,
						done: false,
						color: eventColor,
					});
					if (created) {
						nextEvents.push(created);
						changedEvents.push(created);
						existingIds.add(id);
					}
				}
			}
			clearTask(next);
		}

		if (itemsHaveLegacy) {
			next.items = (note.items || []).map(item => {
				if (!item || !item.calendar) return item;
				if (!note.archived && typeof item.due === "string") {
					const id = `item:${note.id}:${item.id}`;
					if (!existingIds.has(id)) {
						const created = linkedTaskFromDue(id, item, {
							title: item.text,
							link: { noteId: note.id, itemId: item.id },
							done: !!item.done,
							color: eventColor,
						});
						if (created) {
							nextEvents.push(created);
							changedEvents.push(created);
							existingIds.add(id);
						}
					}
				}
				const cleaned = { ...item };
				clearTask(cleaned);
				return cleaned;
			});
		}

		changedNotes.push(next);
		return next;
	});

	return { events: nextEvents, notes: nextNotes, changedEvents, changedNotes, migratedCount: changedEvents.length };
}

/* Sync a non-repeating linked calendar task's completion state back to its checklist item. */
function syncCompletionToNote(notes, event, done) {
	if (!event || event.type !== "task" || event.repeat) return { notes, changedNote: null };
	const link = calendarLinkOf(event);
	if (!link || !link.itemId) return { notes, changedNote: null };
	const note = (notes || []).find(candidate => candidate.id === link.noteId);
	if (!note || note.type !== "list") return { notes, changedNote: null };
	const item = (note.items || []).find(candidate => candidate.id === link.itemId);
	const nextDone = !!done;
	if (!item || !!item.done === nextDone) return { notes, changedNote: null };
	const changedNote = {
		...note,
		items: note.items.map(candidate => candidate.id === link.itemId ? { ...candidate, done: nextDone } : candidate),
		...(nextDone && note.current === link.itemId ? { current: null } : {}),
	};
	return {
		notes: notes.map(candidate => candidate.id === note.id ? changedNote : candidate),
		changedNote,
	};
}

/* Sync a checklist item's completion state to any linked non-repeating calendar tasks. */
function syncCompletionToEvents(events, noteId, itemId, done, today = startOfDay(new Date())) {
	if (!noteId || !itemId || !Array.isArray(events)) return { events, changedEvents: [] };
	const nextDone = !!done;
	const changedEvents = [];
	const nextEvents = events.map(event => {
		if (!event || event.type !== "task" || event.repeat) return event;
		const link = calendarLinkOf(event);
		if (!link || link.noteId !== noteId || link.itemId !== itemId) return event;
		if (!!event.done === nextDone) return event;
		const { start } = eventBounds(event);
		const startDay = startOfDay(start);
		const targetDay = isMovingTask(event)
			? nextAllowedDate(startDay < today ? today : startDay, normalizeAllowedDays(event.allowedDays))
			: startDay;
		const from = startDay < targetDay ? startDay : targetDay;
		const to = addDays(startDay > targetDay ? startDay : targetDay, 2);
		const found = expandEvents([event], from, to, today)[0];
		const updated = setTaskDone(event, toYMD(start), nextDone, found && found.start, found && found.end);
		changedEvents.push(updated);
		return updated;
	});
	return { events: changedEvents.length ? nextEvents : events, changedEvents };
}

/*
 * Legacy projection for unmigrated notes that still carry calendar: true / due directly.
 * Once migrated into real calendar tasks, this returns [].
 */
function noteTasks(notes) {
	const tasks = [];
	const add = (id, note, item, title, source) => {
		const timed = source.due.includes("T");
		const start = parseLocal(source.due);
		if (Number.isNaN(start.getTime())) return;
		tasks.push({
			id, note, item, title,
			allDay: !timed,
			start: source.due,
			end: timed ? toLocalISO(new Date(start.getTime() + 30 * 60 * 1000)) : source.due,
			repeat: source.repeat || null,
			exdates: source.exdates,
			moves: source.moves,
			status: source.status,
		});
	};
	for (const note of notes) {
		if (note.archived) continue;
		if (note.calendar && typeof note.due === "string") add(`note:${note.id}`, note, null, noteHeading(note), note);
		if (note.type !== "list") continue;
		for (const item of note.items || []) {
			if (item.calendar && typeof item.due === "string") add(`item:${note.id}:${item.id}`, note, item, item.text, item);
		}
	}
	return tasks;
}

/* A note or entry after the schedule moved it, took it off the calendar, or made it suggested. */
function rescheduled(source, patch, demote) {
	const next = { ...source };
	if (demote) delete next.status;
	if (patch && patch.removed) clearTask(next);
	else if (patch) {
		if (patch.start) next.due = patch.start;
		if (patch.moves) next.moves = patch.moves;
		if (patch.exdates) next.exdates = patch.exdates;
	}
	return next;
}

/*
 * Apply the suggested/committed rules (resolveSchedule) after the tasks `changedIds` were saved,
 * across the events and the notes together. Returns new `events` and `notes` arrays in which only
 * the affected items are new objects (a suggested event with no room left is dropped), plus
 * resolveSchedule's `moved` and `demoted` lists describing what happened.
 */
function settleTasks(events, notes, changedIds, today) {
	const result = resolveSchedule([...events, ...noteTasks(notes)], changedIds, today);
	const demotedIds = new Set(result.demoted.map(({ task }) => task.id));
	const touched = id => result.patches.has(id) || demotedIds.has(id);
	const nextEvents = [];
	for (const event of events) {
		const patch = result.patches.get(event.id);
		if (patch && patch.removed) continue;
		nextEvents.push(touched(event.id) ? { ...event, ...patch, ...(demotedIds.has(event.id) ? { status: "suggested" } : {}) } : event);
	}
	const nextNotes = notes.map(note => {
		const noteId = `note:${note.id}`;
		const itemId = item => `item:${note.id}:${item.id}`;
		if (!touched(noteId) && !(note.items || []).some(item => touched(itemId(item)))) return note;
		const next = touched(noteId) ? rescheduled(note, result.patches.get(noteId), demotedIds.has(noteId)) : { ...note };
		next.items = (note.items || []).map(item => touched(itemId(item)) ? rescheduled(item, result.patches.get(itemId(item)), demotedIds.has(itemId(item))) : item);
		return next;
	});
	return { events: nextEvents, notes: nextNotes, moved: result.moved, demoted: result.demoted };
}
