/*
 * Notes: Keep-style cards. Each note is
 *   { id, type: "plain" | "list" | "markdown", title, text, items: [{ id, text, done }],
 *     color, labels: [..], pinned, archived?, createdAt, updatedAt }
 * A note is plain text, a checklist or Markdown, and can be switched between them (see noteKind
 * for notes stored as "text", from before Markdown notes were their own kind). A whole note, or a
 * single checklist entry, can be linked to one or more real calendar events or tasks stored in
 * calendar.js (`link: { noteId, itemId? }`).
 * Synced to the backend when signed in (see sync.js), stored in localStorage otherwise.
 *
 * Pinned notes appear in a section at the top, followed by a divider and the remaining notes.
 */

/*
 * Before the to-do list and diary became notes they were stored on their own
 * (/api/storage/todolist and /api/storage/notes, or localStorage when signed out).
 * Reads whatever is there so it can be carried into the default notes; throws when
 * signed in and the server can't be reached, so the import is retried later.
 */
async function loadLegacyPomodoroData() {
	const local = key => {
		try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
	};
	const remote = async (name, field) => {
		const response = await fetch(`${window.APP_CONFIG.BACKEND_API_URL}/api/storage/${name}`, { credentials: "include" });
		if (!response.ok) throw new Error(`GET /api/storage/${name} failed: ${response.status}`);
		return (await response.json())[field];
	};
	let list = local("todolist");
	if (list && !Array.isArray(list)) list = list.list;   // oldest format: { list, completedList }
	let text = local("notes");
	if (window.minuetAuth.user) {
		const [remoteList, remoteText] = await Promise.all([remote("todolist", "list"), remote("notes", "content")]);
		if (Array.isArray(remoteList) && remoteList.length) list = remoteList;
		if (remoteText) text = remoteText;
	}
	const items = legacyTodoItems(list, () => crypto.randomUUID());
	return { items, text: typeof text === "string" ? text : "" };
}

const NOTE_COLORS = ["default", "red", "orange", "yellow", "green", "teal", "blue", "purple"];
const PRIORITY_LABELS = { "": "None", low: "Low", medium: "Medium", high: "High" };

// Material Design icon outlines (24x24).
const ICONS = {
	pin: "M16 9V4h1c.55 0 1-.45 1-1s-.45-1-1-1H7c-.55 0-1 .45-1 1s.45 1 1 1h1v5c0 1.66-1.34 3-3 3v2h5.97v7l1 1 1-1v-7H19v-2c-1.66 0-3-1.34-3-3z",
	calendar: "M19 3h-1V1h-2v2H8V1H6v2H5c-1.11 0-2 .9-2 2v14c0 1.1.89 2 2 2h14c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2zm0 16H5V8h14v11z",
	more: "M12 8c1.1 0 2-.9 2-2s-.9-2-2-2-2 .9-2 2 .9 2 2 2zm0 2c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2zm0 6c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2z",
	checklist: "M19 3H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2zm-9 14l-5-5 1.41-1.41L10 14.17l7.59-7.59L19 8l-9 9z",
	label: "M17.63 5.84C17.27 5.33 16.67 5 16 5L5 5.01C3.9 5.01 3 5.9 3 7v10c0 1.1.9 1.99 2 1.99L16 19c.67 0 1.27-.33 1.63-.84L22 12l-4.37-6.16z",
	palette: "M12 3c-4.97 0-9 4.03-9 9s4.03 9 9 9c.83 0 1.5-.67 1.5-1.5 0-.39-.15-.74-.39-1.01-.23-.26-.38-.61-.38-.99 0-.83.67-1.5 1.5-1.5H16c2.76 0 5-2.24 5-5 0-4.42-4.03-8-9-8zm-5.5 9c-.83 0-1.5-.67-1.5-1.5S5.67 9 6.5 9 8 9.67 8 10.5 7.33 12 6.5 12zm3-4C8.67 8 8 7.33 8 6.5S8.67 5 9.5 5s1.5.67 1.5 1.5S10.33 8 9.5 8zm5 0c-.83 0-1.5-.67-1.5-1.5S13.67 5 14.5 5s1.5.67 1.5 1.5S15.33 8 14.5 8zm3 4c-.83 0-1.5-.67-1.5-1.5S16.67 9 17.5 9s1.5.67 1.5 1.5-.67 1.5-1.5 1.5z",
	flag: "M14.4 6L14 4H5v17h2v-7h5.6l.4 2h7V6h-5.6z",
	close: "M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z",
	add: "M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z",
	notes: "M14 2H6c-1.1 0-2 .9-2 2v16c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V8l-6-6zm2 16H8v-2h8v2zm0-4H8v-2h8v2zm-3-5V3.5L18.5 9H13z",
	markdown: "M20.56 18H3.44C2.65 18 2 17.37 2 16.59V7.41C2 6.63 2.65 6 3.44 6h17.12c.79 0 1.44.63 1.44 1.41v9.18c0 .78-.65 1.41-1.44 1.41zM6.81 15.19v-3.66l1.92 2.35 1.92-2.35v3.66h1.93V8.81h-1.93l-1.92 2.35-1.92-2.35H4.89v6.38h1.92zM19.69 12h-1.92V8.81h-1.92V12h-1.93l2.89 3.28L19.69 12z",
	search: "M15.5 14h-.79l-.28-.27A6.47 6.47 0 0 0 16 9.5 6.5 6.5 0 1 0 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z",
	archive: "M20.54 5.23l-1.39-1.68C18.88 3.21 18.47 3 18 3H6c-.47 0-.88.21-1.16.55L3.46 5.23C3.17 5.57 3 6.02 3 6.5V19c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2V6.5c0-.48-.17-.93-.46-1.27zM12 17.5L6.5 12H10v-2h4v2h3.5L12 17.5zM5.12 5l.81-1h12l.94 1H5.12z",
	unarchive: "M20.54 5.23l-1.39-1.68C18.88 3.21 18.47 3 18 3H6c-.47 0-.88.21-1.16.55L3.46 5.23C3.17 5.57 3 6.02 3 6.5V19c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2V6.5c0-.48-.17-.93-.46-1.27zM12 9.5l5.5 5.5H14v2h-4v-2H6.5L12 9.5zM5.12 5l.81-1h12l.94 1H5.12z",
	drag: "M11 18c0 1.1-.9 2-2 2s-2-.9-2-2 .9-2 2-2 2 .9 2 2zm-2-8c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2zm0-6c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2zm6 4c1.1 0 2-.9 2-2s-.9-2-2-2-2 .9-2 2 .9 2 2 2zm0 2c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2zm0 6c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2z",
	toTop: "M8 11h3v10h2V11h3l-4-4-4 4zM4 3v2h16V3H4z",
	cloudDone: "M19.35 10.04C18.67 6.59 15.64 4 12 4 9.11 4 6.6 5.64 5.35 8.04 2.34 8.36 0 10.91 0 14c0 3.31 2.69 6 6 6h13c2.76 0 5-2.24 5-5 0-2.64-2.05-4.78-4.65-4.96zM10 17l-3.5-3.5 1.41-1.41L10 14.17 15.18 9l1.41 1.41L10 17z",
	cloudOff: "M19.35 10.04C18.67 6.59 15.64 4 12 4c-1.48 0-2.85.43-4.01 1.17l1.46 1.46C10.21 6.23 11.08 6 12 6c3.04 0 5.5 2.46 5.5 5.5v.5H19c1.66 0 3 1.34 3 3 0 1.13-.64 2.11-1.56 2.62l1.45 1.45C23.16 18.16 24 16.68 24 15c0-2.64-2.05-4.78-4.65-4.96zM3 5.27l2.75 2.74C2.56 8.15 0 10.77 0 14c0 3.31 2.69 6 6 6h11.73l2 2L21 20.73 4.27 4 3 5.27zM7.73 10l8 8H6c-2.21 0-4-1.79-4-4s1.79-4 4-4h1.73z",
	cloudSync: "M19.35 10.04C18.67 6.59 15.64 4 12 4 9.11 4 6.6 5.64 5.35 8.04 2.34 8.36 0 10.91 0 14c0 3.31 2.69 6 6 6h13c2.76 0 5-2.24 5-5 0-2.64-2.05-4.78-4.65-4.96zM14 13v4h-4v-4H7l5-5 5 5h-3z",
	sync: "M12 4V1L8 5l4 4V6c3.31 0 6 2.69 6 6 0 1.01-.25 1.97-.7 2.8l1.46 1.46C19.54 15.03 20 13.57 20 12c0-4.42-3.58-8-8-8zm0 14c-3.31 0-6-2.69-6-6 0-1.01.25-1.97.7-2.8L5.24 7.74C4.46 8.97 4 10.43 4 12c0 4.42 3.58 8 8 8v3l4-4-4-4v3z",
	splitLR: "M3 5v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2zm8 14H5V5h6v14zm2 0V5h6v14h-6z",
	splitTB: "M3 5v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2zm16 6H5V5h14v6zm0 8H5v-6h14v6z",
	swap: "M6.99 11L3 15l3.99 4v-3H14v-2H6.99v-3zM21 9l-3.99-4v3H10v2h7.01v3L21 9z",
};

function icon(name, size = 18) {
	const span = document.createElement("span");
	span.className = "icon";
	span.innerHTML = `<svg viewBox="0 0 24 24" width="${size}" height="${size}" aria-hidden="true"><path fill="currentColor" d="${ICONS[name]}"/></svg>`;
	return span;
}

/* "2026-11-17" or "2026-11-17T15:00" as a short readable date. */
function formatDue(due) {
	const date = parseLocal(due);
	const options = { weekday: "short", day: "numeric", month: "short" };
	if (date.getFullYear() !== new Date().getFullYear()) options.year = "numeric";
	if (due.includes("T")) Object.assign(options, { hour: "numeric", minute: "2-digit" });
	return date.toLocaleString([], options);
}

// The linking and calendar helpers (linkedEventsFor, noteColorToEventColor, ...) live in tasks-core.js.

function getCalendarView() {
	return typeof globalThis !== "undefined" ? globalThis.calendarView : null;
}

function calendarEvents() {
	const cal = getCalendarView();
	return cal && cal.store && Array.isArray(cal.store.items) ? cal.store.items : [];
}

/* When a calendar event/task (or legacy due entry) occurs, in a few words: "Tue, Nov 17, 3:00 PM · weekly · committed". */
function taskSummary(source) {
	const when = source && (source.start || source.due);
	if (!when) return "";
	const parts = [formatDue(when)];
	if (source.repeat && source.repeat.freq) parts.push(source.repeat.freq);
	if (source.status === "committed") parts.push("committed");
	return parts.join(" · ");
}

function noteMatches(note, query) {
	const haystack = [note.title, note.text, ...(note.items || []).map(item => item.text), ...(note.labels || [])]
		.join("\n").toLowerCase();
	return query.toLowerCase().split(/\s+/).filter(Boolean).every(word => haystack.includes(word));
}

function parseLabels(text) {
	const labels = [];
	for (const raw of text.split(",")) {
		const label = raw.trim().slice(0, 40);
		if (label && !labels.some(existing => existing.toLowerCase() === label.toLowerCase())) labels.push(label);
	}
	return labels;
}

function labelSegmentAt(value, cursor) {
	const prevComma = cursor > 0 ? value.lastIndexOf(",", cursor - 1) : -1;
	const segStart = prevComma + 1;
	const nextComma = value.indexOf(",", cursor);
	const segEnd = nextComma === -1 ? value.length : nextComma;
	const segment = value.slice(segStart, segEnd);
	const leadingSpaces = segment.length - segment.trimStart().length;
	const tokenStart = segStart + leadingSpaces;
	if (cursor < tokenStart) return null;
	if (value.slice(cursor, segEnd).trim()) return null;
	const query = value.slice(tokenStart, cursor);
	const used = new Set(
		parseLabels(value.slice(0, segStart) + "," + value.slice(segEnd))
			.map(label => label.toLowerCase()),
	);
	return { segStart, segEnd, tokenStart, tokenEnd: cursor, query, used };
}

/*
 * Decide what pressing Tab in the labels input should do when the label menu is closed:
 * - { type: "menu", items, tokenStart, tokenEnd, addSpace } on double-Tab (lists matching/available labels)
 * - { type: "complete", value, cursor, tab } on single-Tab prefix completion
 * - { type: "arm", tab } on first Tab in an empty segment when existing labels exist
 * - null when Tab should fall through to normal focus movement
 */
function labelTabAction(value, cursor, labels, prevTab = null) {
	if (prevTab && prevTab.value === value && prevTab.cursor === cursor && prevTab.matches.length) {
		return {
			type: "menu",
			items: prevTab.matches,
			tokenStart: prevTab.tokenStart,
			tokenEnd: prevTab.tokenEnd,
			addSpace: prevTab.addSpace,
		};
	}

	const seg = labelSegmentAt(value, cursor);
	if (!seg) return null;

	const available = labels.filter(label => !seg.used.has(label.toLowerCase()));
	if (!available.length) return null;

	if (!seg.query) {
		return {
			type: "arm",
			tab: {
				value,
				cursor,
				tokenStart: seg.tokenStart,
				tokenEnd: seg.tokenEnd,
				addSpace: seg.segStart > 0 && seg.tokenStart === seg.segStart,
				matches: available,
			},
		};
	}

	const lower = seg.query.toLowerCase();
	const matches = available.filter(label => label.toLowerCase().startsWith(lower));
	if (!matches.length) return null;
	// Already an exact existing label (same casing): let Tab move focus instead of mutating it.
	if (matches.some(label => label === seg.query)) return null;

	const replacement = matches[0];
	const nextValue = value.slice(0, seg.tokenStart) + replacement + value.slice(cursor);
	const nextEnd = seg.tokenStart + replacement.length;
	return {
		type: "complete",
		value: nextValue,
		cursor: nextEnd,
		tab: matches.length > 1
			? { value: nextValue, cursor: nextEnd, tokenStart: seg.tokenStart, tokenEnd: nextEnd, addSpace: false, matches }
			: null,
	};
}

/*
 * What kind of note this is: "plain", "list" or "markdown". Notes from before Markdown notes were
 * their own kind (and those an assistant creates) are stored as "text": they show as Markdown if
 * they use it, as they always have, and as plain text otherwise. Saving one stores its kind.
 */
function noteKind(note) {
	if (note.type === "list" || note.type === "markdown" || note.type === "plain") return note.type;
	return typeof hasMarkdown === "function" && hasMarkdown(note.text || "") ? "markdown" : "plain";
}

const KIND_LABELS = { plain: "Turn into a plain note", list: "Turn into a checklist", markdown: "Turn into a Markdown note" };
const KIND_ICONS = { plain: "notes", list: "checklist", markdown: "markdown" };
const TEXT_PLACEHOLDERS = { plain: "Take a note...", markdown: "Write in Markdown: **bold**, # heading, - list" };

/* The "- [ ] ", "- [x] ", "- " or "1. " at the start of a line, with the checkbox's mark. */
const LIST_LINE = /^(?:[-*+]|\d+[.)])\s+(?:\[([ xX])\]\s+)?/;

function isBlankNote(note) {
	return !note.title.trim() && !note.text.trim() && !(note.items || []).some(item => item.text.trim());
}

function isDesktopShortcuts() {
	if (typeof window !== "undefined" && typeof window.isDesktopShortcutsEnabled === "function") {
		return window.isDesktopShortcutsEnabled();
	}
	if (typeof navigator !== "undefined" && /Android/i.test(navigator.userAgent || "")) return false;
	if (typeof matchMedia === "function") {
		const touchOnly = matchMedia("(hover: none) and (pointer: coarse)");
		if (touchOnly && touchOnly.matches) return false;
	}
	return true;
}

function isVimModeActive() {
	if (!isDesktopShortcuts()) return false;
	if (typeof window !== "undefined" && typeof window.isShortcutModeActive === "function") {
		return window.isShortcutModeActive();
	}
	return false;
}

function isEditableNoteTarget(target) {
	if (typeof window !== "undefined" && typeof window.isEditableElement === "function") return window.isEditableElement(target);
	if (!target || typeof target !== "object") return false;
	if (target.isContentEditable) return true;
	const tag = (target.tagName || "").toUpperCase();
	if (tag === "TEXTAREA" || tag === "SELECT") return true;
	if (tag === "INPUT") {
		const type = (target.type || "text").toLowerCase();
		return !["button", "submit", "reset", "checkbox", "radio"].includes(type);
	}
	if (typeof target.closest === "function" && target.closest(".cm-editor")) return true;
	return false;
}

/* Normalise Alt/Option shortcut keys across Linux, Windows, and macOS (where Option+letter alters event.key). */
function altShortcutKey(event) {
	const code = event.code || "";
	if (/^Key[A-Z]$/.test(code)) return code.slice(3).toLowerCase();
	if (code === "BracketLeft") return "[";
	if (code === "BracketRight") return "]";
	if (code === "PageUp") return "pageup";
	if (code === "PageDown") return "pagedown";
	return (event.key || "").toLowerCase();
}

class Notebook {
	constructor() {
		this.grid = document.getElementById("notes-grid");
		this.labelRow = document.getElementById("notes-labels");
		this.search = document.getElementById("notes-search");
		this.viewToggle = document.getElementById("notes-view");
		this.syncStatus = document.getElementById("notes-sync-status");
		this.syncNowBtn = document.getElementById("notes-sync-now");
		this.composer = document.querySelector(".note-composer");
		this.dialog = document.getElementById("note-dialog");
		this.switcherDialog = document.getElementById("note-switcher-dialog");
		this.switcherInput = document.getElementById("note-switcher-input");
		this.switcherList = document.getElementById("note-switcher-list");
		this.labelPickerDialog = document.getElementById("label-picker-dialog");
		this.labelPickerInput = document.getElementById("label-picker-input");
		this.labelPickerList = document.getElementById("label-picker-list");
		this.archived = false;   // false for active notes, true for archived notes
		this.label = null;   // label filter, or null for every label
		this.draft = null;   // the note open in the editor
		this._openedLabels = [];
		this._labelTab = null;
		this._labelMenu = null;
		this._switcherItems = [];
		this._switcherIndex = 0;
		this._labelPickerItems = [];
		this._labelPickerIndex = 0;
		this._syncingNow = false;
		this.vimMode = "normal";   // "normal" | "insert" when Vim shortcut mode is active inside a note
		this._vimChord = "";
		this._vimChordTimer = null;
		this._vimItemId = null;
		this.unsaved = [];   // { isBusy, flush } for editors holding text not yet in the store (the diary box)
		this.store = new SyncedList({
			endpoint: "/api/storage/notebook",
			field: "notes",
			localKey: "notebook",
			onChange: () => this.render(),
			onLoad: () => this._ensureDefaultNotes(),
			isBusy: () => this.unsaved.some(editor => editor.isBusy()),
			flushPending: () => this.unsaved.forEach(editor => editor.flush()),
		});
	}

	init() {
		document.getElementById("notes-search-icon").append(icon("search", 18));
		this.search.addEventListener("input", () => this.render());
		this.search.addEventListener("keydown", event => {
			if (event.isComposing) return;
			if (event.key === "Escape") {
				event.preventDefault();
				if (this.search.value) {
					this.search.value = "";
					this.render();
				} else if (typeof this.search.blur === "function") {
					this.search.blur();
				}
			} else if (event.key === "Enter") {
				const first = this.orderedVisibleNotes()[0];
				if (first) {
					event.preventDefault();
					this.open(first.id);
				}
			} else if (event.key === "ArrowDown") {
				const cards = this._cardElements();
				if (cards.length) {
					event.preventDefault();
					cards[0].focus();
				}
			}
		});
		if (this.viewToggle) {
			this.viewToggle.addEventListener("click", event => {
				const button = event.target.closest("[data-notes-view]");
				if (button) this.setView(button.dataset.notesView === "archived");
			});
		}
		if (this.syncStatus) {
			this.syncStatus.addEventListener("click", () => {
				if (!this.store.doc.signedIn) {
					if (typeof toggleSigninMenu === "function") toggleSigninMenu();
					else if (typeof toast === "function") toast(["Sign in from the top bar to sync notes with the cloud."]);
					return;
				}
				this._triggerManualSync();
			});
		}
		if (this.syncNowBtn) {
			this.syncNowBtn.addEventListener("click", () => this._triggerManualSync());
		}
		document.getElementById("notes-new-text").addEventListener("click", () => this.create("plain"));
		document.getElementById("notes-new-list").append(icon("checklist", 20));
		document.getElementById("notes-new-list").addEventListener("click", () => this.create("list"));
		document.getElementById("notes-new-markdown").append(icon("markdown", 20));
		document.getElementById("notes-new-markdown").addEventListener("click", () => this.create("markdown"));
		this._bindEditor();
		this._bindSwitcher();
		this._bindLabelPicker();
		this._bindShortcuts();
		// Code colouring arrives after the first draw; show it once it has.
		document.addEventListener("minuet:markdown-ready", () => {
			this.render();
			this._renderPreview(true);
		});
		document.addEventListener("minuet:sync", () => {
			this._renderSyncIndicators();
			if (!this.draft || this.store.doc.status !== "synced") return;
			const edited = this._part("edited");
			if (edited && edited.textContent === "Saved offline · will sync") edited.textContent = "Saved";
		});
		document.addEventListener("minuet:auth", () => this._renderSyncIndicators());
		document.addEventListener("minuet:view", () => this._clearVimChord());
		document.addEventListener("minuet:shortcut-mode", () => {
			this._clearVimChord();
			if (this.draft) {
				if (isVimModeActive()) this._setVimMode("normal");
				else this._renderVimBadge();
			}
		});
		document.addEventListener("minuet:calendar", () => {
			this.render();
			if (this.draft) {
				this._renderCalendarLinks();
				if (this.draft.type === "list") {
					const active = typeof document !== "undefined" ? document.activeElement : null;
					const inItems = active && typeof active.closest === "function" && active.closest("#note-items");
					if (!inItems) this._renderItems();
				}
			}
		});
		this.store.init();
		this.render();
		this._renderSyncIndicators();
		this._loadCodeEditor();
		return this;
	}

	/*
	 * The note text is typed in a code editor (src/editor/) that shows headings at their sizes. It
	 * loads in the background once the page is idle; a note opened before then uses the plain text box.
	 */
	_loadCodeEditor() {
		if (typeof loadNoteEditor !== "function") return;
		const load = () => loadNoteEditor().then(({ createEditor }) => {
			this.code = createEditor(this._part("code"), {
				placeholder: TEXT_PLACEHOLDERS.markdown,
				onChange: value => this._textChanged(value),
				onShortcut: kind => this._format(kind),
			});
			this.code.scroller.addEventListener("scroll", () => this._followScroll(this.code.scroller));
		}, error => console.error("Could not load the note editor; using the plain text box.", error));
		if ("requestIdleCallback" in window) requestIdleCallback(load, { timeout: 3000 });
		else setTimeout(load, 500);
	}

	/* Whichever of the two is typing the note text: the code editor (Markdown notes), or the plain text box. */
	get _text() {
		return this.useCode ? this.code : this.textBox;
	}

	/* The stored default note, or a fresh one if it hasn't been created yet. */
	defaultNote(id) {
		return this.store.get(id) || newDefaultNote(id);
	}

	/* Create the default notes if this account/device doesn't have them yet, bringing over the old to-do list and diary. */
	async _ensureDefaultNotes() {
		const run = this.ensureRun = (this.ensureRun || 0) + 1;
		const missing = () => [TODO_NOTE_ID, DIARY_NOTE_ID].filter(id => !this.store.get(id));
		// Signed in but the notebook hasn't synced with the server yet: don't create defaults over notes we can't see.
		if (!missing().length || (this.store.doc.signedIn && this.store.doc.online !== true)) return;
		let legacy;
		try {
			legacy = await loadLegacyPomodoroData();
		} catch (error) {
			console.error(error);
			return;
		}
		if (run !== this.ensureRun) return;   // signed in or out meanwhile; that load runs its own check
		const created = missing().map(id => ({ ...newDefaultNote(id), ...(id === TODO_NOTE_ID ? { items: legacy.items } : { text: legacy.text }) }));
		if (created.length) this.store.upsert(...created);
	}

	scopedNotes(archived = this.archived) {
		return this.store.items.filter(note => !!note.archived === archived);
	}

	labelsOf(notes = this.store.items) {
		const labels = new Map();
		for (const note of notes) {
			for (const label of note.labels || []) if (!labels.has(label.toLowerCase())) labels.set(label.toLowerCase(), label);
		}
		return [...labels.values()].sort((a, b) => a.localeCompare(b));
	}

	get labels() {
		return this.labelsOf(this.store.items);
	}

	/* Existing labels from other notes plus the ones this note opened with, so autosaving a half-typed label doesn't offer it back. */
	_existingLabels() {
		const others = this.store.items.filter(note => !this.draft || note.id !== this.draft.id);
		const notes = this._openedLabels.length ? [...others, { labels: this._openedLabels }] : others;
		return this.labelsOf(notes);
	}

	labelColors(extra) {
		return labelColorMap(extra ? [...this.store.items, extra] : this.store.items);
	}

	noteColor(note, colors = this.labelColors(note)) {
		return effectiveNoteColor(note, colors);
	}

	labelCounts(notes = this.scopedNotes()) {
		const counts = new Map();
		for (const note of notes) {
			const seen = new Set();
			for (const label of note.labels || []) {
				const key = label.toLowerCase();
				if (seen.has(key)) continue;
				seen.add(key);
				counts.set(key, (counts.get(key) || 0) + 1);
			}
		}
		return counts;
	}

	setView(archived) {
		const next = !!archived;
		if (this.archived === next) return;
		this.archived = next;
		this.render();
	}

	visibleNotes() {
		const query = this.search.value.trim();
		let notes = this.scopedNotes();
		if (query) notes = notes.filter(note => noteMatches(note, query));
		if (this.label) notes = notes.filter(note => (note.labels || []).some(label => label.toLowerCase() === this.label.toLowerCase()));
		return [...notes].sort((a, b) => (priorityRank(b) - priorityRank(a)) || ((b.updatedAt || 0) - (a.updatedAt || 0)));
	}

	/* Visible notes in the exact visual order drawn on the page (pinned section first, then others). */
	orderedVisibleNotes() {
		const notes = this.visibleNotes();
		if (this.archived) return notes;
		return [...notes.filter(note => note.pinned), ...notes.filter(note => !note.pinned)];
	}

	/* ---------- Cloud sync indicators ---------- */

	_formatSyncTime(timestamp) {
		if (!timestamp) return "";
		if (typeof formatSyncTime === "function") return formatSyncTime(timestamp);
		return new Date(timestamp).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
	}

	_formatSyncTimeFull(timestamp) {
		if (!timestamp) return "";
		if (typeof formatSyncTimeFull === "function") return formatSyncTimeFull(timestamp);
		return new Date(timestamp).toLocaleString();
	}

	/* True when this specific note's stored copy matches the last server-confirmed snapshot. */
	_isNoteConfirmedInCloud(noteId) {
		const doc = this.store.doc;
		if (!doc || !doc.signedIn || !Array.isArray(doc.base)) return false;
		const stored = this.store.get(noteId);
		if (!stored) return false;
		const baseNote = doc.base.find(item => item.id === noteId);
		return !!baseNote && JSON.stringify(stored) === JSON.stringify(baseNote);
	}

	/* Compute icon, label, state, and tooltip for either the notebook toolbar or an open note draft. */
	_syncStateInfo(draft = null) {
		const doc = this.store.doc || {};
		const syncedAt = doc.lastSyncedAt || null;
		const shortTime = this._formatSyncTime(syncedAt);
		const fullTime = this._formatSyncTimeFull(syncedAt);
		if (!doc.signedIn) {
			return {
				state: "local",
				iconName: "cloudOff",
				text: "Local storage only",
				title: "Saved only in this browser's local storage. Sign in to sync with the cloud.",
			};
		}
		if (draft) {
			const normalized = this._normalized(draft);
			const blank = isBlankNote(normalized) && !isDefaultNote(draft);
			const dirty = !blank && JSON.stringify(normalized) !== this.lastSaved;
			if (doc.pending > 0 || this._syncingNow) {
				return {
					state: "syncing",
					iconName: "cloudSync",
					text: "Syncing to cloud…",
					title: fullTime ? `Syncing changes to the cloud… Last cloud sync: ${fullTime}` : "Syncing changes to the cloud…",
				};
			}
			if (dirty) {
				if (doc.online === false) {
					return {
						state: "pending",
						iconName: "cloudOff",
						text: shortTime ? `Not synced · last ${shortTime}` : "Not synced · local only",
						title: fullTime
							? `Edits are only in local storage and will sync when online. Last cloud sync: ${fullTime}.`
							: "Edits are only in local storage and will sync when online.",
					};
				}
				return {
					state: "syncing",
					iconName: "cloudSync",
					text: shortTime ? `Unsaved edits · synced ${shortTime}` : "Unsaved edits…",
					title: "Edits will autosave and sync to the cloud shortly. Press Ctrl+S or click to sync now.",
				};
			}
			if (this.draftIsNew && !this.store.get(draft.id)) {
				return {
					state: doc.online === false ? "offline" : "synced",
					iconName: doc.online === false ? "cloudOff" : "cloudDone",
					text: shortTime ? `Not saved yet · synced ${shortTime}` : "Not saved yet",
					title: "Start typing to save and sync this note to the cloud.",
				};
			}
			const confirmed = this._isNoteConfirmedInCloud(draft.id);
			if (!confirmed) {
				return {
					state: "pending",
					iconName: "cloudOff",
					text: shortTime ? `Saved locally · last sync ${shortTime}` : "Saved locally · not synced",
					title: fullTime
						? `This note has local changes not yet confirmed in the cloud. Last cloud sync: ${fullTime}. Click to retry sync.`
						: "This note has local changes not yet confirmed in the cloud. Click to retry sync.",
				};
			}
			if (doc.online === false) {
				return {
					state: "offline",
					iconName: "cloudOff",
					text: shortTime ? `Offline · Cloud synced ${shortTime}` : "Offline · cached",
					title: fullTime
						? `Offline. This note was last confirmed in the cloud at ${fullTime}. Click to retry sync.`
						: "Offline — showing cached note. Click to retry sync.",
				};
			}
			if (doc.status === "syncing") {
				return {
					state: "syncing",
					iconName: "cloudSync",
					text: shortTime ? `Checking cloud · ${shortTime}` : "Checking cloud…",
					title: fullTime ? `Checking cloud sync… Last cloud sync: ${fullTime}` : "Checking cloud sync…",
				};
			}
			return {
				state: "synced",
				iconName: "cloudDone",
				text: shortTime ? `Cloud synced ${shortTime}` : "Cloud synced",
				title: fullTime
					? `Confirmed in the cloud at ${fullTime}. Click to sync now (Ctrl+S).`
					: "Confirmed in the cloud. Click to sync now (Ctrl+S).",
			};
		}
		if (doc.status === "syncing") {
			return {
				state: "syncing",
				iconName: "cloudSync",
				text: "Syncing to cloud…",
				title: fullTime ? `Syncing notes with the cloud… Last cloud sync: ${fullTime}` : "Syncing notes with the cloud…",
			};
		}
		if (doc.status === "pending") {
			return {
				state: "pending",
				iconName: "cloudOff",
				text: shortTime ? `Pending sync · last ${shortTime}` : "Pending cloud sync",
				title: fullTime
					? `Some changes are in local storage waiting to sync. Last cloud sync: ${fullTime}. Click to sync now.`
					: "Some changes are in local storage waiting to sync. Click to sync now.",
			};
		}
		if (doc.status === "offline") {
			return {
				state: "offline",
				iconName: "cloudOff",
				text: shortTime ? `Offline · Cloud synced ${shortTime}` : "Offline · cached",
				title: fullTime
					? `Offline. Notes last confirmed in the cloud at ${fullTime}. Click to retry sync.`
					: "Offline — showing cached notes. Click to retry sync.",
			};
		}
		return {
			state: "synced",
			iconName: "cloudDone",
			text: shortTime ? `Cloud synced ${shortTime}` : "Cloud synced",
			title: fullTime
				? `Notes confirmed in the cloud at ${fullTime}. Click to sync now.`
				: "Notes confirmed in the cloud. Click to sync now.",
		};
	}

	_applySyncPill(button, info) {
		if (!button) return;
		button.dataset.sync = info.state;
		button.title = info.title;
		button.setAttribute("aria-label", info.text);
		button.replaceChildren(icon(info.iconName, 14), el("span", {}, info.text));
	}

	_applySyncTrigger(button, size = 14) {
		if (!button) return;
		const doc = this.store.doc || {};
		const signedIn = !!doc.signedIn;
		const syncing = this._syncingNow || doc.pending > 0 || doc.status === "syncing";
		button.hidden = !signedIn;
		button.disabled = syncing;
		button.dataset.syncing = syncing ? "true" : "false";
		button.replaceChildren(icon("sync", size), el("span", {}, syncing ? "Syncing…" : "Sync"));
	}

	_renderSyncIndicators() {
		if (this.syncStatus) this._applySyncPill(this.syncStatus, this._syncStateInfo(null));
		if (this.syncNowBtn) this._applySyncTrigger(this.syncNowBtn, 14);
		const noteSync = this._part("sync-status");
		if (noteSync && this.draft) this._applySyncPill(noteSync, this._syncStateInfo(this.draft));
		const noteSyncNow = this._part("sync-now");
		if (noteSyncNow && this.draft) this._applySyncTrigger(noteSyncNow, 13);
	}

	async _triggerManualSync() {
		if (!this.store.doc.signedIn) {
			if (typeof toggleSigninMenu === "function") toggleSigninMenu();
			else if (typeof toast === "function") toast(["Sign in from the top bar to sync notes with the cloud."]);
			return;
		}
		if (this.draft) {
			return this._syncNowFromEditor();
		}
		this._syncingNow = true;
		this._renderSyncIndicators();
		try {
			if (typeof this.store.doc.settle === "function") await this.store.doc.settle();
			if (typeof syncNow === "function") await syncNow();
			else if (typeof this.store.doc.refresh === "function") await this.store.doc.refresh();
		} finally {
			this._syncingNow = false;
			this._renderSyncIndicators();
		}
	}

	async _syncNowFromEditor() {
		if (!this.draft) return;
		this._autosave();
		if (!this.store.doc.signedIn) {
			this._renderSyncIndicators();
			if (typeof toast === "function") toast(["Saved locally. Sign in from the top bar to sync with the cloud."]);
			return;
		}
		this._syncingNow = true;
		this._renderSyncIndicators();
		try {
			if (this.store.doc.saving) await this.store.doc.saving;
			if (typeof this.store.doc.refresh === "function") await this.store.doc.refresh();
		} finally {
			this._syncingNow = false;
			this._renderSyncIndicators();
		}
	}

	/* Archive or unarchive one note. Archiving unpins it and takes it off the calendar while archived. */
	setArchived(id, archived, { announce = true } = {}) {
		const note = this.store.get(id);
		if (!note || (archived && isDefaultNote(note))) return;
		const wasPinned = !!note.pinned;
		const next = { ...note };
		if (archived) {
			next.archived = true;
			next.pinned = false;
		} else {
			delete next.archived;
		}
		const saving = this.store.upsert(next);
		if (!archived) {
			const taskIds = this.calendarEntries([next]).map(task => task.id);
			if (taskIds.length) settleSchedule(taskIds);
		}
		if (announce) this._announceArchive(id, archived, wasPinned);
		return saving;
	}

	_announceArchive(id, archived, wasPinned) {
		if (typeof toast !== "function") return;
		toast([archived ? "Note archived." : "Note unarchived."], {
			action: {
				label: "Undo",
				onClick: () => {
					const current = this.store.get(id);
					if (!current) return;
					const restored = { ...current };
					if (archived) {
						delete restored.archived;
						if (wasPinned) restored.pinned = true;
					} else {
						restored.archived = true;
						restored.pinned = false;
					}
					this.store.upsert(restored);
					if (this.draft && this.draft.id === id) {
						if (restored.archived) {
							this.draft.archived = true;
							this.draft.pinned = false;
						} else {
							delete this.draft.archived;
							if (wasPinned) this.draft.pinned = true;
						}
						this.lastSaved = JSON.stringify(this._normalized(this.draft));
						this._renderDraft();
					}
					if (archived) {
						const taskIds = this.calendarEntries([restored]).map(task => task.id);
						if (taskIds.length) settleSchedule(taskIds);
					}
				},
			},
		});
	}

	/* Tick or untick one entry of a checklist note, syncing any linked non-repeating calendar tasks. */
	toggleItem(noteId, itemId) {
		const note = this.store.get(noteId);
		if (!note) return;
		let nextDone = null;
		const items = (note.items || []).map(item => {
			if (item.id !== itemId) return item;
			nextDone = !item.done;
			return { ...item, done: nextDone };
		});
		const extra = nextDone && note.current === itemId ? { current: null } : {};
		const saving = this.store.upsert({ ...note, items, ...extra });
		const cal = getCalendarView();
		if (nextDone !== null && cal && typeof cal.syncChecklistItemDone === "function") {
			cal.syncChecklistItemDone(noteId, itemId, nextDone);
		}
		return saving;
	}

	/* Keep an open note editor draft's checklist completion states in sync when changed from the calendar. */
	syncDraftFromStore(noteId) {
		if (!this.draft || this.draft.id !== noteId) return;
		const stored = this.store.get(noteId);
		if (!stored || stored.type !== "list") return;
		const doneById = new Map((stored.items || []).map(item => [item.id, !!item.done]));
		let changed = false;
		for (const item of this.draft.items || []) {
			if (doneById.has(item.id) && !!item.done !== doneById.get(item.id)) {
				item.done = doneById.get(item.id);
				changed = true;
			}
		}
		if (changed) {
			this.lastSaved = JSON.stringify(this._normalized(this.draft));
			this._renderItems();
		}
	}

	/* Everything the notes put on the calendar via legacy fields (empty once migrated). */
	calendarEntries(notes = this.store.items) {
		return noteTasks(notes);
	}

	/* ---------- Grid ---------- */

	render() {
		// The Pomodoro page's to-do list and diary, and the calendar's entries, are drawn from the notes.
		document.dispatchEvent(new CustomEvent("minuet:notes"));
		if (!this.grid) return;
		const archivedCount = this.scopedNotes(true).length;
		if (this.viewToggle) {
			const activeBtn = this.viewToggle.querySelector('[data-notes-view="active"]');
			const archiveBtn = this.viewToggle.querySelector('[data-notes-view="archived"]');
			if (activeBtn) activeBtn.setAttribute("aria-pressed", String(!this.archived));
			if (archiveBtn) {
				archiveBtn.setAttribute("aria-pressed", String(this.archived));
				archiveBtn.replaceChildren(icon("archive", 16), "Archive",
					archivedCount ? el("span", { class: "chip-count" }, String(archivedCount)) : null);
			}
		}
		if (this.composer) this.composer.hidden = this.archived;
		const searchPlaceholder = this.archived ? "Search archived notes" : "Search notes";
		this.search.placeholder = searchPlaceholder;
		this.search.setAttribute("aria-label", searchPlaceholder);

		const searching = !!this.search.value.trim();
		const scoped = this.scopedNotes();
		const labels = this.labelsOf(scoped);
		const colors = this.labelColors();
		const counts = this.labelCounts(scoped);
		if (this.label && !labels.some(label => label.toLowerCase() === this.label.toLowerCase())) this.label = null;
		this.labelRow.replaceChildren(...(labels.length ? [null, ...labels] : []).map(label => {
			if (label === null) {
				return el("button", {
					type: "button",
					class: "chip label-chip",
					"aria-pressed": String(this.label === null),
					onclick: () => { this.label = null; this.render(); },
				}, "All labels", el("span", { class: "chip-count" }, String(scoped.length)));
			}
			const key = label.toLowerCase();
			const color = colors.get(key) || "default";
			const count = counts.get(key) || 0;
			return el("button", {
				type: "button",
				class: "chip label-chip",
				dataset: { labelColor: color },
				"aria-pressed": String(label === this.label),
				onclick: () => { this.label = label; this.render(); },
			}, el("span", { class: "label-dot" }), label, el("span", { class: "chip-count" }, String(count)));
		}));

		const notes = this.visibleNotes();
		if (!notes.length) {
			let message = this.archived ? "Archived notes appear here." : "Notes you add appear here.";
			if (searching) message = this.archived ? "No archived notes match your search." : "No notes match your search.";
			else if (this.label) message = `No ${this.archived ? "archived " : ""}notes labelled “${this.label}”.`;
			this.grid.replaceChildren(el("p", { class: "empty-state" }, message));
			return;
		}
		if (this.archived) {
			this.grid.replaceChildren(el("div", { class: "notes-grid" }, notes.map(note => this._card(note, colors))));
			return;
		}
		const pinned = notes.filter(note => note.pinned);
		const unpinned = notes.filter(note => !note.pinned);
		const sections = [];
		if (pinned.length) {
			sections.push(el("div", { class: "notes-section-label" }, "Pinned"));
			sections.push(el("div", { class: "notes-grid" }, pinned.map(note => this._card(note, colors))));
		}
		if (pinned.length && unpinned.length) {
			sections.push(el("div", { class: "notes-divider", role: "separator" }, el("span", {}, "Others")));
		}
		if (unpinned.length) {
			sections.push(el("div", { class: "notes-grid" }, unpinned.map(note => this._card(note, colors))));
		}
		this.grid.replaceChildren(...sections);
	}

	_priorityChip(priority) {
		const prio = normalizePriority(priority);
		if (!prio) return null;
		return el("span", { class: "chip small priority-chip", dataset: { priority: prio } },
			el("span", { class: "prio-dot" }), PRIORITY_LABELS[prio]);
	}

	_labelChip(label, colors) {
		const color = colors.get(label.toLowerCase()) || "default";
		return el("span", { class: "chip small label-tag", dataset: { labelColor: color } },
			el("span", { class: "label-dot" }), label);
	}

	_card(note, colors = this.labelColors()) {
		const open = () => this.open(note.id);
		const prio = normalizePriority(note.priority);
		const card = el("article", {
			class: "note-card",
			dataset: {
				noteId: note.id,
				color: effectiveNoteColor(note, colors),
				...(prio ? { priority: prio } : {}),
				...(note.archived ? { archived: "true" } : {}),
			},
			tabIndex: 0,
			onclick: open,
			onkeydown: event => { if (event.key === "Enter" && event.target === card) open(); },
		});
		const actions = [];
		if (!isDefaultNote(note)) {
			const archiveLabel = note.archived ? "Unarchive note" : "Archive note";
			actions.push(el("button", {
				type: "button",
				class: "note-action note-archive",
				title: archiveLabel,
				"aria-label": archiveLabel,
				onclick: event => { event.stopPropagation(); this.setArchived(note.id, !note.archived); },
			}, icon(note.archived ? "unarchive" : "archive")));
		}
		if (!note.archived) {
			const pinLabel = note.pinned ? "Unpin note" : "Pin note";
			actions.push(el("button", {
				type: "button",
				class: "note-pin",
				"aria-pressed": String(!!note.pinned),
				title: pinLabel,
				"aria-label": pinLabel,
				onclick: event => { event.stopPropagation(); this.store.upsert({ ...note, pinned: !note.pinned }); },
			}, icon("pin")));
		}
		if (actions.length) card.append(el("div", { class: "note-card-actions" }, actions));
		if (note.title) card.append(el("h4", { class: "note-card-title" }, note.title));
		const kind = noteKind(note);
		if (kind === "list") {
			const open = (note.items || []).filter(item => !item.done);
			const doneCount = (note.items || []).length - open.length;
			const shown = open.slice(0, 8);
			if (shown.length) {
				const events = calendarEvents();
				card.append(el("ul", { class: "note-card-items" }, shown.map(item => {
					const linked = linkedEventsFor(events, note.id, item.id);
					const summary = linked.length
						? taskSummary(linked[0]) + (linked.length > 1 ? ` +${linked.length - 1}` : "")
						: (item.calendar && item.due ? taskSummary(item) : "");
					return el("li", {},
						el("input", {
							type: "checkbox",
							"aria-label": item.text,
							onclick: event => event.stopPropagation(),
							onchange: () => this.toggleItem(note.id, item.id),
						}),
						el("span", {}, item.text,
							summary ? el("small", { class: "note-due" }, icon("calendar", 12), summary) : null));
				})));
			}
			const more = [];
			if (open.length > shown.length) more.push(`${open.length - shown.length} more`);
			if (doneCount) more.push(`${doneCount} ticked`);
			if (more.length) card.append(el("p", { class: "note-card-more" }, "+ " + more.join(", ")));
		} else if (note.text) {
			// Long notes are cut short on the card; the editor shows the whole note.
			const long = note.text.split("\n").length > 14 || note.text.length > 900;
			const text = el("div", { class: "note-card-text " + (kind === "markdown" ? "md" : "plain") + (long ? " long" : "") });
			if (kind === "markdown") text.append(renderMarkdown(note.text));
			else text.textContent = note.text;
			// Links open in a new tab rather than opening the note.
			text.querySelectorAll("a").forEach(link => link.addEventListener("click", event => event.stopPropagation()));
			card.append(text);
			if (long) card.append(el("p", { class: "note-card-more" }, "Open to read the whole note"));
		}
		const chips = [];
		const prioChip = this._priorityChip(prio);
		if (prioChip) chips.push(prioChip);
		const noteLinks = linkedEventsFor(calendarEvents(), note.id);
		for (const ev of noteLinks) {
			const label = ev.title && ev.title !== noteHeading(note) ? `${ev.title} · ${taskSummary(ev)}` : taskSummary(ev);
			chips.push(el("button", {
				type: "button",
				class: "chip small note-cal-chip",
				title: "Edit linked calendar item",
				onclick: event => {
					event.stopPropagation();
					const cal = getCalendarView();
					if (cal && typeof cal.editEventById === "function") cal.editEventById(ev.id);
				},
			}, icon("calendar", 12), label));
		}
		if (!noteLinks.length && note.calendar && note.due) chips.push(el("span", { class: "chip small" }, icon("calendar", 12), taskSummary(note)));
		chips.push(...(note.labels || []).map(label => this._labelChip(label, colors)));
		if (chips.length) card.append(el("div", { class: "note-card-labels" }, chips));
		return card;
	}

	/* ---------- Editor ---------- */

	create(type) {
		const labels = this.label ? [this.label] : [];
		const items = type === "list" ? [{ id: crypto.randomUUID(), text: "", done: false }] : [];
		this._edit({ id: crypto.randomUUID(), type, title: "", text: "", items, color: "default", labels, pinned: false, createdAt: Date.now() }, true);
	}

	open(id, { insert = false } = {}) {
		const note = this.store.get(id);
		if (note) this._edit(structuredClone(note), false, { insert });
	}

	/* Switch to the Notes page and open a note there (used by the calendar). */
	show(id, itemId = null) {
		const note = this.store.get(id);
		if (note && !!note.archived !== this.archived) this.setView(!!note.archived);
		location.hash = "#/notes";
		this.open(id);
		if (itemId) {
			const row = this._part("items")?.querySelector?.(`.note-item[data-item-id="${itemId}"]`);
			if (row) {
				row.classList.add("linked-highlight");
				setTimeout(() => row.classList.remove("linked-highlight"), 2500);
			}
			this._focusItem(itemId);
		}
	}

	_part(id) {
		return document.getElementById(`note-${id}`);
	}

	_edit(note, isNew, { insert = false } = {}) {
		this.draft = { text: "", items: [], labels: [], color: "default", priority: "", ...note };
		this.draft.labels = Array.isArray(this.draft.labels) ? this.draft.labels : [];
		this._openedLabels = [...this.draft.labels];
		this._labelTab = null;
		this._closeLabelMenu();
		this._clearVimChord();
		this._vimItemId = null;
		this.draft.priority = normalizePriority(this.draft.priority);
		this.draft.type = noteKind(this.draft);
		this.draftIsNew = isNew;
		this._previewText = null;
		this._pickTextEditor();
		clearTimeout(this.autosaveTimer);
		// What's in the store for this note (the same as opened, until an autosave).
		this.openedAs = this.lastSaved = JSON.stringify(this._normalized(this.draft));
		this._part("title").value = this.draft.title || "";
		this._part("labels").value = this.draft.labels.join(", ");
		for (const panel of ["menu", "panel-colors", "panel-priority", "panel-labels"]) this._part(panel).hidden = true;
		this._part("edited").textContent = this.draft.updatedAt
			? "Edited " + new Date(this.draft.updatedAt).toLocaleString([], { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" })
			: "";
		// A note that already uses formatting opens showing it; new and plain notes open for typing.
		this.previewing = !isNew && this.draft.type === "markdown" && hasMarkdown(this.draft.text);
		this._renderDraft();
		if (!this.dialog.open) this.dialog.showModal();
		this._autosize();
		this._renderSyncIndicators();
		if (isVimModeActive()) {
			if (isNew || insert) {
				this._setVimMode("insert");
				if (isNew && this.draft.type === "list") this._focusItem(this.draft.items[0].id);
				else this._focusBody();
			} else {
				this._setVimMode("normal");
			}
		} else {
			this._renderVimBadge();
			if (!isNew) this._part("title").focus();
			else if (this.draft.type === "list") this._focusItem(this.draft.items[0].id);
			else this._text.focus();
		}
	}

	/* Redraw everything in the editor that depends on the draft's settings. */
	_renderDraft() {
		const draft = this.draft;
		const isList = draft.type === "list";
		const isMarkdown = draft.type === "markdown";
		const colors = this.labelColors(draft);
		const prio = normalizePriority(draft.priority);
		this.dialog.dataset.color = effectiveNoteColor(draft, colors);
		if (prio) this.dialog.dataset.priority = prio;
		else delete this.dialog.dataset.priority;
		if (draft.archived) this.dialog.dataset.archived = "true";
		else delete this.dialog.dataset.archived;
		this.dialog.dataset.kind = draft.type;
		const previewing = isMarkdown && this.previewing;
		const writing = !isList && !previewing;
		this._part("text").hidden = !writing || this.useCode;
		this._part("code").hidden = !writing || !this.useCode;
		this._part("text").placeholder = TEXT_PLACEHOLDERS[isMarkdown ? "markdown" : "plain"];
		// Only when it differs: setting it resets the cursor (and the code editor's undo).
		if (!isList && this._text.value !== draft.text) this._text.value = draft.text;
		this._part("format").hidden = !isMarkdown;
		this._part("format-tools").hidden = previewing;
		const toggle = this._part("preview-toggle");
		toggle.textContent = previewing ? "Edit" : "Preview";
		toggle.setAttribute("aria-pressed", String(previewing));
		// Markdown split view: optional Left/Right (wide/medium screens) or Top/Bottom (all screens),
		// plus an optional Swap button to flip editor and preview panes.
		const canLR = this.wideScreen.matches;
		const activeSplit = isMarkdown && !previewing
			? (this.splitMode === "tb" ? "tb" : (this.splitMode === "lr" && canLR ? "lr" : ""))
			: "";
		const split = !!activeSplit;
		const splitToggle = this._part("split-toggle");
		if (splitToggle) {
			splitToggle.hidden = !isMarkdown || previewing || !canLR;
			splitToggle.setAttribute("aria-pressed", String(activeSplit === "lr"));
		}
		const stackToggle = this._part("split-stack-toggle");
		if (stackToggle) {
			stackToggle.hidden = !isMarkdown || previewing;
			stackToggle.setAttribute("aria-pressed", String(activeSplit === "tb"));
		}
		const swapToggle = this._part("split-swap");
		if (swapToggle) {
			swapToggle.hidden = !split;
			swapToggle.setAttribute("aria-pressed", String(!!this.splitSwap));
			swapToggle.title = activeSplit === "tb"
				? (this.splitSwap ? "Preview on top · click to put editor on top" : "Editor on top · click to put preview on top")
				: (this.splitSwap ? "Preview on left · click to put editor on left" : "Editor on left · click to put preview on left");
		}
		const body = this._part("body");
		body.classList.toggle("split", split);
		this.dialog.classList.toggle("split", split);
		this.dialog.classList.toggle("split-lr", activeSplit === "lr");
		if (activeSplit) body.dataset.split = activeSplit;
		else delete body.dataset.split;
		if (split && this.splitSwap) body.dataset.splitSwap = "true";
		else delete body.dataset.splitSwap;
		this._part("preview").hidden = !(previewing || split);
		this._renderPreview();
		// The text area grows to fill the editor, so a checklist hides it; left empty but shown, it
		// would push the entries down to the bottom of the screen.
		this._part("body").hidden = isList;
		this._part("items").hidden = !isList;
		if (isList) this._renderItems();

		const pin = this._part("pin");
		pin.setAttribute("aria-pressed", String(!!draft.pinned));
		pin.title = draft.pinned ? "Unpin note" : "Pin note";
		pin.setAttribute("aria-label", pin.title);

		this._renderCalendarLinks();
		const draftChips = [];
		if (draft.archived) draftChips.push(el("span", { class: "chip small archived-chip" }, icon("archive", 12), "Archived"));
		const draftPrio = this._priorityChip(prio);
		if (draftPrio) draftChips.push(draftPrio);
		draftChips.push(...draft.labels.map(label => this._labelChip(label, colors)));
		this._part("chips").replaceChildren(...draftChips);

		const prioButton = this._part("priority-button");
		prioButton.setAttribute("aria-pressed", String(!!prio));
		if (prio) prioButton.dataset.priority = prio;
		else delete prioButton.dataset.priority;
		prioButton.title = prio ? `Priority: ${PRIORITY_LABELS[prio]}` : "Priority";
		document.querySelectorAll("#note-panel-priority button").forEach(button => {
			button.setAttribute("aria-pressed", String(button.dataset.priority === prio));
		});

		// The Pomodoro page relies on these two staying a checklist and a text note.
		const fixed = isDefaultNote(draft);
		for (const kind of Object.keys(KIND_LABELS)) {
			const button = this._part(`to-${kind}`);
			button.hidden = kind === draft.type || (fixed && (isList || kind === "list"));
			button.replaceChildren(icon(KIND_ICONS[kind]), KIND_LABELS[kind]);
		}
		this._part("toggle-calendar").replaceChildren(icon("calendar"), "Add to calendar");
		const calButton = this._part("calendar-button");
		if (calButton) {
			const hasLinks = linkedEventsFor(calendarEvents(), draft.id).length > 0;
			calButton.setAttribute("aria-pressed", String(hasLinks));
		}
		const archiveButton = this._part("archive-button");
		if (archiveButton) {
			const archived = !!draft.archived;
			const archiveLabel = archived ? "Unarchive note" : "Archive note";
			archiveButton.hidden = this.draftIsNew || fixed;
			archiveButton.title = archiveLabel;
			archiveButton.setAttribute("aria-label", archiveLabel);
			archiveButton.setAttribute("aria-pressed", String(archived));
			archiveButton.replaceChildren(icon(archived ? "unarchive" : "archive", 20));
		}
		this._part("delete").hidden = this.draftIsNew || fixed;
		document.querySelectorAll("#note-panel-colors button").forEach(button => {
			button.setAttribute("aria-pressed", String(button.dataset.color === draft.color));
		});
		this._autosize();
		this._scheduleAutosave();
		this._renderSyncIndicators();
	}

	_renderCalendarLinks() {
		const container = this._part("calendar-links");
		if (!container || !this.draft) return;
		const links = linkedEventsFor(calendarEvents(), this.draft.id);
		if (!links.length) {
			container.hidden = true;
			container.replaceChildren();
			return;
		}
		const heading = noteHeading(this.draft);
		container.hidden = false;
		container.replaceChildren(...links.map(ev => {
			const isDone = ev.type === "task" && !ev.repeat && !!ev.done;
			const summary = taskSummary(ev);
			const text = ev.title && ev.title !== heading ? `${ev.title} · ${summary}` : summary;
			return el("button", {
				type: "button",
				class: "note-calendar-chip" + (isDone ? " complete" : ""),
				title: "Edit linked calendar item",
				onclick: () => {
					const cal = getCalendarView();
					if (cal && typeof cal.editEventById === "function") cal.editEventById(ev.id);
				},
			}, icon("calendar", 13), el("span", {}, text));
		}));
	}

	_addNoteToCalendar() {
		if (!this.draft) return;
		const normalized = this._normalized(this.draft);
		if (isBlankNote(normalized) && !isDefaultNote(this.draft)) {
			if (typeof toast === "function") toast(["Add a title or content to the note first."]);
			this._part("title").focus();
			return;
		}
		this._autosave();
		const color = noteColorToEventColor(this.noteColor(this.draft));
		const cal = getCalendarView();
		if (cal && typeof cal.newLinkedItem === "function") {
			cal.newLinkedItem({ noteId: this.draft.id }, {
				type: "task",
				title: noteHeading(this.draft),
				priority: this.draft.priority,
				color,
			});
		}
	}

	_openItemCalendar(item, forceNew = false) {
		if (!this.draft) return;
		if (!item.text || !item.text.trim()) {
			if (typeof toast === "function") toast(["Enter text for this item first."]);
			this._focusItem(item.id);
			return;
		}
		this._autosave();
		const cal = getCalendarView();
		const existing = linkedEventsFor(calendarEvents(), this.draft.id, item.id);
		if (!forceNew && existing.length) {
			if (cal && typeof cal.editEventById === "function") cal.editEventById(existing[0].id);
			return;
		}
		const color = noteColorToEventColor(this.noteColor(this.draft));
		if (cal && typeof cal.newLinkedItem === "function") {
			cal.newLinkedItem({ noteId: this.draft.id, itemId: item.id }, {
				type: "task",
				title: item.text.trim(),
				priority: this.draft.priority,
				color,
				done: !!item.done,
			});
		}
	}

	_renderPreview(force = false) {
		const preview = this._part("preview");
		if (preview.hidden || !this.draft) return;
		if (!force && this._previewText === this.draft.text) return;
		this._previewText = this.draft.text;
		preview.replaceChildren(renderMarkdown(this.draft.text));
		if (!this.draft.text.trim()) preview.append(el("p", { class: "empty-state" }, "Nothing written yet."));
	}

	/* Grows the text with what's typed. A min-height, so it can also stretch to fill the editor or match the preview beside it. */
	_autosize() {
		const text = this._part("text");
		if (text.hidden) return;
		const form = this._part("form");
		const scrollTop = form ? form.scrollTop : 0;
		text.style.height = "";
		// Side by side, the text fills its half and scrolls instead of growing.
		if (this._part("body").classList.contains("split")) {
			text.style.minHeight = "";
			return;
		}
		text.style.minHeight = "0";
		text.style.minHeight = `${text.scrollHeight + 2}px`;
		if (form) form.scrollTop = scrollTop;
	}

	_focusItem(id) {
		const input = this._part("items").querySelector(`[data-item-id="${id}"] input[type="text"]`);
		if (!input) return;
		input.focus({ preventScroll: true });
		this._reveal(input.closest(".note-item"));
	}

	/* Scroll the note so that an entry sits clear of the sticky bottom bar and, on phones, of the
	   on-screen keyboard. A plain focus() only scrolls it to the form's edge, behind the bar. */
	_reveal(row) {
		const form = this._part("form");
		const bar = form.querySelector(".note-footer") || form.querySelector(".note-bar");
		const view = window.visualViewport;
		const box = row.getBoundingClientRect();
		const top = form.getBoundingClientRect().top;
		const bottom = Math.min(
			bar ? bar.getBoundingClientRect().top : form.getBoundingClientRect().bottom,
			view ? view.offsetTop + view.height : window.innerHeight);
		const gap = 8;
		if (box.bottom + gap > bottom) form.scrollTop += box.bottom + gap - bottom;
		else if (box.top - gap < top) form.scrollTop -= top - (box.top - gap);
	}

	/* Unticked entries first, then "+ List item", then the ticked ones - as in Keep. */
	_renderItems() {
		const items = this.draft.items;
		const open = items.filter(item => !item.done);
		const done = items.filter(item => item.done);
		this._part("items").replaceChildren(
			...open.map((item, index) => this._itemRow(item, index, open.length)),
			el("button", { type: "button", class: "note-add-item", onclick: () => this._addItem() }, icon("add"), "List item"),
			...(done.length ? [el("div", { class: "note-done-divider" }, `${done.length} ticked ${done.length === 1 ? "item" : "items"}`)] : []),
			...done.map((item, index) => this._itemRow(item, index, done.length)));
	}

	_addItem(after) {
		const items = this.draft.items;
		const item = { id: crypto.randomUUID(), text: "", done: false };
		// With no entry to follow, the new one goes at the end of the unticked entries.
		const anchor = after || [...items].reverse().find(other => !other.done);
		items.splice(anchor ? items.indexOf(anchor) + 1 : 0, 0, item);
		this._renderItems();
		this._focusItem(item.id);
	}

	/* Apply a new order for either the unticked (isDone=false) or ticked (isDone=true) entries. */
	_reorderGroup(isDone, orderedIds) {
		if (!this.draft) return false;
		const items = this.draft.items;
		const byId = new Map(items.map(item => [item.id, item]));
		const before = items.filter(item => !!item.done === isDone).map(item => item.id);
		if (orderedIds.length !== before.length || orderedIds.every((id, index) => id === before[index])) return false;
		const reordered = orderedIds.map(id => byId.get(id)).filter(Boolean);
		const others = items.filter(item => !!item.done !== isDone);
		this.draft.items = isDone ? [...others, ...reordered] : [...reordered, ...others];
		this._renderItems();
		this._scheduleAutosave();
		return true;
	}

	_moveItemToIndex(itemId, targetIndex) {
		if (!this.draft) return false;
		const item = this.draft.items.find(other => other.id === itemId);
		if (!item) return false;
		const isDone = !!item.done;
		const group = this.draft.items.filter(other => !!other.done === isDone).map(other => other.id);
		const from = group.indexOf(itemId);
		const to = Math.max(0, Math.min(targetIndex, group.length - 1));
		if (from === -1 || from === to) return false;
		group.splice(from, 1);
		group.splice(to, 0, itemId);
		return this._reorderGroup(isDone, group);
	}

	_moveItemBy(itemId, delta) {
		if (!this.draft) return false;
		const item = this.draft.items.find(other => other.id === itemId);
		if (!item) return false;
		const group = this.draft.items.filter(other => !!other.done === !!item.done).map(other => other.id);
		const from = group.indexOf(itemId);
		if (from === -1) return false;
		return this._moveItemToIndex(itemId, from + delta);
	}

	_moveItemToTop(itemId) {
		return this._moveItemToIndex(itemId, 0);
	}

	_focusHandle(id) {
		const handle = this._part("items").querySelector(`[data-item-id="${id}"] .note-item-drag`);
		if (!handle) return;
		handle.focus({ preventScroll: true });
		this._reveal(handle.closest(".note-item"));
	}

	_startItemDrag(event, row, item) {
		if (event.pointerType === "mouse" && event.button !== 0) return;
		const container = this._part("items");
		const form = this._part("form");
		const isDone = !!item.done;
		const selector = isDone ? ".note-item.done" : ".note-item:not(.done)";
		const groupRows = () => [...container.querySelectorAll(selector)];
		if (groupRows().length < 2) return;

		event.preventDefault();
		const pointerId = event.pointerId;
		if (container.setPointerCapture) {
			try { container.setPointerCapture(pointerId); } catch { /* unsupported or synthetic event */ }
		}
		row.classList.add("dragging");
		container.classList.add("dragging-items");

		const moveToY = clientY => {
			const siblings = groupRows().filter(other => other !== row);
			const before = siblings.find(other => {
				const rect = other.getBoundingClientRect();
				return clientY < rect.top + rect.height / 2;
			});
			if (before) {
				if (row.nextElementSibling !== before) container.insertBefore(row, before);
			} else if (siblings.length) {
				const last = siblings[siblings.length - 1];
				if (last.nextElementSibling !== row) last.after(row);
			}
			if (form && form.getBoundingClientRect) {
				const box = form.getBoundingClientRect();
				const footer = form.querySelector(".note-footer") || form.querySelector(".note-bar");
				const bottomEdge = footer ? footer.getBoundingClientRect().top : box.bottom;
				const edge = 48;
				if (clientY < box.top + edge) form.scrollTop -= 12;
				else if (clientY > bottomEdge - edge) form.scrollTop += 12;
			}
		};

		const onMove = moveEvent => {
			if (moveEvent.pointerId !== pointerId) return;
			moveEvent.preventDefault();
			moveToY(moveEvent.clientY);
		};

		const finish = endEvent => {
			if (endEvent && endEvent.pointerId !== undefined && endEvent.pointerId !== pointerId) return;
			window.removeEventListener("pointermove", onMove);
			window.removeEventListener("pointerup", finish);
			window.removeEventListener("pointercancel", finish);
			if (container.releasePointerCapture) {
				try { container.releasePointerCapture(pointerId); } catch { /* already released */ }
			}
			row.classList.remove("dragging");
			container.classList.remove("dragging-items");
			const orderedIds = groupRows().map(el => el.dataset.itemId);
			this._reorderGroup(isDone, orderedIds);
		};

		window.addEventListener("pointermove", onMove);
		window.addEventListener("pointerup", finish);
		window.addEventListener("pointercancel", finish);
	}

	_itemRow(item, index = 0, groupLength = 1) {
		const input = el("input", {
			type: "text",
			value: item.text,
			placeholder: "List item",
			"aria-label": "List item",
			// Phone keyboards would otherwise offer "Next", which moves on without sending Enter.
			enterkeyhint: "enter",
			oninput: () => { item.text = input.value; },
			onkeydown: event => {
				if (event.isComposing) return;   // Enter is choosing a word in an input method
				if (event.altKey && !event.ctrlKey && !event.metaKey) {
					if (event.key === "ArrowUp") {
						event.preventDefault();
						if (event.shiftKey ? this._moveItemToTop(item.id) : this._moveItemBy(item.id, -1)) this._focusItem(item.id);
						return;
					}
					if (event.key === "ArrowDown") {
						event.preventDefault();
						if (this._moveItemBy(item.id, 1)) this._focusItem(item.id);
						return;
					}
					if (event.key === "Home") {
						event.preventDefault();
						if (this._moveItemToTop(item.id)) this._focusItem(item.id);
						return;
					}
				}
				if (event.key === "Enter") {
					event.preventDefault();
					this._addItem(item);
				} else if (event.key === "Backspace" && !input.value && this.draft.items.length > 1) {
					event.preventDefault();
					const idx = this.draft.items.indexOf(item);
					const previous = this.draft.items[idx - 1] || this.draft.items[idx + 1];
					this.draft.items.splice(idx, 1);
					this._renderItems();
					this._scheduleAutosave();
					this._focusItem(previous.id);
				}
			},
		});
		const linked = linkedEventsFor(calendarEvents(), this.draft.id, item.id);
		const calendarLabel = linked.length ? "Edit linked calendar item" : "Add entry to calendar";
		const dragHandle = groupLength > 1 ? el("button", {
			type: "button",
			class: "icon-button note-item-drag",
			title: "Drag to reorder (or use Arrow keys)",
			"aria-label": "Reorder entry",
			onkeydown: event => {
				if (event.key === "ArrowUp") {
					event.preventDefault();
					if (this._moveItemBy(item.id, -1)) this._focusHandle(item.id);
				} else if (event.key === "ArrowDown") {
					event.preventDefault();
					if (this._moveItemBy(item.id, 1)) this._focusHandle(item.id);
				} else if (event.key === "Home") {
					event.preventDefault();
					if (this._moveItemToTop(item.id)) this._focusHandle(item.id);
				}
			},
		}, icon("drag", 16)) : null;
		const moveTopButton = index > 0 ? el("button", {
			type: "button",
			class: "icon-button note-item-top",
			title: "Move to top",
			"aria-label": "Move to top",
			onclick: () => {
				if (this._moveItemToTop(item.id)) this._focusItem(item.id);
			},
		}, icon("toTop", 16)) : null;
		const vimSelected = isVimModeActive() && this.vimMode === "normal" && this._vimItemId === item.id;
		const row = el("div", { class: "note-item" + (item.done ? " done" : "") + (vimSelected ? " vim-selected" : ""), dataset: { itemId: item.id } },
			el("div", { class: "note-item-main" },
				dragHandle,
				el("input", {
					type: "checkbox",
					checked: !!item.done,
					"aria-label": "Ticked",
					onchange: event => {
						item.done = event.target.checked;
						this._renderItems();
						this._scheduleAutosave();
						const cal = getCalendarView();
						if (cal && typeof cal.syncChecklistItemDone === "function") {
							cal.syncChecklistItemDone(this.draft.id, item.id, item.done);
						}
					},
				}),
				input,
				moveTopButton,
				el("button", {
					type: "button",
					class: "icon-button note-item-calendar",
					"aria-pressed": String(linked.length > 0),
					title: calendarLabel,
					"aria-label": calendarLabel,
					onclick: () => this._openItemCalendar(item, false),
				}, icon("calendar", 16)),
				el("button", {
					type: "button", class: "icon-button note-item-remove", title: "Delete entry", "aria-label": "Delete entry",
					onclick: () => {
						this.draft.items = this.draft.items.filter(other => other !== item);
						this._renderItems();
						this._scheduleAutosave();
					},
				}, icon("close", 16))));
		if (dragHandle) dragHandle.addEventListener("pointerdown", event => this._startItemDrag(event, row, item));
		if (linked.length) {
			row.append(el("div", { class: "note-item-links" },
				...linked.map(ev => {
					const isDone = ev.type === "task" && !ev.repeat && !!ev.done;
					const summary = taskSummary(ev);
					const text = ev.title && ev.title !== item.text.trim() ? `${ev.title} · ${summary}` : summary;
					return el("button", {
						type: "button",
						class: "note-item-link-chip" + (isDone ? " complete" : ""),
						title: "Edit linked calendar item",
						onclick: () => {
							const cal = getCalendarView();
							if (cal && typeof cal.editEventById === "function") cal.editEventById(ev.id);
						},
					}, icon("calendar", 12), el("span", {}, text));
				}),
				el("button", {
					type: "button",
					class: "note-item-link-add",
					title: "Add another calendar task or event",
					"aria-label": "Add another calendar task or event",
					onclick: () => this._openItemCalendar(item, true),
				}, "+")));
		}
		return row;
	}

	/* Markdown is typed in the code editor (if it has loaded), plain text in the text box. Chosen as a note opens or changes kind, so it never swaps mid-typing. */
	_pickTextEditor() {
		this.useCode = this.draft.type === "markdown" && !!this.code;
	}

	/* Turn the open note into another kind ("plain", "list" or "markdown"), keeping what's written. */
	_convert(kind) {
		const draft = this.draft;
		if (kind === draft.type) return;
		if (draft.type === "list") {
			// As in Keep, going back to text keeps the entries' text, one per line; in Markdown, as checkboxes.
			const entries = draft.items.filter(item => item.text.trim());
			draft.text = entries.map(item => (kind === "markdown" ? `- [${item.done ? "x" : " "}] ` : "") + item.text.trim()).join("\n");
			draft.items = [];
		} else if (kind === "list") {
			// One entry per line; list markers and Markdown checkboxes become entries (ticked if checked).
			draft.items = draft.text.split("\n").map(line => line.trim()).filter(Boolean).map(line => {
				const marker = LIST_LINE.exec(line);
				const text = (marker ? line.slice(marker[0].length).trim() : "") || line;
				return { id: crypto.randomUUID(), text, done: !!(marker && marker[1] && marker[1] !== " ") };
			});
			if (!draft.items.length) draft.items.push({ id: crypto.randomUUID(), text: "", done: false });
			draft.text = "";
		}
		draft.type = kind;
		this.previewing = false;
		this._pickTextEditor();
		this._renderDraft();
		if (kind !== "list") {
			this._text.focus();
			return;
		}
		const open = draft.items.filter(item => !item.done);
		if (open.length) this._focusItem(open[open.length - 1].id);
		else this._addItem();
	}

	_bindEditor() {
		this._part("pin").append(icon("pin", 20));
		this._part("color-button").append(icon("palette", 20));
		this._part("priority-button").append(icon("flag", 20));
		this._part("label-button").append(icon("label", 20));
		const calButton = this._part("calendar-button");
		if (calButton) calButton.append(icon("calendar", 20));
		this._part("settings").append(icon("more", 20));
		this._part("panel-colors").replaceChildren(...NOTE_COLORS.map(color => el("button", {
			type: "button",
			class: "swatch",
			dataset: { color },
			title: color === "default" ? "Automatic (follows label)" : color[0].toUpperCase() + color.slice(1),
			"aria-label": color === "default" ? "Automatic (follows label)" : color,
			onclick: () => { this.draft.color = color; this._renderDraft(); },
		})));
		this._part("panel-priority").replaceChildren(...NOTE_PRIORITIES.map(priority => el("button", {
			type: "button",
			dataset: { priority },
			"aria-pressed": "false",
			onclick: () => { this.draft.priority = priority; this._renderDraft(); },
		}, priority ? el("span", { class: "prio-dot" }) : null, PRIORITY_LABELS[priority])));

		this._part("title").addEventListener("input", event => { this.draft.title = event.target.value; });
		// Enter in the title goes on to the note, as in Keep.
		this._part("title").addEventListener("keydown", event => {
			if (event.key !== "Enter" || event.isComposing) return;
			event.preventDefault();
			if (this.draft.type !== "list") this._text.focus();
			else if (this.draft.items.some(item => !item.done)) this._focusItem(this.draft.items.find(item => !item.done).id);
			else this._addItem();
		});
		// The plain text box, behind the same interface as the code editor.
		const box = this._part("text");
		this.textBox = {
			element: box,
			scroller: box,
			get value() { return box.value; },
			set value(text) { box.value = text; },
			get selection() { return [box.selectionStart, box.selectionEnd]; },
			replace(start, end, insert, selStart, selEnd) {
				box.setRangeText(insert, start, end);
				box.setSelectionRange(selStart, selEnd);
				box.dispatchEvent(new Event("input"));
			},
			focus() { box.focus(); },
		};
		box.addEventListener("input", () => this._textChanged(box.value));
		this._bindFormatting();
		const labelsInput = this._part("labels");
		const syncLabels = event => {
			this._labelTab = null;
			this._closeLabelMenu();
			this.draft.labels = parseLabels(event.target.value);
			this._renderDraft();
		};
		labelsInput.addEventListener("input", syncLabels);
		labelsInput.addEventListener("change", syncLabels);
		labelsInput.addEventListener("blur", () => {
			this._labelTab = null;
			this._closeLabelMenu();
		});
		this._part("pin").addEventListener("click", () => {
			this.draft.pinned = !this.draft.pinned;
			if (this.draft.pinned) delete this.draft.archived;
			this._renderDraft();
		});

		// Bottom bar: colour, priority and label panels, and the options menu.
		this._togglePanel = id => {
			const wasHidden = this._part(id).hidden;
			for (const panel of ["panel-colors", "panel-priority", "panel-labels"]) this._part(panel).hidden = panel !== id || !wasHidden;
			if (this._part("panel-labels").hidden) {
				this._labelTab = null;
				this._closeLabelMenu();
			}
			if (wasHidden) {
				if (id === "panel-labels") {
					if (isVimModeActive()) this._setVimMode("insert");
					const input = this._part("labels");
					input.focus();
					if (typeof input.setSelectionRange === "function") input.setSelectionRange(input.value.length, input.value.length);
				} else if (id === "panel-colors" || id === "panel-priority") {
					const activeBtn = this._part(id).querySelector?.('[aria-pressed="true"]') || this._part(id).children?.[0];
					if (activeBtn && typeof activeBtn.focus === "function") activeBtn.focus();
				}
			} else if (isVimModeActive()) {
				this._setVimMode("normal");
			} else {
				this._focusBody();
			}
		};
		this._part("color-button").addEventListener("click", () => this._togglePanel("panel-colors"));
		this._part("priority-button").addEventListener("click", () => this._togglePanel("panel-priority"));
		this._part("label-button").addEventListener("click", () => this._togglePanel("panel-labels"));
		const calBtn = this._part("calendar-button");
		if (calBtn) calBtn.addEventListener("click", () => this._addNoteToCalendar());
		const archiveButton = this._part("archive-button");
		if (archiveButton) archiveButton.addEventListener("click", () => this._toggleArchiveDraft());
		const syncBtn = this._part("sync-status");
		if (syncBtn) syncBtn.addEventListener("click", () => this._syncNowFromEditor());
		const noteSyncNow = this._part("sync-now");
		if (noteSyncNow) noteSyncNow.addEventListener("click", () => this._syncNowFromEditor());
		this.dialog.addEventListener("focusin", event => {
			if (!this.draft || !isVimModeActive()) return;
			if (isEditableNoteTarget(event.target) && this.vimMode !== "insert") {
				this._setVimMode("insert");
			}
		});
		const menu = this._part("menu");
		const setMenu = open => {
			menu.hidden = !open;
			this._part("settings").setAttribute("aria-expanded", String(open));
		};
		this._part("settings").addEventListener("click", event => {
			event.stopPropagation();
			setMenu(menu.hidden);
		});
		for (const kind of Object.keys(KIND_LABELS)) this._part(`to-${kind}`).addEventListener("click", () => this._convert(kind));
		this._part("toggle-calendar").addEventListener("click", () => this._addNoteToCalendar());
		this._part("delete").addEventListener("click", () => {
			const id = this.draft.id;
			this.draft = null;
			this.dialog.close();
			this.store.remove(id);
		});
		this.dialog.addEventListener("click", event => {
			setMenu(false);   // choosing an option, or clicking anywhere else, closes the menu
			if (!event.target?.closest?.("#note-panel-labels")) this._closeLabelMenu();
			if (event.target === this.dialog) this.dialog.close();   // the backdrop closes (and saves), like Keep
		});
		// Capture phase so editor shortcuts work even when CodeMirror or inputs have focus.
		this.dialog.addEventListener("keydown", event => this._onEditorKeydown(event), true);
		this.dialog.addEventListener("keydown", event => {
			if (event.key === "Escape" && this._labelMenu) {
				event.preventDefault();
				this._closeLabelMenu();
				return;
			}
			if (event.key === "Escape") {
				const openPanel = ["panel-colors", "panel-priority", "panel-labels"].find(p => !this._part(p).hidden);
				if (openPanel) {
					event.preventDefault();
					this._part(openPanel).hidden = true;
					this._labelTab = null;
					this._closeLabelMenu();
					this._focusBody();
					return;
				}
			}
			if (event.key === "Escape" && !menu.hidden) {
				event.preventDefault();
				setMenu(false);
			}
		});
		this._part("form").addEventListener("submit", event => {
			event.preventDefault();
			this.dialog.close();
		});
		// Saved as you go: a moment after typing stops, and straight away if the page is hidden or closed.
		this.dialog.addEventListener("input", () => this._scheduleAutosave());
		this.dialog.addEventListener("change", () => this._scheduleAutosave());
		const saveNow = () => { if (this.draft) this._autosave(); };
		document.addEventListener("visibilitychange", () => { if (document.hidden) saveNow(); });
		window.addEventListener("pagehide", saveNow);
		// Enter while typing labels mustn't close the note (it would submit the form);
		// Tab completes the label at the caret, and double-Tab opens a dropdown of existing labels.
		labelsInput.addEventListener("keydown", event => {
			if (event.isComposing) return;
			const hasModifier = !!(event.ctrlKey || event.metaKey || event.altKey);
			if (this._labelMenu) {
				if (event.key === "Escape") {
					event.preventDefault();
					event.stopPropagation?.();
					this._closeLabelMenu();
					return;
				}
				if (!hasModifier && (event.key === "ArrowDown" || (event.key === "Tab" && !event.shiftKey))) {
					event.preventDefault();
					this._setLabelMenuIndex((this._labelMenu.index + 1) % this._labelMenu.items.length);
					return;
				}
				if (!hasModifier && (event.key === "ArrowUp" || (event.key === "Tab" && event.shiftKey))) {
					event.preventDefault();
					this._setLabelMenuIndex((this._labelMenu.index - 1 + this._labelMenu.items.length) % this._labelMenu.items.length);
					return;
				}
				if (event.key === "Enter") {
					event.preventDefault();
					this._chooseLabelOption(this._labelMenu.index);
					return;
				}
				if (event.key === "ArrowLeft" || event.key === "ArrowRight" || event.key === "Home" || event.key === "End") {
					this._closeLabelMenu();
				}
				return;
			}
			if (event.key === "Enter") {
				event.preventDefault();
				if (isVimModeActive()) {
					this._part("panel-labels").hidden = true;
					this._setVimMode("normal");
				}
				return;
			}
			if (event.key !== "Tab" || event.shiftKey || hasModifier) return;
			const value = labelsInput.value;
			const start = typeof labelsInput.selectionStart === "number" ? labelsInput.selectionStart : value.length;
			const end = typeof labelsInput.selectionEnd === "number" ? labelsInput.selectionEnd : start;
			if (start !== end) return;
			const action = labelTabAction(value, start, this._existingLabels(), this._labelTab);
			if (!action) return;
			event.preventDefault();
			if (action.type === "arm") {
				this._labelTab = action.tab;
				return;
			}
			if (action.type === "menu") {
				this._labelTab = null;
				this._openLabelMenu(action.items, action.tokenStart, action.tokenEnd, action.addSpace);
				return;
			}
			labelsInput.value = action.value;
			if (typeof labelsInput.setSelectionRange === "function") labelsInput.setSelectionRange(action.cursor, action.cursor);
			this._labelTab = action.tab;
			this.draft.labels = parseLabels(action.value);
			this._renderDraft();
		});
		// Every way of closing the editor (Done, Escape) saves the note.
		this.dialog.addEventListener("close", () => {
			this._labelTab = null;
			this._closeLabelMenu();
			this._clearVimChord();
			this._vimItemId = null;
			if (typeof window !== "undefined" && typeof window.setVimIndicator === "function") {
				window.setVimIndicator("normal", "");
			}
			this._saveDraft();
		});
	}

	_openLabelMenu(items, tokenStart, tokenEnd, addSpace = false) {
		const menu = this._part("label-menu");
		const input = this._part("labels");
		if (!menu || !items.length) return;
		const colors = this.labelColors();
		this._labelMenu = { items, index: 0, tokenStart, tokenEnd, addSpace };
		menu.replaceChildren(...items.map((label, i) => el("button", {
			type: "button",
			id: `note-label-option-${i}`,
			role: "option",
			tabindex: "-1",
			dataset: { labelColor: colors.get(label.toLowerCase()) || "default" },
			"aria-selected": String(i === 0),
			onmousedown: event => event.preventDefault(),
			onmouseenter: () => this._setLabelMenuIndex(i),
			onclick: () => this._chooseLabelOption(i),
		}, el("span", { class: "label-dot" }), label)));
		menu.hidden = false;
		input.setAttribute("aria-expanded", "true");
		input.setAttribute("aria-activedescendant", "note-label-option-0");
	}

	_setLabelMenuIndex(index) {
		if (!this._labelMenu) return;
		const menu = this._part("label-menu");
		const input = this._part("labels");
		this._labelMenu.index = index;
		const options = menu ? menu.children : [];
		for (let i = 0; i < options.length; i++) {
			options[i].setAttribute("aria-selected", String(i === index));
		}
		input.setAttribute("aria-activedescendant", `note-label-option-${index}`);
		if (options[index] && typeof options[index].scrollIntoView === "function") {
			options[index].scrollIntoView({ block: "nearest" });
		}
	}

	_chooseLabelOption(index) {
		const state = this._labelMenu;
		if (!state) return;
		const label = state.items[index];
		if (!label) return;
		const input = this._part("labels");
		const value = input.value;
		const insert = (state.addSpace ? " " : "") + label;
		const nextValue = value.slice(0, state.tokenStart) + insert + value.slice(state.tokenEnd);
		const nextCursor = state.tokenStart + insert.length;
		this._closeLabelMenu();
		this._labelTab = null;
		input.value = nextValue;
		if (typeof input.setSelectionRange === "function") input.setSelectionRange(nextCursor, nextCursor);
		input.focus();
		this.draft.labels = parseLabels(nextValue);
		this._renderDraft();
	}

	_closeLabelMenu() {
		this._labelMenu = null;
		const menu = this._part("label-menu");
		const input = this._part("labels");
		if (menu) {
			menu.hidden = true;
			menu.replaceChildren();
		}
		if (input) {
			input.setAttribute("aria-expanded", "false");
			if (typeof input.removeAttribute === "function") input.removeAttribute("aria-activedescendant");
		}
	}

	/* The formatting toolbar, Ctrl+B / I / K, and switching between writing and the formatted view. */
	get split() {
		return this.splitMode !== "off";
	}

	set split(value) {
		this.splitMode = value ? "lr" : "off";
	}

	_setSplitMode(mode) {
		const next = mode === "lr" || mode === "tb" ? mode : "off";
		this.splitMode = next;
		try { localStorage.setItem("note_split", next); } catch { /* not remembered */ }
		this._renderDraft();
	}

	_cycleSplitMode() {
		const canLR = this.wideScreen?.matches;
		const order = canLR ? ["off", "lr", "tb"] : ["off", "tb"];
		const idx = order.indexOf(this.splitMode);
		const next = order[(idx === -1 ? 0 : idx + 1) % order.length];
		this._setSplitMode(next);
	}

	_toggleSplitSwap() {
		this.splitSwap = !this.splitSwap;
		try { localStorage.setItem("note_split_swap", this.splitSwap ? "on" : "off"); } catch { /* not remembered */ }
		this._renderDraft();
	}

	_bindFormatting() {
		const text = this._part("text");
		const setPreview = on => {
			this.previewing = on;
			this._renderDraft();
			if (!on && !isVimModeActive()) this._text.focus();
		};
		this._part("preview-toggle").addEventListener("click", () => setPreview(!this.previewing));
		this.wideScreen = matchMedia("(min-width: 40rem)");
		try {
			const saved = localStorage.getItem("note_split");
			if (saved === "tb") this.splitMode = "tb";
			else if (saved === "off") this.splitMode = "off";
			else this.splitMode = "lr";
		} catch {
			this.splitMode = "lr";
		}
		try { this.splitSwap = localStorage.getItem("note_split_swap") === "on"; } catch { this.splitSwap = false; }

		const splitToggle = this._part("split-toggle");
		if (splitToggle) {
			splitToggle.replaceChildren(icon("splitLR", 16), el("span", { class: "split-btn-label" }, "Left / Right"));
			splitToggle.addEventListener("click", () => {
				this._setSplitMode(this.splitMode === "lr" ? "off" : "lr");
				if (!isVimModeActive()) this._text.focus();
			});
		}
		const stackToggle = this._part("split-stack-toggle");
		if (stackToggle) {
			stackToggle.replaceChildren(icon("splitTB", 16), el("span", { class: "split-btn-label" }, "Top / Bottom"));
			stackToggle.addEventListener("click", () => {
				this._setSplitMode(this.splitMode === "tb" ? "off" : "tb");
				if (!isVimModeActive()) this._text.focus();
			});
		}
		const swapToggle = this._part("split-swap");
		if (swapToggle) {
			swapToggle.replaceChildren(icon("swap", 16), el("span", { class: "split-btn-label" }, "Swap"));
			swapToggle.addEventListener("click", () => {
				this._toggleSplitSwap();
				if (!isVimModeActive()) this._text.focus();
			});
		}
		this.wideScreen.addEventListener("change", () => { if (this.draft) this._renderDraft(); });
		text.addEventListener("scroll", () => this._followScroll(text));
		// Clicking the formatted text in Preview-only mode goes back to editing, except on a link or inside a selection.
		this._part("preview").addEventListener("click", event => {
			if (!this.previewing || event.target.closest("a") || String(getSelection())) return;
			setPreview(false);
		});
		this._part("format-tools").addEventListener("click", event => {
			const button = event.target.closest("[data-format]");
			if (button) this._format(button.dataset.format);
		});
		text.addEventListener("keydown", event => {
			if (!this.draft || this.draft.type !== "markdown") return;   // a plain note has no formatting
			if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
			const lower = event.key.toLowerCase();
			let format = null;
			if (!event.shiftKey) format = { b: "bold", i: "italic", k: "link" }[lower];
			else if (lower === "x") format = "strike";
			if (!format) return;
			event.preventDefault();
			this._format(format);
		});
	}

	/* ---------- Vim Shortcut Mode & Quick Switcher ---------- */

	_renderVimBadge() {
		const badge = this._part("vim-mode");
		const active = isVimModeActive() && !!this.draft;
		if (this.dialog && this.dialog.dataset) {
			if (active) this.dialog.dataset.vimMode = this.vimMode;
			else delete this.dialog.dataset.vimMode;
		}
		if (badge) {
			badge.hidden = !active;
			if (active) {
				badge.dataset.vimMode = this.vimMode;
				const label = this.vimMode === "insert" ? "INSERT" : "NORMAL";
				badge.textContent = this._vimChord ? `${label}  ${this._vimChord}` : label;
			}
		}
		if (typeof window !== "undefined" && typeof window.setVimIndicator === "function") {
			window.setVimIndicator(active ? this.vimMode : "normal", this._vimChord);
		}
	}

	_clearVimChord() {
		clearTimeout(this._vimChordTimer);
		this._vimChordTimer = null;
		if (this._vimChord) {
			this._vimChord = "";
			this._renderVimBadge();
		}
	}

	_setVimChord(chord) {
		clearTimeout(this._vimChordTimer);
		this._vimChord = chord;
		this._renderVimBadge();
		if (chord) {
			this._vimChordTimer = setTimeout(() => this._clearVimChord(), 900);
		}
	}

	_orderedDraftItems() {
		if (!this.draft || this.draft.type !== "list") return [];
		const items = this.draft.items || [];
		return [...items.filter(item => !item.done), ...items.filter(item => !!item.done)];
	}

	_ensureVimItemSelected() {
		const ordered = this._orderedDraftItems();
		if (!ordered.length) {
			this._vimItemId = null;
			return null;
		}
		if (!ordered.some(item => item.id === this._vimItemId)) {
			this._vimItemId = ordered[0].id;
		}
		return ordered.find(item => item.id === this._vimItemId) || null;
	}

	_moveVimItemSelection(delta) {
		const ordered = this._orderedDraftItems();
		if (!ordered.length) return;
		const index = ordered.findIndex(item => item.id === this._vimItemId);
		const nextIndex = index === -1
			? (delta > 0 ? 0 : ordered.length - 1)
			: Math.max(0, Math.min(ordered.length - 1, index + delta));
		this._vimItemId = ordered[nextIndex].id;
		this._renderItems();
		const row = this._part("items")?.querySelector?.(`.note-item[data-item-id="${this._vimItemId}"]`);
		if (row && typeof row.scrollIntoView === "function") row.scrollIntoView({ block: "nearest" });
	}

	_setVimMode(mode) {
		this.vimMode = mode === "insert" ? "insert" : "normal";
		this._clearVimChord();
		if (this.vimMode === "normal" && this.draft) {
			const active = typeof document !== "undefined" ? document.activeElement : null;
			if (active && isEditableNoteTarget(active) && typeof active.blur === "function") {
				active.blur();
			}
			if (this.dialog && typeof this.dialog.focus === "function") {
				this.dialog.focus({ preventScroll: true });
			}
			if (this.draft.type === "list") {
				this._ensureVimItemSelected();
				this._renderItems();
			}
		} else if (this.vimMode === "insert" && this.draft && this.draft.type === "list") {
			this._renderItems();
		}
		this._renderVimBadge();
	}

	_focusBody({ atEnd = false, newLine = false } = {}) {
		if (!this.draft) return;
		if (this.draft.type === "list") {
			if (newLine || atEnd) {
				const selected = this.draft.items.find(item => item.id === this._vimItemId);
				this._addItem(newLine ? selected : undefined);
				return;
			}
			const target = this.draft.items.find(item => item.id === this._vimItemId)
				|| (this.draft.items || []).find(item => !item.done)
				|| (this.draft.items || [])[0];
			if (target) this._focusItem(target.id);
			else this._addItem();
			return;
		}
		if (this.draft.type === "markdown" && this.previewing) {
			this.previewing = false;
			this._renderDraft();
		}
		if (newLine) {
			const val = this._text.value || "";
			const insert = val && !val.endsWith("\n") ? "\n" : "";
			if (insert) this._text.replace(val.length, val.length, insert, val.length + 1, val.length + 1);
		}
		this._text.focus();
		if (atEnd || newLine) {
			const end = (this._text.value || "").length;
			if (!this.useCode && typeof this._part("text").setSelectionRange === "function") {
				this._part("text").setSelectionRange(end, end);
			} else if (this.useCode && typeof this._text.replace === "function") {
				this._text.replace(end, end, "", end, end);
			}
		}
	}

	_scrollEditor(deltaY, edge = null) {
		const form = this._part("form");
		if (!form) return;
		if (edge === "top") form.scrollTop = 0;
		else if (edge === "bottom") form.scrollTop = form.scrollHeight || 0;
		else form.scrollTop = (form.scrollTop || 0) + deltaY;
	}

	_switchAdjacentNote(delta) {
		if (!this.draft) return;
		const currentId = this.draft.id;
		const notes = this.orderedVisibleNotes();
		const index = notes.findIndex(note => note.id === currentId);
		if (notes.length < 2 || index === -1) return;
		const target = notes[(index + delta + notes.length) % notes.length];
		if (!target || target.id === currentId) return;
		this._saveDraft();
		const fresh = this.store.get(target.id);
		if (fresh) this._edit(structuredClone(fresh), false, { insert: false });
	}

	_createAnotherFromEditor() {
		if (!this.draft) return;
		const kind = this.draft.type || "plain";
		this._saveDraft();
		this.create(kind);
	}

	_movePanelFocus(panelId, delta) {
		const panel = this._part(panelId);
		if (!panel || panel.hidden) return false;
		const buttons = [...(panel.children || [])].filter(c => typeof c === "object" && typeof c.focus === "function");
		if (!buttons.length) return false;
		const active = typeof document !== "undefined" ? document.activeElement : null;
		const idx = buttons.indexOf(active);
		const next = buttons[idx === -1 ? 0 : (idx + delta + buttons.length) % buttons.length];
		if (next) next.focus();
		return true;
	}

	_onEditorKeydown(event) {
		if (!this.draft || event.isComposing || !isDesktopShortcuts()) return;
		const mod = !!(event.ctrlKey || event.metaKey);
		const key = event.key || "";
		const lower = key.toLowerCase();

		// Standard desktop save/close shortcuts work in both Vim mode and standard mode.
		if (mod && !event.altKey && !event.shiftKey) {
			if (lower === "s") {
				event.preventDefault();
				event.stopPropagation?.();
				this._syncNowFromEditor();
				return;
			}
			if (key === "Enter") {
				event.preventDefault();
				event.stopPropagation?.();
				this.dialog.close();
				return;
			}
		}

		// Everything below is Vim shortcut mode only.
		if (!isVimModeActive()) return;
		if (mod || event.altKey) return;

		const handled = () => {
			event.preventDefault();
			event.stopPropagation?.();
		};

		// INSERT mode: let typing happen normally; Escape steps back to NORMAL mode (never closes the note abruptly).
		if (this.vimMode === "insert") {
			if (key === "Escape") {
				if (this._labelMenu) {
					handled();
					this._closeLabelMenu();
					return;
				}
				const openPanel = ["panel-labels", "panel-colors", "panel-priority"].find(p => !this._part(p).hidden);
				if (openPanel) {
					handled();
					this._part(openPanel).hidden = true;
					this._labelTab = null;
					this._closeLabelMenu();
					this._setVimMode("normal");
					return;
				}
				handled();
				this._setVimMode("normal");
			}
			return;
		}

		// NORMAL mode inside the note editor.
		const openPicker = ["panel-colors", "panel-priority"].find(p => !this._part(p).hidden);
		if (openPicker) {
			if (key === "Escape" || key === "q") {
				handled();
				this._part(openPicker).hidden = true;
				this._setVimMode("normal");
				return;
			}
			if (key === "h" || key === "ArrowLeft") {
				handled();
				this._movePanelFocus(openPicker, -1);
				return;
			}
			if (key === "l" || key === "ArrowRight") {
				handled();
				this._movePanelFocus(openPicker, 1);
				return;
			}
			if (key === "Enter" || key === " ") {
				const active = typeof document !== "undefined" ? document.activeElement : null;
				if (active && (this._part(openPicker).children || []).includes(active)) {
					handled();
					if (typeof active.click === "function") active.click();
					else active.dispatch?.("click");
					this._part(openPicker).hidden = true;
					this._setVimMode("normal");
					return;
				}
			}
		}

		if (key === "Escape") {
			const menu = this._part("menu");
			if (menu && !menu.hidden) {
				handled();
				menu.hidden = true;
				this._part("settings").setAttribute("aria-expanded", "false");
				return;
			}
			if (this._vimChord) {
				handled();
				this._clearVimChord();
				return;
			}
			handled();
			this.dialog.close();
			return;
		}

		// Handle pending 2-key Vim chords (gg, gt, gT, go, ZZ, dd).
		if (this._vimChord) {
			const chord = this._vimChord;
			this._clearVimChord();
			if (chord === "g") {
				if (key === "g") {
					handled();
					if (this.draft.type === "list") {
						const ordered = this._orderedDraftItems();
						if (ordered.length) {
							this._vimItemId = ordered[0].id;
							this._renderItems();
						}
					} else {
						this._scrollEditor(0, "top");
					}
					return;
				}
				if (key === "t") {
					handled();
					this._switchAdjacentNote(1);
					return;
				}
				if (key === "T") {
					handled();
					this._switchAdjacentNote(-1);
					return;
				}
				if (key === "o") {
					handled();
					this.openSwitcher();
					return;
				}
			} else if (chord === "Z" && key === "Z") {
				handled();
				this.dialog.close();
				return;
			} else if (chord === "d" && key === "d" && this.draft.type === "list") {
				handled();
				const item = this._ensureVimItemSelected();
				if (item) {
					const ordered = this._orderedDraftItems();
					const idx = ordered.findIndex(other => other.id === item.id);
					this.draft.items = this.draft.items.filter(other => other.id !== item.id);
					const remaining = this._orderedDraftItems();
					this._vimItemId = remaining.length ? remaining[Math.min(idx, remaining.length - 1)].id : null;
					this._renderItems();
					this._scheduleAutosave();
				}
				return;
			}
			return;
		}

		if (key === "g" || key === "Z") {
			handled();
			this._setVimChord(key);
			return;
		}
		if (key === "d") {
			handled();
			if (this.draft.type === "list") this._setVimChord("d");
			else this._addNoteToCalendar();
			return;
		}
		if (key === "D") {
			handled();
			this._addNoteToCalendar();
			return;
		}
		if (key === "?") {
			handled();
			if (typeof window !== "undefined" && typeof window.toggleShortcutsDialog === "function") window.toggleShortcutsDialog();
			return;
		}
		if (key === "i") {
			handled();
			this._setVimMode("insert");
			this._focusBody();
		} else if (key === "A") {
			handled();
			this._setVimMode("insert");
			this._focusBody({ atEnd: true });
		} else if (key === "o") {
			handled();
			this._setVimMode("insert");
			this._focusBody({ newLine: true });
		} else if (key === "O") {
			handled();
			this.openSwitcher();
		} else if (key === "t") {
			handled();
			this._setVimMode("insert");
			this._part("title").focus();
		} else if (key === "j" || key === "ArrowDown") {
			handled();
			if (this.draft.type === "list") this._moveVimItemSelection(1);
			else this._scrollEditor(64);
		} else if (key === "k" || key === "ArrowUp") {
			handled();
			if (this.draft.type === "list") this._moveVimItemSelection(-1);
			else this._scrollEditor(-64);
		} else if (key === "G") {
			handled();
			if (this.draft.type === "list") {
				const ordered = this._orderedDraftItems();
				if (ordered.length) {
					this._vimItemId = ordered[ordered.length - 1].id;
					this._renderItems();
				}
			} else {
				this._scrollEditor(0, "bottom");
			}
		} else if ((key === "x" || key === " ") && this.draft.type === "list") {
			handled();
			const item = this._ensureVimItemSelected();
			if (item) {
				item.done = !item.done;
				this._renderItems();
				this._scheduleAutosave();
				const cal = getCalendarView();
				if (cal && typeof cal.syncChecklistItemDone === "function") {
					cal.syncChecklistItemDone(this.draft.id, item.id, item.done);
				}
			}
		} else if (key === "Enter" && this.draft.type === "list") {
			handled();
			this._setVimMode("insert");
			this._focusBody();
		} else if (key === "J" && this.draft.type === "list") {
			handled();
			const item = this._ensureVimItemSelected();
			if (item) this._moveItemBy(item.id, 1);
		} else if (key === "K" && this.draft.type === "list") {
			handled();
			const item = this._ensureVimItemSelected();
			if (item) this._moveItemBy(item.id, -1);
		} else if (key === "T" && this.draft.type === "list") {
			handled();
			const item = this._ensureVimItemSelected();
			if (item) this._moveItemToTop(item.id);
		} else if (key === "l") {
			handled();
			this._togglePanel("panel-labels");
		} else if (key === "c") {
			handled();
			this._togglePanel("panel-colors");
		} else if (key === "P") {
			handled();
			this._togglePanel("panel-priority");
		} else if (key === "p") {
			handled();
			this.draft.pinned = !this.draft.pinned;
			if (this.draft.pinned) delete this.draft.archived;
			this._renderDraft();
		} else if (key === "a") {
			handled();
			this._toggleArchiveDraft();
		} else if (key === "v" && this.draft.type === "markdown") {
			handled();
			this.previewing = !this.previewing;
			this._renderDraft();
		} else if (key === "s" && this.draft.type === "markdown" && !this.previewing) {
			handled();
			this._cycleSplitMode();
		} else if (key === "S" && this.draft.type === "markdown" && !this.previewing && this.split) {
			handled();
			this._toggleSplitSwap();
		} else if (key === "[") {
			handled();
			this._switchAdjacentNote(-1);
		} else if (key === "]") {
			handled();
			this._switchAdjacentNote(1);
		} else if (key === "n") {
			handled();
			this._createAnotherFromEditor();
		} else if (key === "w") {
			handled();
			this._syncNowFromEditor();
		} else if (key === "q") {
			handled();
			this.dialog.close();
		}
	}

	_cardElements() {
		if (!this.grid || typeof this.grid.querySelectorAll !== "function") return [];
		return [...this.grid.querySelectorAll(".note-card")];
	}

	_focusedCardNoteId() {
		const active = typeof document !== "undefined" ? document.activeElement : null;
		const card = active && typeof active.closest === "function" ? active.closest(".note-card") : null;
		return card && card.dataset ? card.dataset.noteId || null : null;
	}

	_focusCardById(noteId) {
		const card = this._cardElements().find(el => el.dataset?.noteId === noteId);
		if (!card) return;
		card.focus();
		if (typeof card.scrollIntoView === "function") card.scrollIntoView({ block: "nearest" });
	}

	_focusCardAt(index) {
		const cards = this._cardElements();
		if (!cards.length) return;
		const target = cards[Math.max(0, Math.min(cards.length - 1, index))];
		if (!target) return;
		target.focus();
		if (typeof target.scrollIntoView === "function") target.scrollIntoView({ block: "nearest" });
	}

	_moveCardFocus(delta) {
		const cards = this._cardElements();
		if (!cards.length) return;
		const active = typeof document !== "undefined" ? document.activeElement : null;
		const currentCard = active && typeof active.closest === "function" ? active.closest(".note-card") : null;
		const index = currentCard ? cards.indexOf(currentCard) : -1;
		const nextIndex = index === -1
			? (delta > 0 ? 0 : cards.length - 1)
			: (index + delta + cards.length) % cards.length;
		this._focusCardAt(nextIndex);
	}

	_selectLabelFilter(label, { focusCard = false } = {}) {
		this.label = label;
		this.render();
		const activeChip = this.labelRow?.querySelector?.('[aria-pressed="true"]');
		if (activeChip && typeof activeChip.scrollIntoView === "function") {
			activeChip.scrollIntoView({ block: "nearest", inline: "nearest" });
		}
		if (focusCard && this._cardElements().length) this._focusCardAt(0);
	}

	_cycleLabel(delta) {
		const labels = this.labelsOf(this.scopedNotes());
		if (!labels.length) return;
		const options = [null, ...labels];
		const index = this.label === null
			? 0
			: options.findIndex(item => item && item.toLowerCase() === this.label.toLowerCase());
		const next = options[((index === -1 ? 0 : index) + delta + options.length) % options.length];
		const hadCardFocus = !!this._focusedCardNoteId();
		this._selectLabelFilter(next, { focusCard: hadCardFocus });
	}

	_focusedLabelChip() {
		const active = typeof document !== "undefined" ? document.activeElement : null;
		if (!active || !this.labelRow) return null;
		const chips = [...(this.labelRow.children || [])];
		return chips.includes(active) ? { chips, index: chips.indexOf(active) } : null;
	}

	_bindShortcuts() {
		document.addEventListener("keydown", event => this._onDocumentKeydown(event));
	}

	_onDocumentKeydown(event) {
		if (!isVimModeActive() || event.isComposing) return;
		if (event.defaultPrevented) {
			this._clearVimChord();
			return;
		}
		if (this.draft || (this.dialog && this.dialog.open)
			|| (this.switcherDialog && this.switcherDialog.open)
			|| (this.labelPickerDialog && this.labelPickerDialog.open)) return;
		if (typeof document.querySelector === "function" && document.querySelector("dialog[open]")) return;
		if (event.ctrlKey || event.metaKey || event.altKey) {
			this._clearVimChord();
			return;
		}
		if (isEditableNoteTarget(event.target)) {
			this._clearVimChord();
			return;
		}

		const key = event.key || "";

		// Quick Note Switcher (o) and Label Filter Picker (f) work from any view in Normal mode.
		if (!this._vimChord) {
			if (key === "o") {
				event.preventDefault();
				this.openSwitcher();
				return;
			}
			if (key === "f") {
				event.preventDefault();
				this.openLabelPicker();
				return;
			}
		}

		// Notes-page Vim commands.
		if (typeof currentView === "function" && currentView() !== "notes") {
			this._clearVimChord();
			return;
		}

		if (this._vimChord === "g") {
			this._clearVimChord();
			if (key === "g") {
				event.preventDefault();
				this._focusCardAt(0);
				return;
			}
			if (key === "a") {
				event.preventDefault();
				this.setView(!this.archived);
				return;
			}
			if (key === "l") {
				event.preventDefault();
				this.openLabelPicker();
				return;
			}
			if (key === "t") {
				event.preventDefault();
				this._cycleLabel(1);
				return;
			}
			if (key === "T") {
				event.preventDefault();
				this._cycleLabel(-1);
				return;
			}
			return;
		}

		const focusedChip = this._focusedLabelChip();
		if (focusedChip) {
			if (key === "l" || key === "ArrowRight") {
				event.preventDefault();
				const next = focusedChip.chips[(focusedChip.index + 1) % focusedChip.chips.length];
				if (next && typeof next.focus === "function") next.focus();
				return;
			}
			if (key === "h" || key === "ArrowLeft") {
				event.preventDefault();
				const prev = focusedChip.chips[(focusedChip.index - 1 + focusedChip.chips.length) % focusedChip.chips.length];
				if (prev && typeof prev.focus === "function") prev.focus();
				return;
			}
			if (key === "j" || key === "ArrowDown") {
				event.preventDefault();
				this._focusCardAt(0);
				return;
			}
		}

		const focusedId = this._focusedCardNoteId();

		if (key === "g") {
			this._setVimChord("g");
			return;
		}
		if (key === "G") {
			event.preventDefault();
			this._focusCardAt(this._cardElements().length - 1);
		} else if (key === "/") {
			event.preventDefault();
			this.search.focus();
			if (typeof this.search.select === "function") this.search.select();
		} else if (key === "n") {
			event.preventDefault();
			this.create("plain");
		} else if (key === "N") {
			event.preventDefault();
			this.create("markdown");
		} else if (key === "t") {
			event.preventDefault();
			this.create("list");
		} else if (key === "[") {
			event.preventDefault();
			this._cycleLabel(-1);
		} else if (key === "]") {
			event.preventDefault();
			this._cycleLabel(1);
		} else if (key === "0") {
			if (this.label !== null) {
				event.preventDefault();
				this._selectLabelFilter(null, { focusCard: !!focusedId });
			}
		} else if (key === "w") {
			event.preventDefault();
			this._triggerManualSync();
		} else if (key === "j" || key === "l" || key === "ArrowDown" || key === "ArrowRight") {
			event.preventDefault();
			this._moveCardFocus(1);
		} else if (key === "k" || key === "h" || key === "ArrowUp" || key === "ArrowLeft") {
			event.preventDefault();
			this._moveCardFocus(-1);
		} else if (key === "i" && focusedId) {
			event.preventDefault();
			this.open(focusedId, { insert: true });
		} else if (key === "p" && focusedId) {
			const note = this.store.get(focusedId);
			if (note && !note.archived) {
				event.preventDefault();
				this.store.upsert({ ...note, pinned: !note.pinned });
				this._focusCardById(focusedId);
			}
		} else if (key === "a" && focusedId) {
			const note = this.store.get(focusedId);
			if (note && !isDefaultNote(note)) {
				event.preventDefault();
				this.setArchived(focusedId, !note.archived);
			}
		} else if (key === "L" && focusedId) {
			event.preventDefault();
			this.open(focusedId);
			this._togglePanel("panel-labels");
		} else if (key === "C" && focusedId) {
			event.preventDefault();
			this.open(focusedId);
			this._togglePanel("panel-colors");
		} else if (key === "P" && focusedId) {
			event.preventDefault();
			this.open(focusedId);
			this._togglePanel("panel-priority");
		}
	}

	_bindLabelPicker() {
		if (!this.labelPickerDialog || !this.labelPickerInput || !this.labelPickerList) return;
		this.labelPickerInput.addEventListener("input", () => {
			this._labelPickerIndex = 0;
			this._renderLabelPickerList();
		});
		this.labelPickerInput.addEventListener("keydown", event => {
			if (event.isComposing) return;
			const next = event.key === "ArrowDown" || (event.ctrlKey && (event.key === "j" || event.key === "n"));
			const prev = event.key === "ArrowUp" || (event.ctrlKey && (event.key === "k" || event.key === "p"));
			if (next) {
				event.preventDefault();
				if (this._labelPickerItems.length) {
					this._labelPickerIndex = (this._labelPickerIndex + 1) % this._labelPickerItems.length;
					this._renderLabelPickerSelection();
				}
			} else if (prev) {
				event.preventDefault();
				if (this._labelPickerItems.length) {
					this._labelPickerIndex = (this._labelPickerIndex - 1 + this._labelPickerItems.length) % this._labelPickerItems.length;
					this._renderLabelPickerSelection();
				}
			} else if (event.key === "Enter") {
				event.preventDefault();
				this._chooseLabelPickerItem(this._labelPickerIndex);
			}
		});
		this.labelPickerDialog.addEventListener("click", event => {
			if (event.target === this.labelPickerDialog) this.labelPickerDialog.close();
		});
	}

	openLabelPicker() {
		if (!this.labelPickerDialog || !this.labelPickerInput || !this.labelPickerList) return;
		this.labelPickerInput.value = "";
		this._labelPickerIndex = 0;
		this._renderLabelPickerList();
		if (!this.labelPickerDialog.open) this.labelPickerDialog.showModal();
		this.labelPickerInput.focus();
	}

	_labelPickerCandidates(query) {
		const scoped = this.scopedNotes();
		const labels = this.labelsOf(scoped);
		const counts = this.labelCounts(scoped);
		const colors = this.labelColors();
		const all = [
			{ label: null, name: "All labels", count: scoped.length, color: "default" },
			...labels.map(label => ({
				label,
				name: label,
				count: counts.get(label.toLowerCase()) || 0,
				color: colors.get(label.toLowerCase()) || "default",
			})),
		];
		const trimmed = (query || "").trim().toLowerCase();
		if (!trimmed) return all;
		const words = trimmed.split(/\s+/).filter(Boolean);
		return all.filter(entry => words.every(word => entry.name.toLowerCase().includes(word)));
	}

	_renderLabelPickerList() {
		if (!this.labelPickerList) return;
		const items = this._labelPickerCandidates(this.labelPickerInput ? this.labelPickerInput.value : "");
		this._labelPickerItems = items;
		if (this._labelPickerIndex >= items.length) this._labelPickerIndex = 0;
		if (!items.length) {
			this.labelPickerList.replaceChildren(el("p", { class: "switcher-empty" }, "No matching labels."));
			return;
		}
		const activeLower = this.label ? this.label.toLowerCase() : null;
		this.labelPickerList.replaceChildren(...items.map((entry, idx) => {
			const isCurrent = entry.label === null
				? activeLower === null
				: entry.label.toLowerCase() === activeLower;
			return el("button", {
				type: "button",
				class: "switcher-item" + (isCurrent ? " current" : ""),
				role: "option",
				"aria-selected": String(idx === this._labelPickerIndex),
				dataset: { labelColor: entry.color },
				onmouseenter: () => { this._labelPickerIndex = idx; this._renderLabelPickerSelection(); },
				onclick: () => this._chooseLabelPickerItem(idx),
			},
				el("span", { class: "label-dot" }),
				el("span", { class: "switcher-title" }, entry.name),
				el("span", { class: "switcher-meta" }, `${entry.count} ${entry.count === 1 ? "note" : "notes"}`));
		}));
	}

	_renderLabelPickerSelection() {
		if (!this.labelPickerList) return;
		const children = this.labelPickerList.children || [];
		for (let i = 0; i < children.length; i++) {
			children[i].setAttribute("aria-selected", String(i === this._labelPickerIndex));
		}
		const active = children[this._labelPickerIndex];
		if (active && typeof active.scrollIntoView === "function") active.scrollIntoView({ block: "nearest" });
	}

	_chooseLabelPickerItem(index) {
		const entry = this._labelPickerItems[index];
		if (!entry) return;
		if (this.labelPickerDialog && this.labelPickerDialog.open) this.labelPickerDialog.close();
		if (typeof location !== "undefined" && typeof currentView === "function" && currentView() !== "notes") {
			location.hash = "#/notes";
		}
		this._selectLabelFilter(entry.label, { focusCard: true });
	}

	_bindSwitcher() {
		if (!this.switcherDialog || !this.switcherInput || !this.switcherList) return;
		this.switcherInput.addEventListener("input", () => {
			this._switcherIndex = 0;
			this._renderSwitcherList();
		});
		this.switcherInput.addEventListener("keydown", event => {
			if (event.isComposing) return;
			const next = event.key === "ArrowDown" || (event.ctrlKey && (event.key === "j" || event.key === "n"));
			const prev = event.key === "ArrowUp" || (event.ctrlKey && (event.key === "k" || event.key === "p"));
			if (next) {
				event.preventDefault();
				if (this._switcherItems.length) {
					this._switcherIndex = (this._switcherIndex + 1) % this._switcherItems.length;
					this._renderSwitcherSelection();
				}
			} else if (prev) {
				event.preventDefault();
				if (this._switcherItems.length) {
					this._switcherIndex = (this._switcherIndex - 1 + this._switcherItems.length) % this._switcherItems.length;
					this._renderSwitcherSelection();
				}
			} else if (event.key === "Enter") {
				event.preventDefault();
				this._chooseSwitcherItem(this._switcherIndex);
			}
		});
		this.switcherDialog.addEventListener("click", event => {
			if (event.target === this.switcherDialog) this.switcherDialog.close();
		});
	}

	openSwitcher() {
		if (!this.switcherDialog || !this.switcherInput || !this.switcherList) return;
		this.switcherInput.value = "";
		this._switcherIndex = 0;
		this._renderSwitcherList();
		if (!this.switcherDialog.open) this.switcherDialog.showModal();
		this.switcherInput.focus();
	}

	_switcherCandidates(query) {
		const active = this.store.items.filter(note => !note.archived);
		const archived = this.store.items.filter(note => !!note.archived);
		const sortNotes = list => [...list].sort((a, b) => (priorityRank(b) - priorityRank(a)) || ((b.updatedAt || 0) - (a.updatedAt || 0)));
		const ordered = [
			...sortNotes(active.filter(note => note.pinned)),
			...sortNotes(active.filter(note => !note.pinned)),
			...sortNotes(archived),
		];
		const trimmed = (query || "").trim();
		return trimmed ? ordered.filter(note => noteMatches(note, trimmed)) : ordered;
	}

	_renderSwitcherList() {
		if (!this.switcherList) return;
		const items = this._switcherCandidates(this.switcherInput ? this.switcherInput.value : "");
		this._switcherItems = items;
		if (this._switcherIndex >= items.length) this._switcherIndex = 0;
		if (!items.length) {
			this.switcherList.replaceChildren(el("p", { class: "switcher-empty" }, "No matching notes."));
			return;
		}
		const colors = this.labelColors();
		const currentId = this.draft ? this.draft.id : null;
		this.switcherList.replaceChildren(...items.map((note, idx) => {
			const metaParts = [];
			if (note.pinned) metaParts.push("Pinned");
			if (note.archived) metaParts.push("Archived");
			if (note.labels && note.labels.length) metaParts.push(note.labels.join(", "));
			return el("button", {
				type: "button",
				class: "switcher-item" + (note.id === currentId ? " current" : ""),
				role: "option",
				"aria-selected": String(idx === this._switcherIndex),
				dataset: { color: effectiveNoteColor(note, colors) },
				onmouseenter: () => { this._switcherIndex = idx; this._renderSwitcherSelection(); },
				onclick: () => this._chooseSwitcherItem(idx),
			},
				el("span", { class: "switcher-swatch" }),
				el("span", { class: "switcher-title" }, noteHeading(note)),
				metaParts.length ? el("span", { class: "switcher-meta" }, metaParts.join(" · ")) : null);
		}));
	}

	_renderSwitcherSelection() {
		if (!this.switcherList) return;
		const children = this.switcherList.children || [];
		for (let i = 0; i < children.length; i++) {
			children[i].setAttribute("aria-selected", String(i === this._switcherIndex));
		}
		const active = children[this._switcherIndex];
		if (active && typeof active.scrollIntoView === "function") active.scrollIntoView({ block: "nearest" });
	}

	_chooseSwitcherItem(index) {
		const note = this._switcherItems[index];
		if (!note) return;
		if (this.switcherDialog && this.switcherDialog.open) this.switcherDialog.close();
		if (this.draft) {
			if (this.draft.id === note.id) return;
			this._saveDraft();
		}
		if (!!note.archived !== this.archived) this.setView(!!note.archived);
		if (typeof location !== "undefined") location.hash = "#/notes";
		const fresh = this.store.get(note.id);
		if (fresh) this._edit(structuredClone(fresh), false);
	}

	/* Side by side, the preview scrolls along with the text, to the same place proportionally. */
	_followScroll(source) {
		if (!this._part("body").classList.contains("split")) return;
		const preview = this._part("preview");
		const range = source.scrollHeight - source.clientHeight;
		preview.scrollTop = range > 0 ? source.scrollTop / range * (preview.scrollHeight - preview.clientHeight) : 0;
	}

	_textChanged(value) {
		if (!this.draft) return;
		this.draft.text = value;
		this._autosize();
		// Keep the side-by-side preview current, without redrawing a long note on every key.
		clearTimeout(this.previewTimer);
		this.previewTimer = setTimeout(() => this._renderPreview(), 120);
		this._scheduleAutosave();
	}

	/* Apply one toolbar action to the selection in the note text, as Markdown (see src/markdown/format.js). */
	_format(kind) {
		const editor = this._text;
		const [start, end] = editor.selection;
		const edit = formatEdit(kind, editor.value, start, end);
		if (!edit) return;
		editor.focus();
		editor.replace(edit.start, edit.end, edit.insert, edit.selStart, edit.selEnd);
	}

	/* The note as it would be stored: trimmed title, no empty checklist entries, calendar fields only when on it. */
	_normalized(draft) {
		const note = structuredClone(draft);
		note.title = (note.title || "").trim();
		note.type = noteKind(note);
		if (note.type === "list") {
			note.text = "";
			note.items = note.items.filter(item => item.text.trim());
			// An entry ticked for the calendar but left without a date isn't on it.
			for (const item of note.items) if (item.calendar && !item.due) clearTask(item);
		} else {
			note.items = [];
		}
		if (!note.calendar || !note.due) clearTask(note);
		const prio = normalizePriority(note.priority);
		if (prio) note.priority = prio;
		else delete note.priority;
		if (note.archived && !isDefaultNote(note)) {
			note.archived = true;
			note.pinned = false;
		} else {
			delete note.archived;
		}
		return note;
	}

	_toggleArchiveDraft() {
		if (!this.draft || isDefaultNote(this.draft)) return;
		const id = this.draft.id;
		const wasPinned = !!this.draft.pinned;
		if (!this.draft.archived) {
			this.draft.archived = true;
			this.draft.pinned = false;
			this.dialog.close();
			const saved = this.store.get(id);
			if (saved && saved.archived) this._announceArchive(id, true, wasPinned);
			return;
		}
		delete this.draft.archived;
		this._renderDraft();
		this._autosave();
		this._announceArchive(id, false, false);
	}

	_scheduleAutosave() {
		if (!this.draft) return;
		clearTimeout(this.autosaveTimer);
		this._renderSyncIndicators();
		this.autosaveTimer = setTimeout(() => this._autosave(), 1000);
	}

	/* Store the open note as it stands, if it changed. It stays open; closing it still saves (and settles the calendar). */
	_autosave() {
		clearTimeout(this.autosaveTimer);
		const draft = this.draft;
		if (!draft) return;
		const note = this._normalized(draft);
		if (isBlankNote(note) && !isDefaultNote(note)) return;   // nothing worth keeping yet
		const json = JSON.stringify(note);
		if (json === this.lastSaved) return;
		const saving = this.store.upsert(note);   // a copy: the store keeps what it's given
		this.lastSaved = json;
		this.draftIsNew = false;   // it exists now, so emptying it and closing deletes it
		const archiveButton = this._part("archive-button");
		if (archiveButton) archiveButton.hidden = isDefaultNote(draft);
		this._part("delete").hidden = isDefaultNote(draft);
		const edited = this._part("edited");
		if (!this.store.doc.remote) {
			edited.textContent = "Saved locally";
			this._renderSyncIndicators();
			return;
		}
		edited.textContent = "Saving…";
		this._renderSyncIndicators();
		const savedId = draft.id;
		saving.then(ok => {
			if (!this.draft || this.draft.id !== savedId) return;
			edited.textContent = ok ? "Saved" : "Saved offline · will sync";
			this._renderSyncIndicators();
		});
	}

	_saveDraft() {
		clearTimeout(this.autosaveTimer);
		const draft = this.draft;
		if (!draft) return;
		this.draft = null;
		const note = this._normalized(draft);
		if (isBlankNote(note) && !isDefaultNote(note)) {
			if (!this.draftIsNew) this.store.remove(note.id);
			return;
		}
		const json = JSON.stringify(note);
		if (json === this.openedAs && this.lastSaved === this.openedAs) return;   // untouched
		if (json !== this.lastSaved) this.store.upsert(note);
		// Apply the suggested/committed rules to whatever this note has on the calendar.
		settleSchedule(this.calendarEntries([note]).map(task => task.id));
	}
}

const notebook = new Notebook().init();
globalThis.notebook = notebook;
