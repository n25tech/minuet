/*
 * Calendar logic with no DOM: local date helpers, expanding repeating events into
 * occurrences, and laying out overlapping events side by side.
 *
 * Dates are stored as local wall-clock strings with no time zone ("floating" times):
 *   timed event:   start/end = "YYYY-MM-DDTHH:MM"
 *   all-day event: start/end = "YYYY-MM-DD" (end is the last day, inclusive)
 * An event may repeat: repeat = { freq: "daily" | "weekly" | "monthly" | "yearly", until: "YYYY-MM-DD" | null },
 * with exdates = ["YYYY-MM-DD", ...] listing occurrence start dates that were removed or replaced, and
 * moves = { "YYYY-MM-DD": "YYYY-MM-DD" | "YYYY-MM-DDTHH:MM" } giving single occurrences a different start.
 *
 * A calendar item may also be a task (type = "task"):
 *   - non-repeating tasks have done: boolean
 *   - repeating tasks track per-occurrence completion in completed: ["YYYY-MM-DD", ...]
 *   - tasks are fixed by default (they stay on their scheduled date even if uncompleted)
 *   - moving tasks (moving: true) roll forward day by day until completed (for repeating tasks,
 *     only the current cycle rolls forward, never past the next cycle), optionally constrained by:
 *       allowedDays: [0..6] (subset of weekdays 0=Sun..6=Sat; omitted/all 7 = any day)
 *       window: { start: "HH:MM", end: "HH:MM" } (optional local completion time window)
 *
 * Anything on the calendar is a "task" in this shape - events, and the notes and checklist entries
 * added to the calendar. A task's status is "committed" (a fixed time; only one committed task can
 * occupy a time) or anything else, meaning suggested (movable; any number can share a time).
 * See resolveSchedule.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const pad2 = n => String(n).padStart(2, "0");

function toYMD(date) {
	return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function toHM(date) {
	return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

function toLocalISO(date) {
	return `${toYMD(date)}T${toHM(date)}`;
}

/* Parse "YYYY-MM-DD" or "YYYY-MM-DDTHH:MM" as local time. */
function parseLocal(text) {
	const [datePart, timePart = "00:00"] = String(text).split("T");
	const [year, month, day] = datePart.split("-").map(Number);
	const [hour, minute] = timePart.split(":").map(Number);
	return new Date(year, month - 1, day, hour || 0, minute || 0);
}

function startOfDay(date) {
	return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function addDays(date, days) {
	return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days, date.getHours(), date.getMinutes());
}

/* Whole days from a to b, ignoring the time of day (and so daylight-saving shifts). */
function daysBetween(a, b) {
	return Math.round((Date.UTC(b.getFullYear(), b.getMonth(), b.getDate()) - Date.UTC(a.getFullYear(), a.getMonth(), a.getDate())) / DAY_MS);
}

/* The first occurrence's bounds as Dates; end is exclusive (an all-day event ends at the next midnight). */
function eventBounds(event) {
	const start = parseLocal(event.start);
	const end = event.allDay ? addDays(parseLocal(event.end || event.start), 1) : parseLocal(event.end || event.start);
	return { start, end: end > start ? end : new Date(start.getTime() + 60 * 1000) };
}

/* Start of the n-th occurrence (n = 0 is the event itself), or null when that date doesn't exist (e.g. 31 Feb). */
function occurrenceStart(start, freq, n) {
	const [y, m, d, h, min] = [start.getFullYear(), start.getMonth(), start.getDate(), start.getHours(), start.getMinutes()];
	if (freq === "daily") return new Date(y, m, d + n, h, min);
	if (freq === "weekly") return new Date(y, m, d + 7 * n, h, min);
	const date = freq === "monthly" ? new Date(y, m + n, d, h, min) : new Date(y + n, m, d, h, min);
	return date.getDate() === d ? date : null;
}

const REPEAT_FREQS = ["daily", "weekly", "monthly", "yearly"];
const TIME_HM = /^([01]\d|2[0-3]):[0-5]\d$/;

/* Normalized subset of weekday indices (0=Sun..6=Sat), or null when all 7 days are allowed. */
function normalizeAllowedDays(days) {
	if (!Array.isArray(days) || !days.length) return null;
	const unique = [...new Set(days.map(Number).filter(d => Number.isInteger(d) && d >= 0 && d <= 6))].sort((a, b) => a - b);
	if (!unique.length || unique.length === 7) return null;
	return unique;
}

/* Normalized local completion time window { start: "HH:MM", end: "HH:MM" } with end > start, or null. */
function normalizeTimeWindow(win) {
	if (!win || typeof win !== "object") return null;
	const start = typeof win.start === "string" ? win.start.trim() : "";
	const end = typeof win.end === "string" ? win.end.trim() : "";
	if (!TIME_HM.test(start) || !TIME_HM.test(end) || end <= start) return null;
	return { start, end };
}

/* First calendar day on or after `date` whose weekday is allowed (or `startOfDay(date)` if unrestricted). */
function nextAllowedDate(date, allowedDays) {
	const day = startOfDay(date);
	if (!allowedDays || !allowedDays.length || allowedDays.length >= 7) return day;
	for (let offset = 0; offset < 7; offset++) {
		const candidate = addDays(day, offset);
		if (allowedDays.includes(candidate.getDay())) return candidate;
	}
	return day;
}

function isMovingTask(event) {
	return Boolean(event && event.type === "task" && event.moving === true);
}

/* Latest valid scheduled occurrence start on or before `today` (and before exclusive `until`), or null. */
function latestScheduledOccurrence(start, freq, until, today) {
	const cap = until && addDays(until, -1) < today ? addDays(until, -1) : today;
	if (startOfDay(start) > cap) return null;
	if (freq === "daily") return occurrenceStart(start, "daily", daysBetween(start, cap));
	if (freq === "weekly") return occurrenceStart(start, "weekly", Math.floor(daysBetween(start, cap) / 7));
	let n = freq === "monthly"
		? (cap.getFullYear() - start.getFullYear()) * 12 + (cap.getMonth() - start.getMonth())
		: cap.getFullYear() - start.getFullYear();
	for (; n >= 0; n--) {
		const date = occurrenceStart(start, freq, n);
		if (date && startOfDay(date) <= cap) return date;
	}
	return null;
}

/* First valid scheduled occurrence strictly after `afterDate` (and before exclusive `until`), or null. */
function nextScheduledOccurrence(start, freq, until, afterDate) {
	let candidate = null;
	if (freq === "daily") {
		candidate = addDays(afterDate, 1);
	} else if (freq === "weekly") {
		candidate = addDays(afterDate, 7);
	} else {
		let n = freq === "monthly"
			? (afterDate.getFullYear() - start.getFullYear()) * 12 + (afterDate.getMonth() - start.getMonth()) + 1
			: afterDate.getFullYear() - start.getFullYear() + 1;
		for (let step = 0; step < 12; step++, n++) {
			const date = occurrenceStart(start, freq, n);
			if (date && date > afterDate) {
				candidate = date;
				break;
			}
		}
	}
	if (!candidate || (until && candidate >= until)) return null;
	return candidate;
}

/*
 * Return a copy of a calendar task with its completion state updated (for `key` when repeating).
 * When completing a rolled-over occurrence, its displayed start/end is saved so it stays on the
 * day it was completed instead of jumping back to its original due date.
 */
function setTaskDone(event, key, done, currentStart, currentEnd) {
	const nextDone = !!done;
	if (event.repeat) {
		const completed = new Set(event.completed || []);
		const moves = { ...(event.moves || {}) };
		if (nextDone) {
			completed.add(key);
			if (currentStart) {
				const moved = event.allDay ? toYMD(currentStart) : toLocalISO(currentStart);
				const regular = event.allDay ? key : `${key}T${event.start.split("T")[1]}`;
				if (moved !== regular) moves[key] = moved;
			}
		} else {
			completed.delete(key);
		}
		const next = { ...event, completed: [...completed].sort() };
		if (Object.keys(moves).length) next.moves = moves;
		else delete next.moves;
		return next;
	}
	const next = { ...event, done: nextDone };
	if (nextDone && currentStart && currentEnd) {
		next.start = event.allDay ? toYMD(currentStart) : toLocalISO(currentStart);
		next.end = event.allDay ? toYMD(addDays(currentEnd, -1)) : toLocalISO(currentEnd);
	}
	return next;
}

/*
 * Every occurrence of `events` overlapping [rangeStart, rangeEnd), as
 * { event, start, end, key, done?, rolledOver? } sorted by start. `key` is the occurrence's
 * scheduled start date (YYYY-MM-DD). Fixed tasks (the default) stay on their scheduled date;
 * uncompleted moving tasks (`moving: true`) roll forward to `today` or the next allowed weekday
 * (for repeating moving tasks, only the current cycle rolls forward and never onto the next cycle).
 */
function expandEvents(events, rangeStart, rangeEnd, today = startOfDay(new Date())) {
	const todayStart = startOfDay(today);
	const occurrences = [];
	for (const event of events) {
		if (!event || !event.start) continue;
		const { start, end } = eventBounds(event);
		if (Number.isNaN(start.getTime())) continue;
		const isTask = event.type === "task";
		const moving = isMovingTask(event);
		const allowedDays = moving ? normalizeAllowedDays(event.allowedDays) : null;
		const spanDays = daysBetween(start, end);
		const endOf = s => new Date(s.getFullYear(), s.getMonth(), s.getDate() + spanDays, end.getHours(), end.getMinutes());
		const freq = event.repeat && REPEAT_FREQS.includes(event.repeat.freq) ? event.repeat.freq : null;
		if (!freq) {
			const done = isTask && !!event.done;
			let s = start;
			let e = end;
			let rolledOver = false;
			if (moving && !done) {
				const startDay = startOfDay(start);
				const baseDay = startDay < todayStart ? todayStart : startDay;
				const targetDay = nextAllowedDate(baseDay, allowedDays);
				const shift = daysBetween(start, targetDay);
				if (shift > 0) {
					s = addDays(start, shift);
					e = addDays(end, shift);
					rolledOver = true;
				}
			}
			if (s < rangeEnd && e > rangeStart) {
				occurrences.push({ event, start: s, end: e, key: toYMD(start), ...(isTask ? { done, rolledOver } : {}) });
			}
			continue;
		}
		const until = event.repeat.until ? addDays(parseLocal(event.repeat.until), 1) : null;
		const excluded = new Set(event.exdates || []);
		const completed = isTask ? new Set(event.completed || []) : null;
		const moves = event.moves || {};
		const activeRegular = moving ? latestScheduledOccurrence(start, freq, until, todayStart) : null;
		const activeKey = activeRegular ? toYMD(activeRegular) : null;
		const nextCycle = activeRegular ? nextScheduledOccurrence(start, freq, until, activeRegular) : null;
		const emitted = new Set();

		const emit = regular => {
			const key = toYMD(regular);
			if (excluded.has(key) || emitted.has(key)) return;
			emitted.add(key);
			const done = isTask && completed.has(key);
			let s = regular;
			let e = endOf(regular);
			if (moves[key]) {
				s = parseLocal(moves[key]);
				e = event.allDay ? endOf(s) : new Date(s.getTime() + (endOf(regular) - regular));
			}
			let rolledOver = false;
			if (moving && !done && key === activeKey) {
				const sDay = startOfDay(s);
				const baseDay = sDay < todayStart ? todayStart : sDay;
				const targetDay = nextAllowedDate(baseDay, allowedDays);
				if (targetDay > sDay && (!nextCycle || targetDay < startOfDay(nextCycle))) {
					const shift = daysBetween(s, targetDay);
					s = addDays(s, shift);
					e = addDays(e, shift);
					rolledOver = true;
				}
			}
			if (e > rangeStart && s < rangeEnd) {
				occurrences.push({ event, start: s, end: e, key, ...(isTask ? { done, rolledOver } : {}) });
			}
		};

		// Skip straight to just before the range rather than walking from the first occurrence.
		const daysAhead = daysBetween(start, rangeStart) - spanDays;
		const perStep = { daily: 1, weekly: 7, monthly: 31, yearly: 366 }[freq];
		let n = Math.max(0, Math.floor(daysAhead / perStep) - 1);
		for (let steps = 0; steps < 800; steps++, n++) {
			const regular = occurrenceStart(start, freq, n);
			if (!regular) continue;
			if (regular >= rangeEnd || (until && regular >= until)) break;
			emit(regular);
		}
		if (activeRegular) emit(activeRegular);
		for (const key of Object.keys(moves)) {
			if (emitted.has(key) || excluded.has(key)) continue;
			const regular = event.allDay ? parseLocal(key) : parseLocal(`${key}T${toHM(start)}`);
			if (Number.isNaN(regular.getTime()) || regular < start || (until && regular >= until)) continue;
			emit(regular);
		}
	}
	return occurrences.sort((a, b) => a.start - b.start || b.end - a.end);
}

/*
 * Lay out timed segments of one day ({ startMin, endMin, ... }) so overlapping ones sit side by side.
 * Sets `col` (0-based column) and `cols` (columns in its overlap group) on each segment.
 */
function layoutDay(segments) {
	const sorted = [...segments].sort((a, b) => a.startMin - b.startMin || b.endMin - a.endMin);
	let group = [];
	let groupEnd = -1;
	let columnEnds = [];
	const closeGroup = () => { for (const segment of group) segment.cols = columnEnds.length; };
	for (const segment of sorted) {
		if (segment.startMin >= groupEnd) {
			closeGroup();
			group = [];
			columnEnds = [];
		}
		let col = columnEnds.findIndex(end => end <= segment.startMin);
		if (col === -1) col = columnEnds.length;
		columnEnds[col] = segment.endMin;
		segment.col = col;
		group.push(segment);
		groupEnd = Math.max(groupEnd, segment.endMin);
	}
	closeGroup();
	return sorted;
}

// How far ahead a repeating task's occurrences are checked for clashes when it is saved.
const SCHEDULE_HORIZON_DAYS = 180;

/*
 * Enforce the suggested/committed rules after the tasks `changedIds` were saved. Only timed tasks
 * take part (all-day ones never clash). Returns what has to change, without changing anything:
 *   demoted: [{ task, blocker, at }]  a changed committed task overlaps another committed task, so it
 *                                     can't be committed; it is treated as suggested below
 *   moved:   [{ task, key, from, to }] a suggested occurrence overlapped a committed one and moves to
 *                                     the next time that day free of committed tasks; to is null when
 *                                     there is no room left that day and it comes off the calendar
 *   patches: Map(task id -> { start, end } | { moves, exdates } | { removed: true })  the same moves,
 *                                     as changes to the stored tasks
 */
function resolveSchedule(tasks, changedIds, today = startOfDay(new Date())) {
	const todayStart = startOfDay(today);
	const result = { demoted: [], moved: [], patches: new Map() };
	const timed = tasks.filter(task => task && task.start && !task.allDay);
	const changed = timed.filter(task => changedIds.includes(task.id));
	if (!changed.length) return result;

	// The days the changed tasks touch.
	let from = null;
	let to = null;
	for (const task of changed) {
		let { start, end } = eventBounds(task);
		if (isMovingTask(task) && !task.repeat && !task.done) {
			const allowedDays = normalizeAllowedDays(task.allowedDays);
			const startDay = startOfDay(start);
			const targetDay = nextAllowedDate(startDay < todayStart ? todayStart : startDay, allowedDays);
			const shift = daysBetween(start, targetDay);
			if (shift > 0) {
				start = addDays(start, shift);
				end = addDays(end, shift);
			}
		}
		const first = startOfDay(start);
		let last = addDays(startOfDay(end), 1);
		if (task.repeat) {
			last = addDays(first, SCHEDULE_HORIZON_DAYS);
			if (task.repeat.until && addDays(parseLocal(task.repeat.until), 1) < last) last = addDays(parseLocal(task.repeat.until), 1);
			if (isMovingTask(task)) {
				const allowedToday = nextAllowedDate(todayStart, normalizeAllowedDays(task.allowedDays));
				if (addDays(allowedToday, 1) > last) last = addDays(allowedToday, 1);
			}
		}
		if (!from || first < from) from = first;
		if (!to || last > to) to = last;
	}

	const overlaps = (a, b) => a.start < b.end && b.start < a.end;
	const demoted = new Set();
	const isCommitted = task => task.status === "committed" && !demoted.has(task);
	let committed = expandEvents(timed.filter(isCommitted), from, to, todayStart).filter(occurrence => !occurrence.done);
	for (const task of changed.filter(isCommitted)) {
		for (const occurrence of committed) {
			if (occurrence.event !== task) continue;
			const clash = committed.find(other => other.event !== task && !demoted.has(other.event) && overlaps(occurrence, other));
			if (!clash) continue;
			demoted.add(task);
			result.demoted.push({ task, blocker: clash.event, at: occurrence.start });
			break;
		}
	}
	committed = committed.filter(occurrence => !demoted.has(occurrence.event));
	if (!committed.length) return result;

	const committedTasks = timed.filter(isCommitted);
	let committedHorizon = to;
	const ensureCommittedThrough = limit => {
		if (limit <= committedHorizon) return;
		committed = expandEvents(committedTasks, from, limit, todayStart).filter(occurrence => !occurrence.done);
		committedHorizon = limit;
	};

	for (const occurrence of expandEvents(timed.filter(task => !isCommitted(task)), from, to, todayStart).filter(occurrence => !occurrence.done)) {
		const blocker = committed.find(other => overlaps(occurrence, other));
		if (!blocker) continue;
		const task = occurrence.event;
		const length = occurrence.end - occurrence.start;
		const win = isMovingTask(task) ? normalizeTimeWindow(task.window) : null;
		let start = null;
		if (win) {
			const allowedDays = normalizeAllowedDays(task.allowedDays);
			let day = startOfDay(occurrence.start);
			for (let attempt = 0; attempt < 14; attempt++) {
				const dayStr = toYMD(day);
				const winStart = parseLocal(`${dayStr}T${win.start}`);
				const winEnd = parseLocal(`${dayStr}T${win.end}`);
				ensureCommittedThrough(addDays(day, 1));
				let cursor = attempt === 0 && blocker.end > winStart ? blocker.end : winStart;
				for (;;) {
					const end = new Date(cursor.getTime() + length);
					if (end > winEnd) {
						cursor = null;
						break;
					}
					const next = committed.find(other => other.start < end && cursor < other.end);
					if (!next) break;
					cursor = next.end;
				}
				if (cursor) {
					start = cursor;
					break;
				}
				day = nextAllowedDate(addDays(day, 1), allowedDays);
			}
		} else {
			const dayEnd = addDays(startOfDay(occurrence.start), 1);
			start = blocker.end;
			for (;;) {
				const end = new Date(start.getTime() + length);
				if (end > dayEnd) {
					start = null;
					break;
				}
				const next = committed.find(other => other.start < end && start < other.end);
				if (!next) break;
				start = next.end;
			}
		}
		result.moved.push({ task, key: occurrence.key, from: occurrence.start, to: start });
		const patch = result.patches.get(task.id) || {};
		if (task.repeat) {
			// One occurrence of a series: reschedule or skip just that one.
			patch.moves = { ...(patch.moves || task.moves || {}) };
			patch.exdates = [...(patch.exdates || task.exdates || [])];
			if (start) patch.moves[occurrence.key] = toLocalISO(start);
			else patch.exdates.push(occurrence.key);
		} else if (start) {
			patch.start = toLocalISO(start);
			patch.end = toLocalISO(new Date(start.getTime() + length));
		} else {
			patch.removed = true;
		}
		result.patches.set(task.id, patch);
	}
	return result;
}
