/*
 * Calendar: month, week and day views over the user's events and tasks, including calendar items
 * linked to notes or checklist entries via `link: { noteId, itemId? }`.
 *
 * Calendar items are { id, type: "event" | "task", title, start, end, allDay, repeat, exdates, moves,
 * done, completed, status, priority, color, description, link?, updatedAt } (formats in calendar-core.js),
 * synced to the backend when signed in (see sync.js) and stored in localStorage otherwise.
 */

const EVENT_COLORS = ["green", "blue", "teal", "purple", "orange", "rose", "red", "slate"];
const CAL_PRIORITY_LABELS = { "": "None", low: "Low", medium: "Medium", high: "High" };
const CALENDAR_VIEWS = ["month", "week", "day"];
const WEEKDAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const WEEKDAY_FULL_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const HOUR_HEIGHT = 48;   // px per hour in the week/day grid (matches --hour-height in calendar.css)
const MAX_MONTH_CHIPS = 3;

const formatTime = date => date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const formatHour = hour => new Date(2000, 0, 1, hour).toLocaleTimeString([], { hour: "numeric" });

function formatAllowedDays(days) {
	const norm = normalizeAllowedDays(days);
	if (!norm) return "";
	if (norm.length === 5 && norm.every((d, i) => d === i + 1)) return "Weekdays (Mon–Fri)";
	if (norm.length === 2 && norm[0] === 0 && norm[1] === 6) return "Weekends (Sat–Sun)";
	return norm.map(d => WEEKDAY_NAMES[d]).join(", ");
}

function formatTimeWindow(win) {
	const norm = normalizeTimeWindow(win);
	if (!norm) return "";
	return `${formatTime(parseLocal(`2000-01-01T${norm.start}`))} – ${formatTime(parseLocal(`2000-01-01T${norm.end}`))}`;
}

class CalendarView {
	constructor() {
		this.root = document.getElementById("calendar-root");
		this.dialog = document.getElementById("event-dialog");
		const savedView = localStorage.getItem("calendar_view");
		this.view = CALENDAR_VIEWS.includes(savedView) ? savedView : "month";
		this.cursor = startOfDay(new Date());
		this.scrollTop = null;   // week/day scroll position, kept across redraws
		this.editing = null;   // { event, key, start } while an existing event is open in the dialog
		this.dialogLink = null;   // { noteId, itemId? } while the dialog is linked to a note/entry
		this.dialogLinkLabel = null;   // active label filter in #event-link-picker, or null for all
		this.dialogMoving = false;   // false = fixed task (default), true = moving task
		this.dialogAllowedDays = new Set([0, 1, 2, 3, 4, 5, 6]);
		this._migrating = false;
		this.store = new SyncedList({
			endpoint: "/api/storage/calendar",
			field: "events",
			localKey: "calendar",
			onChange: () => {
				this._maybeMigrateLegacyNotes();
				this.render();
				document.dispatchEvent(new CustomEvent("minuet:calendar"));
			},
		});
	}

	init() {
		this._bindDialog();
		this.store.init();
		this._maybeMigrateLegacyNotes();
		document.addEventListener("minuet:notes", () => {
			this._maybeMigrateLegacyNotes();
			this.render();
		});
		document.addEventListener("minuet:sync", () => this._maybeMigrateLegacyNotes());
		document.addEventListener("minuet:view", event => { if (event.detail === "calendar") this.render(); });
		// Keep "today" and the current-time line fresh.
		setInterval(() => { if (!this.root.closest("[hidden]") && !this.dialog.open) this.render(); }, 60 * 1000);
		this.render();
		document.dispatchEvent(new CustomEvent("minuet:calendar"));
		return this;
	}

	/* One-time migration of legacy note-stored calendar fields into real linked calendar tasks. */
	_maybeMigrateLegacyNotes() {
		if (this._migrating || typeof notebook === "undefined" || !notebook.store) return;
		const noteDoc = notebook.store.doc;
		const calDoc = this.store.doc;
		if ((noteDoc && noteDoc.signedIn && noteDoc.online === null)
			|| (calDoc && calDoc.signedIn && calDoc.online === null)) return;
		const result = migrateLegacyNoteTasks(this.store.items, notebook.store.items);
		if (!result.changedEvents.length && !result.changedNotes.length) return;
		this._migrating = true;
		try {
			if (result.changedEvents.length) this.store.upsert(...result.changedEvents);
			if (result.changedNotes.length) notebook.store.upsert(...result.changedNotes);
		} finally {
			this._migrating = false;
		}
	}

	_resolveLink(link) {
		if (!link) return null;
		const note = typeof notebook !== "undefined" && notebook.store ? notebook.store.get(link.noteId) : null;
		if (!note) return { link, missing: true, label: "Linked note not found" };
		if (link.itemId) {
			const item = note.type === "list" ? (note.items || []).find(entry => entry.id === link.itemId) : null;
			if (!item) return { link, note, missingItem: true, label: `${noteHeading(note)} (item removed)` };
			return { link, note, item, label: `${noteHeading(note)} › ${item.text}` };
		}
		return { link, note, label: noteHeading(note) };
	}

	_syncTaskDoneToNote(event, done) {
		if (typeof notebook === "undefined" || !notebook.store) return;
		const { changedNote } = syncCompletionToNote(notebook.store.items, event, done);
		if (changedNote) {
			notebook.store.upsert(changedNote);
			if (typeof notebook.syncDraftFromStore === "function") notebook.syncDraftFromStore(changedNote.id);
		}
	}

	/* Sync a checklist item's completion state to any linked non-repeating calendar tasks. */
	syncChecklistItemDone(noteId, itemId, done) {
		const { changedEvents } = syncCompletionToEvents(this.store.items, noteId, itemId, done);
		if (!changedEvents.length) return;
		this.store.upsert(...changedEvents);
		if (!done) {
			const reopenedCommitted = changedEvents.filter(ev => ev.status === "committed" && !ev.allDay).map(ev => ev.id);
			if (reopenedCommitted.length) settleSchedule(reopenedCommitted);
		}
	}

	/* Create a real linked calendar task immediately (used by the Pomodoro quick-add form). */
	addLinkedTask(link, { title, due, repeat = null, status = "", priority = "", color = null, done = false }) {
		const task = linkedTaskFromDue(crypto.randomUUID(), { due, repeat, status }, {
			title,
			link,
			priority,
			done,
			color: (color && EVENT_COLORS.includes(color) ? color : null) || this._randomColor(),
		});
		if (!task) return null;
		this.store.upsert(task);
		settleSchedule([task.id]);
		return task;
	}

	/* ---------- Navigation ---------- */

	setView(view) {
		this.view = view;
		localStorage.setItem("calendar_view", view);
		this.scrollTop = null;
		this.render();
	}

	/* Open the calendar on a given date (used by the to-do list's due-date links). */
	goTo(date, view) {
		this.cursor = startOfDay(date);
		if (view) this.view = view;
		this.scrollTop = null;
		if (currentView() === "calendar") this.render();
		else location.hash = "#/calendar";
	}

	step(direction) {
		const c = this.cursor;
		if (this.view === "month") this.cursor = new Date(c.getFullYear(), c.getMonth() + direction, 1);
		else this.cursor = addDays(c, direction * (this.view === "week" ? 7 : 1));
		this.render();
	}

	/* First day shown and number of days shown for the current view. */
	range() {
		const c = this.cursor;
		if (this.view === "day") return { start: c, days: 1 };
		if (this.view === "week") return { start: addDays(c, -c.getDay()), days: 7 };
		const first = new Date(c.getFullYear(), c.getMonth(), 1);
		return { start: addDays(first, -first.getDay()), days: 42 };
	}

	title() {
		const { start, days } = this.range();
		if (this.view === "month") return this.cursor.toLocaleDateString([], { month: "long", year: "numeric" });
		if (this.view === "day") return this.cursor.toLocaleDateString([], { weekday: "long", day: "numeric", month: "long", year: "numeric" });
		return new Intl.DateTimeFormat([], { day: "numeric", month: "short", year: "numeric" }).formatRange(start, addDays(start, days - 1));
	}

	/* ---------- Data ---------- */

	_fallbackColor(id) {
		let h = 2166136261;
		for (const ch of String(id || "")) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
		return EVENT_COLORS[(h >>> 0) % EVENT_COLORS.length];
	}

	_randomColor() {
		const pool = EVENT_COLORS.filter(color => color !== this.lastRandomColor);
		const picked = pool[Math.floor(Math.random() * pool.length)] || EVENT_COLORS[0];
		this.lastRandomColor = picked;
		return picked;
	}

	/* Everything shown in [start, end): event/task occurrences (plus any unmigrated legacy note entries). */
	occurrences(start, end) {
		const today = startOfDay(new Date());
		const items = expandEvents(this.store.items, start, end, today).map(occurrence => {
			const link = calendarLinkOf(occurrence.event);
			return {
				...occurrence,
				isTask: occurrence.event.type === "task",
				done: !!occurrence.done,
				rolledOver: !!occurrence.rolledOver,
				title: occurrence.event.title || "(No title)",
				allDay: !!occurrence.event.allDay,
				committed: occurrence.event.status === "committed",
				priority: normalizePriority(occurrence.event.priority),
				color: EVENT_COLORS.includes(occurrence.event.color) ? occurrence.event.color : this._fallbackColor(occurrence.event.id),
				link,
				linked: this._resolveLink(link),
			};
		});
		// Fallback for legacy unmigrated notes while remote sync is still completing.
		for (const occurrence of expandEvents(notebook.calendarEntries(), start, end, today)) {
			const entry = occurrence.event;
			const priority = !entry.item && entry.note ? normalizePriority(entry.note.priority) : "";
			items.push({ ...occurrence, entry, title: entry.title, allDay: entry.allDay, committed: entry.status === "committed", priority });
		}
		return items.sort((a, b) => (b.allDay - a.allDay) || (a.start - b.start) || (priorityRank(b) - priorityRank(a)));
	}

	/* ---------- Rendering ---------- */

	render() {
		if (!this.root) return;
		const body = this.root.querySelector(".cal-grid-scroll");
		if (body && body.clientHeight) this.scrollTop = body.scrollTop;
		const { start, days } = this.range();
		const occurrences = this.occurrences(start, addDays(start, days));
		this.root.replaceChildren(
			this._toolbar(),
			this.view === "month" ? this._monthGrid(start, occurrences) : this._timeGrid(start, days, occurrences),
		);
		const newBody = this.root.querySelector(".cal-grid-scroll");
		if (newBody && newBody.clientHeight) {
			if (this.scrollTop === null) this.scrollTop = 6.75 * HOUR_HEIGHT;   // open around the start of the working day
			newBody.scrollTop = this.scrollTop;
		}
	}

	_toolbar() {
		return el("div", { class: "cal-toolbar" },
			el("button", { type: "button", onclick: () => { this.cursor = startOfDay(new Date()); this.scrollTop = null; this.render(); } }, "Today"),
			el("button", { type: "button", class: "icon-button", "aria-label": `Previous ${this.view}`, onclick: () => this.step(-1) }, "‹"),
			el("button", { type: "button", class: "icon-button", "aria-label": `Next ${this.view}`, onclick: () => this.step(1) }, "›"),
			el("h2", { class: "cal-title" }, this.title()),
			el("span", { class: "spacer" }),
			el("div", { class: "segmented", role: "group", "aria-label": "Calendar view" }, CALENDAR_VIEWS.map(view => el("button", {
				type: "button",
				"aria-pressed": String(view === this.view),
				onclick: () => this.setView(view),
			}, view[0].toUpperCase() + view.slice(1)))),
			el("button", { type: "button", onclick: () => this.newTask(this._defaultStart(), true) }, "+ Task"),
			el("button", { type: "button", class: "primary", onclick: () => this.newEvent(this._defaultStart()) }, "+ Event"));
	}

	/* A new event from the toolbar starts at the next full hour of the day being looked at (today if it is in view). */
	_defaultStart() {
		const now = new Date();
		const { start, days } = this.range();
		const day = now >= start && now < addDays(start, days) ? startOfDay(now) : (this.view === "month" ? new Date(this.cursor.getFullYear(), this.cursor.getMonth(), 1) : this.cursor);
		return new Date(day.getFullYear(), day.getMonth(), day.getDate(), Math.min(now.getHours() + 1, 23));
	}

	_onDay(occurrences, day) {
		const next = addDays(day, 1);
		return occurrences.filter(occurrence => occurrence.start < next && occurrence.end > day);
	}

	_itemTooltip(occurrence, range) {
		const parts = [occurrence.title];
		if (range) parts.push(range);
		if (occurrence.priority) parts.push(`${CAL_PRIORITY_LABELS[occurrence.priority]} priority`);
		if (isMovingTask(occurrence.event)) {
			const movingParts = ["Moving task"];
			const daysText = formatAllowedDays(occurrence.event.allowedDays);
			if (daysText) movingParts.push(daysText);
			const winText = formatTimeWindow(occurrence.event.window);
			if (winText) movingParts.push(winText);
			parts.push(movingParts.join(" · "));
		}
		if (occurrence.linked && !occurrence.linked.missing) parts.push(`Linked to: ${occurrence.linked.label}`);
		if (occurrence.rolledOver) {
			const original = parseLocal(occurrence.key).toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" });
			parts.push(`Rescheduled from ${original}`);
		}
		if (range) parts.push(occurrence.committed ? "Committed" : "Suggested");
		return parts.join("\n");
	}

	_prioDot(priority) {
		return priority ? el("span", { class: "cal-prio-dot", "aria-hidden": "true" }) : null;
	}

	_linkBadge(occurrence) {
		return occurrence.linked && !occurrence.linked.missing
			? el("span", { class: "cal-link-icon", "aria-hidden": "true" }, icon("notes", 11))
			: null;
	}

	_taskCheckbox(occurrence) {
		return el("input", {
			type: "checkbox",
			checked: occurrence.done,
			"aria-label": `Mark ${occurrence.title} complete`,
			onclick: event => event.stopPropagation(),
			onchange: () => this.toggleTask(occurrence),
		});
	}

	/* A compact one-line entry (month cells and the all-day row). */
	_chip(occurrence, day) {
		if (occurrence.entry) return this._entryChip(occurrence);
		const solid = occurrence.allDay || occurrence.end - occurrence.start >= DAY_MS;
		const startsToday = !day || toYMD(occurrence.start) === toYMD(day);
		const time = solid || !startsToday ? "" : formatTime(occurrence.start) + " ";
		const dataset = { color: occurrence.color, ...(occurrence.priority ? { priority: occurrence.priority } : {}) };
		if (occurrence.isTask) {
			return el("div", {
				role: "button",
				tabIndex: 0,
				class: "cal-chip task" + (solid ? " solid" : "") + (occurrence.done ? " complete" : "") + (occurrence.committed ? " committed" : " suggested"),
				dataset,
				title: this._itemTooltip(occurrence),
				onclick: event => { event.stopPropagation(); this.editEvent(occurrence); },
				onkeydown: event => {
					if (event.target === event.currentTarget && (event.key === "Enter" || event.key === " ")) {
						event.preventDefault();
						this.editEvent(occurrence);
					}
				},
			}, this._taskCheckbox(occurrence), el("span", {}, time + occurrence.title), this._linkBadge(occurrence), this._prioDot(occurrence.priority));
		}
		return el("button", {
			type: "button",
			class: "cal-chip" + (solid ? " solid" : "") + (occurrence.committed ? " committed" : " suggested"),
			dataset,
			title: this._itemTooltip(occurrence),
			onclick: event => { event.stopPropagation(); this.editEvent(occurrence); },
		}, solid ? null : el("span", { class: "cal-dot" }), el("span", {}, time + occurrence.title), this._linkBadge(occurrence), this._prioDot(occurrence.priority));
	}

	/* A note (opens the note) or a checklist entry (can be ticked off right here). */
	_entryChip(occurrence) {
		return this._entry(occurrence, "cal-chip", (occurrence.allDay ? "" : formatTime(occurrence.start) + " ") + occurrence.title);
	}

	_entry(occurrence, kind, text, style) {
		const { note, item } = occurrence.entry;
		if (!item) {
			const prio = normalizePriority(note.priority);
			return el("button", {
				type: "button",
				class: `${kind} note` + (occurrence.committed ? " committed" : " suggested"),
				style,
				dataset: { color: notebook.noteColor(note), ...(prio ? { priority: prio } : {}) },
				title: `Note: ${occurrence.title}` + (prio ? `\n${CAL_PRIORITY_LABELS[prio]} priority` : ""),
				onclick: event => { event.stopPropagation(); notebook.show(note.id); },
			}, icon("label", 12), el("span", {}, text), this._prioDot(prio));
		}
		return el("label", {
			class: `${kind} todo` + (item.done ? " complete" : "") + (occurrence.committed ? " committed" : " suggested"),
			style,
			title: `${note.title || "Checklist"}: ${item.text}`,
			onclick: event => event.stopPropagation(),
		},
			el("input", { type: "checkbox", checked: !!item.done, onchange: () => notebook.toggleItem(note.id, item.id) }),
			el("span", {}, text));
	}

	_monthGrid(start, occurrences) {
		const today = toYMD(new Date());
		const grid = el("div", { class: "cal-month" });
		grid.append(...WEEKDAY_NAMES.map(name => el("div", { class: "cal-weekday" }, name)));
		for (let i = 0; i < 42; i++) {
			const day = addDays(start, i);
			const items = this._onDay(occurrences, day);
			const shown = items.length > MAX_MONTH_CHIPS ? items.slice(0, MAX_MONTH_CHIPS - 1) : items;
			const classes = ["cal-cell"];
			if (day.getMonth() !== this.cursor.getMonth()) classes.push("other-month");
			if (toYMD(day) === today) classes.push("today");
			grid.append(el("div", {
				class: classes.join(" "),
				onclick: () => this.newEvent(day, true),
			},
				el("button", {
					type: "button",
					class: "cal-daynum",
					"aria-label": day.toLocaleDateString([], { weekday: "long", day: "numeric", month: "long" }),
					onclick: event => { event.stopPropagation(); this.goTo(day, "day"); },
				}, day.getDate() === 1 ? day.toLocaleDateString([], { day: "numeric", month: "short" }) : String(day.getDate())),
				shown.map(occurrence => this._chip(occurrence, day)),
				items.length > shown.length ? el("button", {
					type: "button",
					class: "cal-more",
					onclick: event => { event.stopPropagation(); this.goTo(day, "day"); },
				}, `+${items.length - shown.length} more`) : null));
		}
		return grid;
	}

	_timeGrid(start, days, occurrences) {
		const now = new Date();
		const today = toYMD(now);
		const dayList = Array.from({ length: days }, (_, i) => addDays(start, i));
		const columns = `var(--gutter) repeat(${days}, minmax(0, 1fr))`;

		const head = el("div", { class: "cal-grid-head", style: { gridTemplateColumns: columns } }, el("div"));
		const allDayRow = el("div", { class: "cal-allday", style: { gridTemplateColumns: columns } }, el("div", { class: "cal-gutter-label" }, "all-day"));
		const body = el("div", { class: "cal-grid-body", style: { gridTemplateColumns: columns } });
		body.append(el("div", { class: "cal-hours" }, Array.from({ length: 24 }, (_, hour) => el("div", { class: "cal-hour" }, hour ? el("span", {}, formatHour(hour)) : null))));

		for (const day of dayList) {
			const isToday = toYMD(day) === today;
			head.append(el("button", {
				type: "button",
				class: "cal-dayhead" + (isToday ? " today" : ""),
				onclick: () => this.goTo(day, "day"),
			}, el("span", {}, WEEKDAY_NAMES[day.getDay()]), el("strong", {}, String(day.getDate()))));

			const items = this._onDay(occurrences, day);
			const isBlock = occurrence => occurrence.allDay || occurrence.end - occurrence.start >= DAY_MS;
			allDayRow.append(el("div", { class: "cal-allday-cell", onclick: () => this.newEvent(day, true) },
				items.filter(isBlock).map(occurrence => this._chip(occurrence, day))));

			const nextDay = addDays(day, 1);
			const segments = layoutDay(items.filter(occurrence => !isBlock(occurrence)).map(occurrence => {
				const startMin = occurrence.start <= day ? 0 : occurrence.start.getHours() * 60 + occurrence.start.getMinutes();
				const endMin = occurrence.end >= nextDay ? 1440 : occurrence.end.getHours() * 60 + occurrence.end.getMinutes();
				// Give short entries enough height to be readable and clickable.
				return { occurrence, startMin, endMin: Math.max(endMin, Math.min(startMin + 25, 1440)) };
			}));
			const column = el("div", {
				class: "cal-daycol" + (isToday ? " today" : ""),
				onclick: event => {
					const y = event.clientY - column.getBoundingClientRect().top;
					const minutes = Math.max(0, Math.min(23 * 60, Math.floor(y / HOUR_HEIGHT * 2) * 30));
					this.newEvent(new Date(day.getFullYear(), day.getMonth(), day.getDate(), 0, minutes));
				},
			}, segments.map(segment => this._block(segment)));
			if (isToday) {
				column.append(el("div", { class: "cal-now", style: { top: `${(now.getHours() * 60 + now.getMinutes()) / 1440 * 100}%` } }));
			}
			body.append(column);
		}
		return el("div", { class: "cal-grid" }, head, allDayRow, el("div", { class: "cal-grid-scroll" }, body));
	}

	/* A positioned block in a week/day column. */
	_block({ occurrence, startMin, endMin, col, cols }) {
		const style = {
			top: `${startMin / 1440 * 100}%`,
			height: `${(endMin - startMin) / 1440 * 100}%`,
			left: `${col / cols * 100}%`,
			width: `${100 / cols}%`,
		};
		const range = `${formatTime(occurrence.start)} – ${formatTime(occurrence.end)}`;
		if (occurrence.entry) return this._entry(occurrence, "cal-block", `${occurrence.title} · ${formatTime(occurrence.start)}`, style);
		// Under 45 minutes there is only room for one line.
		const short = endMin - startMin < 45;
		const dataset = { color: occurrence.color, ...(occurrence.priority ? { priority: occurrence.priority } : {}) };
		if (occurrence.isTask) {
			return el("div", {
				role: "button",
				tabIndex: 0,
				class: "cal-block task" + (short ? " short" : "") + (occurrence.done ? " complete" : "") + (occurrence.committed ? " committed" : " suggested"),
				style,
				dataset,
				title: this._itemTooltip(occurrence, range),
				onclick: event => { event.stopPropagation(); this.editEvent(occurrence); },
				onkeydown: event => {
					if (event.target === event.currentTarget && (event.key === "Enter" || event.key === " ")) {
						event.preventDefault();
						this.editEvent(occurrence);
					}
				},
			},
				this._taskCheckbox(occurrence),
				short
					? [el("strong", {}, occurrence.title), el("span", {}, formatTime(occurrence.start))]
					: el("div", { class: "cal-block-text" }, el("strong", {}, occurrence.title), el("span", {}, range)),
				this._linkBadge(occurrence),
				this._prioDot(occurrence.priority));
		}
		return el("button", {
			type: "button",
			class: "cal-block" + (short ? " short" : "") + (occurrence.committed ? " committed" : " suggested"),
			style,
			dataset,
			title: this._itemTooltip(occurrence, range),
			onclick: event => { event.stopPropagation(); this.editEvent(occurrence); },
		}, el("strong", {}, occurrence.title), el("span", {}, short ? formatTime(occurrence.start) : range), this._linkBadge(occurrence), this._prioDot(occurrence.priority));
	}

	toggleTask(occurrence) {
		const { event, key, start, end, done } = occurrence;
		const updated = setTaskDone(event, key, !done, start, end);
		this.store.upsert(updated);
		this._syncTaskDoneToNote(updated, !done);
		if (done && updated.status === "committed" && !updated.allDay) settleSchedule([updated.id]);
	}

	/* ---------- Event / Task dialog ---------- */

	newEvent(start, allDay = false) {
		const end = allDay ? start : new Date(start.getTime() + 60 * 60 * 1000);
		this._openDialog(null, { type: "event", title: "", description: "", color: this._randomColor(), priority: "", allDay, repeat: null }, start, end);
	}

	newTask(start, allDay = true) {
		const dayStart = allDay ? startOfDay(start) : start;
		const end = allDay ? dayStart : new Date(dayStart.getTime() + 60 * 60 * 1000);
		this._openDialog(null, { type: "task", title: "", description: "", color: this._randomColor(), priority: "", allDay, repeat: null, done: false }, dayStart, end);
	}

	/* Open the event/task dialog pre-filled to create a calendar item linked to a note or checklist entry. */
	newLinkedItem(link, { type = "task", title = "", priority = "", color = null, done = false, allDay = true, start = startOfDay(new Date()) } = {}) {
		const startDate = allDay ? startOfDay(start) : start;
		const endDate = allDay ? startDate : new Date(startDate.getTime() + 60 * 60 * 1000);
		const chosenColor = (color && EVENT_COLORS.includes(color) ? color : null) || this._randomColor();
		this._openDialog(null, {
			type,
			title,
			description: "",
			color: chosenColor,
			priority: normalizePriority(priority),
			allDay,
			repeat: null,
			done: !!done,
			link,
		}, startDate, endDate);
	}

	/* Open an existing calendar event/task in the dialog by id (used by linked chips in Notes/Pomodoro). */
	editEventById(id) {
		const event = this.store.get(id);
		if (!event) return;
		const today = startOfDay(new Date());
		const { start, end } = eventBounds(event);
		const startDay = startOfDay(start);
		const targetDay = isMovingTask(event)
			? nextAllowedDate(startDay < today ? today : startDay, normalizeAllowedDays(event.allowedDays))
			: startDay;
		const rangeStart = startDay < targetDay ? startDay : targetDay;
		const rangeEnd = addDays(startDay > targetDay ? startDay : targetDay, 2);
		const found = expandEvents([event], rangeStart, rangeEnd, today)[0];
		if (found) {
			this.editEvent(found);
		} else {
			this.editEvent({ event, start, end, key: toYMD(start), done: !!event.done, rolledOver: false });
		}
	}

	editEvent(occurrence) {
		const { event, start, end, key, done, rolledOver } = occurrence;
		// For an all-day event the stored end is its last day, while occurrence.end is the midnight after it.
		this._openDialog({ event, key, start, end, done: !!done, rolledOver: !!rolledOver }, event, start, event.allDay ? addDays(end, -1) : end);
	}

	_field(id) {
		return document.getElementById(`event-${id}`);
	}

	_populateLinkNotes() {
		const select = this._field("link-select");
		if (!select) return;
		const notes = typeof notebook !== "undefined" && notebook.store
			? notebook.store.items.filter(note => !note.archived).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
			: [];
		const labelsByKey = new Map();
		const counts = new Map();
		for (const note of notes) {
			const seen = new Set();
			for (const raw of note.labels || []) {
				const label = String(raw).trim();
				const key = label.toLowerCase();
				if (!key || seen.has(key)) continue;
				seen.add(key);
				if (!labelsByKey.has(key)) labelsByKey.set(key, label);
				counts.set(key, (counts.get(key) || 0) + 1);
			}
		}
		const labels = [...labelsByKey.values()].sort((a, b) => a.localeCompare(b));
		if (this.dialogLinkLabel && !labelsByKey.has(this.dialogLinkLabel.toLowerCase())) {
			this.dialogLinkLabel = null;
		}
		const labelRow = this._field("link-labels");
		if (labelRow) {
			if (labels.length) {
				const colors = labelColorMap(notes);
				const activeKey = this.dialogLinkLabel ? this.dialogLinkLabel.toLowerCase() : null;
				labelRow.hidden = false;
				labelRow.replaceChildren(
					el("button", {
						type: "button",
						class: "chip small label-chip",
						"aria-pressed": String(activeKey === null),
						onclick: () => { this.dialogLinkLabel = null; this._populateLinkNotes(); },
					}, "All", el("span", { class: "chip-count" }, String(notes.length))),
					...labels.map(label => {
						const key = label.toLowerCase();
						const selected = activeKey === key;
						return el("button", {
							type: "button",
							class: "chip small label-chip",
							dataset: { labelColor: colors.get(key) || "default" },
							"aria-pressed": String(selected),
							onclick: () => {
								this.dialogLinkLabel = selected ? null : label;
								this._populateLinkNotes();
							},
						}, el("span", { class: "label-dot" }), label, el("span", { class: "chip-count" }, String(counts.get(key) || 0)));
					}),
				);
			} else {
				labelRow.hidden = true;
				labelRow.replaceChildren();
			}
		}
		const activeKey = this.dialogLinkLabel ? this.dialogLinkLabel.toLowerCase() : null;
		const filtered = activeKey
			? notes.filter(note => (note.labels || []).some(l => String(l).trim().toLowerCase() === activeKey))
			: notes;
		select.replaceChildren(
			el("option", { value: "" }, "None"),
			...filtered.map(note => el("option", { value: note.id }, noteHeading(note))),
		);
		select.value = "";
	}

	_syncLinkUI() {
		const bar = this._field("link-bar");
		const picker = this._field("link-picker");
		if (!bar || !picker) return;
		if (this.dialogLink) {
			const info = this._resolveLink(this.dialogLink);
			const label = this._field("link-label");
			label.classList.toggle("missing", !!info.missing);
			label.replaceChildren(icon("notes", 14), el("span", {}, info.label));
			this._field("link-open").hidden = !!info.missing;
			bar.hidden = false;
			picker.hidden = true;
		} else {
			bar.hidden = true;
			const select = this._field("link-select");
			if (select) select.value = "";
			picker.hidden = typeof notebook === "undefined" || !notebook.store || !notebook.store.items.some(note => !note.archived);
		}
	}

	_openDialog(editing, event, start, end) {
		this.editing = editing;
		this.dialogType = event.type === "task" ? "task" : "event";
		this.dialogColor = EVENT_COLORS.includes(event.color) ? event.color : this._fallbackColor(event.id);
		this.dialogPriority = normalizePriority(event.priority);
		this.dialogLink = calendarLinkOf(event);
		this.dialogLinkLabel = null;
		this.dialogMoving = isMovingTask(event);
		const allowed = normalizeAllowedDays(event.allowedDays);
		this.dialogAllowedDays = new Set(allowed || [0, 1, 2, 3, 4, 5, 6]);
		const win = normalizeTimeWindow(event.window);
		const winStart = this._field("window-start");
		const winEnd = this._field("window-end");
		if (winStart) winStart.value = win ? win.start : "";
		if (winEnd) winEnd.value = win ? win.end : "";
		this._populateLinkNotes();
		this._field("title").value = event.title || "";
		this._field("done").checked = editing ? !!editing.done : !!event.done;
		this._field("allday").checked = !!event.allDay;
		this._field("status").value = event.status === "committed" ? "committed" : "";
		this._field("start-date").value = toYMD(start);
		this._field("end-date").value = toYMD(end);
		// An all-day item still gets sensible times in case "All day" is switched off.
		this._field("start-time").value = event.allDay ? "09:00" : toHM(start);
		this._field("end-time").value = event.allDay ? "10:00" : toHM(end);
		this._field("repeat").value = (event.repeat && event.repeat.freq) || "";
		this._field("until").value = (event.repeat && event.repeat.until) || "";
		this._field("description").value = event.description || "";
		this._field("delete").hidden = !editing;
		const scope = this._field("scope");
		scope.hidden = !(editing && editing.event.repeat);
		scope.querySelector('input[value="this"]').checked = true;
		const rescheduled = this._field("rescheduled");
		if (editing && editing.rolledOver) {
			const original = parseLocal(editing.key).toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" });
			rescheduled.textContent = `Rescheduled from ${original} (not yet completed).`;
			rescheduled.hidden = false;
		} else {
			rescheduled.hidden = true;
		}
		this._field("error").hidden = true;
		this.previousStart = this._readStart();
		this._syncDialog();
		this.dialog.showModal();
		this._field("title").focus();
	}

	_readStart() {
		return parseLocal(`${this._field("start-date").value}T${this._field("start-time").value || "00:00"}`);
	}

	_scope() {
		return this.dialog.querySelector('input[name="event-scope"]:checked').value;
	}

	/* Show only the fields that apply to the current choices. */
	_syncDialog() {
		const isTask = this.dialogType === "task";
		const allDay = this._field("allday").checked;
		const single = !this._field("scope").hidden && this._scope() === "this";
		document.querySelectorAll("#event-type button").forEach(button => {
			button.setAttribute("aria-pressed", String(button.dataset.type === this.dialogType));
		});
		this._field("done-field").hidden = !(isTask && this.editing && (!this.editing.event.repeat || single));
		const modeRow = this._field("task-mode-row");
		if (modeRow) modeRow.hidden = !isTask;
		const modeButtons = document.querySelectorAll("#event-task-mode button");
		const activeMode = this.dialogMoving ? "moving" : "fixed";
		(modeButtons.length ? modeButtons : (this._field("task-mode")?.children || [])).forEach(button => {
			if (button && button.dataset) button.setAttribute("aria-pressed", String(button.dataset.mode === activeMode));
		});
		const modeHint = this._field("task-mode-hint");
		if (modeHint) modeHint.textContent = this.dialogMoving ? "Rolls forward day by day until completed" : "Stays on its scheduled date";
		const movingBox = this._field("moving-options");
		if (movingBox) movingBox.hidden = !(isTask && this.dialogMoving);
		const dayButtons = document.querySelectorAll("#event-allowed-days button");
		(dayButtons.length ? dayButtons : (this._field("allowed-days")?.children || [])).forEach(button => {
			if (button && button.dataset) button.setAttribute("aria-pressed", String(this.dialogAllowedDays.has(Number(button.dataset.day))));
		});
		this._field("start-time").hidden = allDay;
		this._field("end-time").hidden = allDay;
		this._field("end-field").hidden = isTask && allDay;
		this._field("start-label").textContent = isTask && allDay ? "Date" : "Starts";
		// Changing one occurrence of a series can't change how the series repeats.
		this._field("repeat").closest(".field-row").hidden = single;
		this._field("until-field").hidden = !this._field("repeat").value;
		const noun = isTask ? "task" : "event";
		this._field("scope-legend").textContent = `This is a repeating ${noun}. Apply to`;
		this._field("scope-this").textContent = `This ${noun} only`;
		this._field("scope-all").textContent = `All ${noun}s in the series`;
		document.querySelectorAll("#event-priority button").forEach(button => {
			button.setAttribute("aria-pressed", String(button.dataset.priority === this.dialogPriority));
		});
		document.querySelectorAll("#event-colors button").forEach(button => {
			button.setAttribute("aria-pressed", String(button.dataset.color === this.dialogColor));
		});
		this._syncLinkUI();
	}

	_bindDialog() {
		this._field("priority").replaceChildren(...NOTE_PRIORITIES.map(priority => el("button", {
			type: "button",
			dataset: { priority },
			"aria-pressed": "false",
			onclick: () => { this.dialogPriority = priority; this._syncDialog(); },
		}, priority ? el("span", { class: "prio-dot" }) : null, CAL_PRIORITY_LABELS[priority])));
		this._field("colors").replaceChildren(...EVENT_COLORS.map(color => el("button", {
			type: "button",
			class: "swatch",
			dataset: { color },
			title: color[0].toUpperCase() + color.slice(1),
			"aria-label": color,
			onclick: () => { this.dialogColor = color; this._syncDialog(); },
		})));
		document.querySelectorAll("#event-type button").forEach(button => {
			button.addEventListener("click", () => {
				this.dialogType = button.dataset.type;
				if (this.dialogType === "task" && this._field("allday").checked) {
					this._field("end-date").value = this._field("start-date").value;
				}
				this._syncDialog();
			});
		});
		const modeButtons = document.querySelectorAll("#event-task-mode button");
		(modeButtons.length ? modeButtons : (this._field("task-mode")?.children || [])).forEach(button => {
			if (button && button.addEventListener) {
				button.addEventListener("click", () => {
					this.dialogMoving = button.dataset.mode === "moving";
					this._syncDialog();
				});
			}
		});
		const daysContainer = this._field("allowed-days");
		if (daysContainer) {
			daysContainer.replaceChildren(...WEEKDAY_NAMES.map((name, day) => el("button", {
				type: "button",
				class: "day-pill",
				dataset: { day: String(day) },
				"aria-label": WEEKDAY_FULL_NAMES[day],
				"aria-pressed": "true",
				onclick: () => {
					if (this.dialogAllowedDays.has(day)) this.dialogAllowedDays.delete(day);
					else this.dialogAllowedDays.add(day);
					this._syncDialog();
				},
			}, name)));
		}
		this._field("allday").addEventListener("change", () => {
			if (!this._field("allday").checked && this.dialogType === "task") {
				this._field("end-date").value = this._field("start-date").value;
			}
			this._syncDialog();
		});
		this._field("repeat").addEventListener("change", () => this._syncDialog());
		this._field("scope").addEventListener("change", () => this._syncDialog());
		// Moving the start keeps the event's length, as in Google Calendar.
		for (const id of ["start-date", "start-time"]) {
			this._field(id).addEventListener("change", () => {
				const start = this._readStart();
				const end = parseLocal(`${this._field("end-date").value}T${this._field("end-time").value || "00:00"}`);
				const previous = this.previousStart;
				if (previous && ![start, end, previous].some(date => Number.isNaN(date.getTime()))) {
					const moved = new Date(end.getTime() + (start - previous));
					this._field("end-date").value = toYMD(moved);
					this._field("end-time").value = toHM(moved);
				}
				this.previousStart = start;
			});
		}
		const linkSelect = this._field("link-select");
		if (linkSelect) {
			linkSelect.addEventListener("change", () => {
				this.dialogLink = linkSelect.value ? { noteId: linkSelect.value } : null;
				this._syncLinkUI();
			});
		}
		const linkRemove = this._field("link-remove");
		if (linkRemove) {
			linkRemove.addEventListener("click", () => {
				this.dialogLink = null;
				this.dialogLinkLabel = null;
				this._populateLinkNotes();
				this._syncLinkUI();
			});
		}
		const linkOpen = this._field("link-open");
		if (linkOpen) {
			linkOpen.addEventListener("click", () => {
				if (!this.dialogLink || typeof notebook === "undefined") return;
				const link = { ...this.dialogLink };
				this.dialog.close();
				notebook.show(link.noteId, link.itemId || null);
			});
		}
		this._field("cancel").addEventListener("click", () => this.dialog.close());
		this._field("delete").addEventListener("click", () => this._delete());
		this._field("form").addEventListener("submit", event => {
			event.preventDefault();
			this._save();
		});
		this.dialog.addEventListener("click", event => { if (event.target === this.dialog) this.dialog.close(); });
	}

	_showError(message) {
		const error = this._field("error");
		error.textContent = message;
		error.hidden = false;
	}

	/* The dialog's fields as event/task properties, or null (with a message shown) when they are invalid. */
	_readForm() {
		const type = this.dialogType === "task" ? "task" : "event";
		const allDay = this._field("allday").checked;
		const startDate = this._field("start-date").value;
		const endDate = type === "task" && allDay ? startDate : this._field("end-date").value;
		const startTime = this._field("start-time").value;
		const endTime = this._field("end-time").value;
		if (!startDate || !endDate || (!allDay && (!startTime || !endTime))) {
			this._showError("Enter a start and an end.");
			return null;
		}
		const start = allDay ? startDate : `${startDate}T${startTime}`;
		const end = allDay ? endDate : `${endDate}T${endTime}`;
		if (allDay ? end < start : end <= start) {
			this._showError("The end must be after the start.");
			return null;
		}
		const freq = this._field("repeat").value;
		const until = this._field("until").value;
		if (freq && until && until < startDate) {
			this._showError("“Until” must be on or after the start date.");
			return null;
		}
		const moving = type === "task" && this.dialogMoving;
		let allowedDays = null;
		let window = null;
		if (moving) {
			if (this.dialogAllowedDays.size === 0) {
				this._showError("Choose at least one possible day for a moving task.");
				return null;
			}
			allowedDays = normalizeAllowedDays([...this.dialogAllowedDays]);
			const winStart = (this._field("window-start")?.value || "").trim();
			const winEnd = (this._field("window-end")?.value || "").trim();
			if ((winStart && !winEnd) || (!winStart && winEnd)) {
				this._showError("Enter both a start and end time for the time window, or leave both blank.");
				return null;
			}
			if (winStart && winEnd) {
				window = normalizeTimeWindow({ start: winStart, end: winEnd });
				if (!window) {
					this._showError("The time window end must be after its start.");
					return null;
				}
				if (!allDay && (startDate !== endDate || startTime < window.start || endTime > window.end)) {
					this._showError("The task's scheduled time must fit inside its time window.");
					return null;
				}
			}
		}
		return {
			type,
			title: this._field("title").value.trim(),
			description: this._field("description").value.trim(),
			color: this.dialogColor,
			priority: normalizePriority(this.dialogPriority),
			allDay,
			start,
			end,
			status: this._field("status").value === "committed" ? "committed" : "suggested",
			repeat: freq ? { freq, until: until || null } : null,
			done: this._field("done").checked,
			moving,
			allowedDays,
			window,
			link: this.dialogLink ? { ...this.dialogLink } : null,
		};
	}

	_save() {
		const form = this._readForm();
		if (!form) return;
		const { done, ...base } = form;
		const isTask = form.type === "task";
		const editing = this.editing;
		const cleanTaskFields = item => {
			if (!normalizePriority(item.priority)) delete item.priority;
			if (!calendarLinkOf(item)) delete item.link;
			if (item.type !== "task") {
				delete item.done;
				delete item.completed;
				delete item.moving;
				delete item.allowedDays;
				delete item.window;
			} else {
				if (item.moving === true) {
					const normDays = normalizeAllowedDays(item.allowedDays);
					if (normDays) item.allowedDays = normDays;
					else delete item.allowedDays;
					const normWin = normalizeTimeWindow(item.window);
					if (normWin) item.window = normWin;
					else delete item.window;
				} else {
					delete item.moving;
					delete item.allowedDays;
					delete item.window;
				}
				if (item.repeat) {
					delete item.done;
					if (!Array.isArray(item.completed)) item.completed = [];
				} else {
					delete item.completed;
					delete item.moves;
				}
			}
			return item;
		};
		// The items this save writes; the last one is the item as edited.
		let changes;
		if (!editing) {
			changes = [cleanTaskFields({ id: crypto.randomUUID(), ...base, exdates: [], ...(isTask && !base.repeat ? { done } : {}) })];
		} else if (!editing.event.repeat) {
			const next = { ...editing.event, ...base };
			if (isTask) {
				if (base.repeat) next.completed = done ? [toYMD(parseLocal(base.start))] : [];
				else next.done = done;
			}
			changes = [cleanTaskFields(next)];
		} else if (this._scope() === "this") {
			// Take this occurrence out of the series and save the edited copy as its own item.
			const parent = {
				...editing.event,
				exdates: [...(editing.event.exdates || []), editing.key],
			};
			if (parent.completed) parent.completed = parent.completed.filter(key => key !== editing.key);
			if (parent.moves && editing.key in parent.moves) {
				const moves = { ...parent.moves };
				delete moves[editing.key];
				if (Object.keys(moves).length) parent.moves = moves;
				else delete parent.moves;
			}
			changes = [
				parent,
				cleanTaskFields({ id: crypto.randomUUID(), ...base, repeat: null, exdates: [], ...(isTask ? { done } : {}) }),
			];
		} else {
			const next = { ...editing.event, ...base, ...this._seriesDates(editing, base) };
			if (isTask && !base.repeat) next.done = editing.done;
			changes = [cleanTaskFields(next)];
		}
		// Only one committed task can hold a time: refuse rather than silently make this one suggested.
		const edited = changes[changes.length - 1];
		const others = this.store.items.filter(event => !changes.some(change => change.id === event.id));
		const clash = resolveSchedule([...others, ...changes, ...notebook.calendarEntries()], [edited.id]).demoted[0];
		if (clash) {
			const when = clash.at.toLocaleString([], { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
			this._showError(`This overlaps the committed task “${taskTitle(clash.blocker)}” on ${when}. Choose another time, or save it as suggested.`);
			return;
		}
		this.store.upsert(...changes);
		if (edited.type === "task" && !edited.repeat && calendarLinkOf(edited)?.itemId) {
			this._syncTaskDoneToNote(edited, !!edited.done);
		}
		this.dialog.close();
		settleSchedule([edited.id]);
	}

	/*
	 * The dialog shows the dates of the occurrence that was clicked. When the change applies to the
	 * whole series, move the series by however far that occurrence was moved instead of restarting it there.
	 */
	_seriesDates(editing, form) {
		if (!form.repeat) return { exdates: [], moves: undefined, ...(form.type === "task" ? { completed: undefined } : {}) };
		const prevFreq = editing.event.repeat && editing.event.repeat.freq;
		const shift = daysBetween(editing.start, parseLocal(form.start));
		const span = daysBetween(parseLocal(form.start), parseLocal(form.end));
		const seriesStart = addDays(startOfDay(parseLocal(editing.event.start)), shift);
		const format = (date, source) => form.allDay ? toYMD(date) : `${toYMD(date)}T${source.split("T")[1]}`;
		if (prevFreq !== form.repeat.freq) {
			return {
				start: format(seriesStart, form.start),
				end: format(addDays(seriesStart, span), form.end),
				exdates: [],
				moves: undefined,
				...(form.type === "task" ? { completed: [] } : {}),
			};
		}
		const shiftDate = date => toYMD(addDays(parseLocal(date), shift));
		let moves = editing.event.moves;
		if (moves && (shift !== 0 || !!editing.event.allDay !== form.allDay)) {
			if (!!editing.event.allDay !== form.allDay) {
				moves = undefined;
			} else {
				const shifted = {};
				for (const [key, value] of Object.entries(moves)) {
					const moved = addDays(parseLocal(value), shift);
					shifted[shiftDate(key)] = form.allDay ? toYMD(moved) : toLocalISO(moved);
				}
				moves = shifted;
			}
		}
		return {
			start: format(seriesStart, form.start),
			end: format(addDays(seriesStart, span), form.end),
			exdates: (editing.event.exdates || []).map(shiftDate),
			moves,
			...(form.type === "task" ? { completed: (editing.event.completed || []).map(shiftDate) } : {}),
		};
	}

	_delete() {
		const editing = this.editing;
		if (!editing) return;
		if (editing.event.repeat && this._scope() === "this") {
			this.store.upsert({ ...editing.event, exdates: [...(editing.event.exdates || []), editing.key] });
		} else {
			this.store.remove(editing.event.id);
		}
		this.dialog.close();
	}
}

const calendarView = new CalendarView().init();
globalThis.calendarView = calendarView;

const taskTitle = task => task.title || "(No title)";

/*
 * Apply the suggested/committed rules (settleTasks in tasks-core.js) after the tasks
 * `changedIds` were saved: suggested tasks under a committed one are moved or taken off the
 * calendar, and a committed task that overlaps another committed one becomes suggested.
 * Says what it did in a toast.
 */
function settleSchedule(changedIds) {
	if (!changedIds.length) return;
	const store = calendarView.store;
	const result = settleTasks(store.items, notebook.store.items, changedIds);
	if (!result.demoted.length && !result.moved.length) return;

	// settleTasks hands back the same object for anything it left alone.
	const before = new Set([...store.items, ...notebook.store.items]);
	const kept = new Set(result.events.map(event => event.id));
	const changedEvents = result.events.filter(event => !before.has(event));
	const changedNotes = result.notes.filter(note => !before.has(note));
	const removed = store.items.filter(event => !kept.has(event.id)).map(event => event.id);
	if (changedEvents.length) store.upsert(...changedEvents);
	removed.forEach(id => store.remove(id));
	if (changedNotes.length) notebook.store.upsert(...changedNotes);

	const time = date => date.toLocaleString([], { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
	const lines = result.demoted.map(({ task, blocker }) =>
		`“${taskTitle(task)}” overlaps the committed task “${taskTitle(blocker)}”, so it was kept as suggested.`);
	if (result.moved.length > 3) {
		const gone = result.moved.filter(move => !move.to).length;
		lines.push(`${result.moved.length - gone} suggested tasks were moved to make room for a committed task` + (gone ? `, and ${gone} taken off the calendar.` : "."));
	} else {
		for (const move of result.moved) {
			lines.push(move.to
				? `“${taskTitle(move.task)}” was moved to ${time(move.to)} to make room for a committed task.`
				: `“${taskTitle(move.task)}” was taken off the calendar on ${move.from.toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" })}: no free time left that day.`);
		}
	}
	toast(lines);
}
