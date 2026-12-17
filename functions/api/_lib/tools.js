import {
    toYMD, toLocalISO, parseLocal, startOfDay, addDays, eventBounds, setTaskDone, expandEvents,
    normalizeAllowedDays, normalizeTimeWindow, nextAllowedDate, isMovingTask,
    TODO_NOTE_ID, isDefaultNote, noteHeading, normalizePriority, labelColorMap, effectiveNoteColor, noteColorToEventColor,
    calendarLinkOf, linkedEventsFor, linkedTaskFromDue, syncCompletionToNote, syncCompletionToEvents,
} from './core.js';
import { ToolError, loadWorkspace, mutate, listHistory, undo } from './workspace.js';

/*
 * The tools the MCP server offers (see ../mcp.js). Each has the scope a token needs to use it:
 * read < suggest < manage. On top of that, a "suggest" token may only touch suggested tasks -
 * committing a task to a fixed time, changing a committed one, and deleting need "manage".
 *
 * All dates are the user's local wall-clock time: "YYYY-MM-DD" or "YYYY-MM-DDTHH:MM".
 */

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const isDate = value => typeof value === 'string' && DATE.test(value) && toYMD(parseLocal(value)) === value;
const isDateTime = value => typeof value === 'string' && DATETIME.test(value) && toLocalISO(parseLocal(value)) === value;

const REPEATS = ['none', 'daily', 'weekly', 'monthly', 'yearly'];
const STATUSES = ['suggested', 'committed'];
const EVENT_TYPES = ['event', 'task'];
const EVENT_COLORS = ['green', 'blue', 'teal', 'purple', 'orange', 'rose', 'red', 'slate'];
const NOTE_COLORS = ['default', 'red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple'];
const PRIORITIES = ['none', 'low', 'medium', 'high'];
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const randomEventColor = () => EVENT_COLORS[Math.floor(Math.random() * EVENT_COLORS.length)];
const todayOf = ctx => startOfDay(parseLocal(ctx.now));

/* ---------- Argument checks ---------- */

function text(args, key, { max = 200, required = false } = {}) {
    const value = args[key];
    if (value === undefined || value === null) {
        if (required) throw new ToolError(`“${key}” is required.`);
        return undefined;
    }
    if (typeof value !== 'string') throw new ToolError(`“${key}” must be text.`);
    if (value.length > max) throw new ToolError(`“${key}” is too long (at most ${max} characters).`);
    if (required && !value.trim()) throw new ToolError(`“${key}” can't be empty.`);
    return value;
}

function choice(args, key, options) {
    const value = args[key];
    if (value === undefined || value === null) return undefined;
    if (!options.includes(value)) throw new ToolError(`“${key}” must be one of: ${options.join(', ')}.`);
    return value;
}

function when(args, key, { required = false, dateOnly = false } = {}) {
    const value = args[key];
    if (value === undefined || value === null || value === '') {
        if (required) throw new ToolError(`“${key}” is required.`);
        return value === '' ? '' : undefined;
    }
    if (isDate(value) || (!dateOnly && isDateTime(value))) return value;
    throw new ToolError(`“${key}” must be a real date as ${dateOnly ? 'YYYY-MM-DD' : 'YYYY-MM-DD (all day) or YYYY-MM-DDTHH:MM (local time)'}.`);
}

function labels(args) {
    if (args.labels === undefined || args.labels === null) return undefined;
    if (!Array.isArray(args.labels) || args.labels.length > 10 || args.labels.some(label => typeof label !== 'string' || !label.trim() || label.length > 40)) {
        throw new ToolError('“labels” must be a list of up to 10 short texts.');
    }
    return [...new Set(args.labels.map(label => label.trim()))];
}

function requireManage(ctx, action) {
    if (!ctx.auth.scopes.includes('manage')) {
        throw new ToolError(`This token can only work with suggested tasks. ${action} needs a token with the “manage” access level, which the user creates in Minuet under Settings.`);
    }
}

/* ---------- Shared pieces ---------- */

const repeatOf = source => (source.repeat && source.repeat.freq) || 'none';
const statusOf = source => source.status === 'committed' ? 'committed' : 'suggested';

/* Resolve optional note_id / todo_id link arguments against the workspace draft. */
function resolveLinkArgs(draft, args) {
    const rawNoteId = args.note_id;
    const rawTodoId = args.todo_id;
    if (rawNoteId === undefined && rawTodoId === undefined) return { provided: false, link: null };
    if (rawNoteId === '' && (rawTodoId === undefined || rawTodoId === '')) return { provided: true, link: null };
    const noteId = rawNoteId === undefined ? null : text(args, 'note_id');
    const todoId = rawTodoId === undefined ? null : text(args, 'todo_id');
    if (todoId) {
        const note = findChecklist(draft, noteId || TODO_NOTE_ID);
        const item = (note.items || []).find(candidate => candidate.id === todoId);
        if (!item) throw new ToolError(`“${note.title || note.id}” has no entry with id “${todoId}”.`);
        return { provided: true, link: { noteId: note.id, itemId: item.id } };
    }
    if (!noteId) return { provided: true, link: null };
    const note = findNote(draft, noteId);
    return { provided: true, link: { noteId: note.id } };
}

/*
 * Apply optional calendar arguments (due, repeat, status) on a note or checklist item by creating,
 * updating, or removing a real linked calendar task in draft.events. Returns affected task ids.
 */
function applyLinkedTaskArgs(ctx, draft, link, { title, priority = '', done = false, color = null, newTaskId }, args) {
    const due = when(args, 'due');
    const repeat = choice(args, 'repeat', REPEATS);
    const status = choice(args, 'status', STATUSES);
    if (due === undefined && repeat === undefined && status === undefined) return [];

    const existing = linkedEventsFor(draft.events, link.noteId, link.itemId || null);
    if (due === '') {
        if (existing.some(ev => ev.status === 'committed')) requireManage(ctx, 'Taking a committed task off the calendar');
        const removeIds = new Set(existing.map(ev => ev.id));
        draft.events = draft.events.filter(ev => !removeIds.has(ev.id));
        return [];
    }
    const target = existing[0] || null;
    if (!target) {
        if (due === undefined) {
            throw new ToolError('Give a “due” date to put this on the calendar before setting “repeat” or “status”.');
        }
        if (status === 'committed') requireManage(ctx, 'Committing a task to a fixed time');
        const created = linkedTaskFromDue(newTaskId, {
            due,
            repeat: repeat && repeat !== 'none' ? { freq: repeat, until: null } : null,
            status: status || 'suggested',
        }, {
            title,
            link,
            priority,
            done,
            color: (color && EVENT_COLORS.includes(color) ? color : null) || randomEventColor(),
        });
        draft.events.push(created);
        return [created.id];
    }

    const wasCommitted = target.status === 'committed';
    if ((due !== undefined || repeat !== undefined) && wasCommitted) requireManage(ctx, 'Changing a committed task');
    if (status !== undefined && status !== statusOf(target)) {
        requireManage(ctx, status === 'committed' ? 'Committing a task to a fixed time' : 'Changing a committed task');
    }
    const next = { ...target };
    if (due !== undefined) {
        const timed = due.includes('T');
        const startDate = parseLocal(due);
        next.allDay = !timed;
        next.start = due;
        next.end = timed ? toLocalISO(new Date(startDate.getTime() + 30 * 60 * 1000)) : due;
        if (due !== target.start) {
            next.exdates = [];
            delete next.moves;
        }
    }
    if (repeat !== undefined && repeat !== repeatOf(target)) {
        next.repeat = repeat === 'none' ? null : { freq: repeat, until: null };
        next.exdates = [];
        delete next.moves;
        if (next.type === 'task') {
            if (next.repeat) {
                delete next.done;
                next.completed = [];
            } else {
                delete next.completed;
                next.done = !!done;
            }
        }
    }
    if (status !== undefined) next.status = status;
    draft.events = draft.events.map(ev => ev.id === target.id ? next : ev);
    return [next.id];
}

/* Parse and validate moving/allowed_days/window_start/window_end arguments for a calendar item. */
function applyMovingArgs(target, args) {
    const hasMovingArg = args.moving !== undefined;
    const hasDaysArg = args.allowed_days !== undefined;
    const hasWindowArg = args.window_start !== undefined || args.window_end !== undefined;
    if (hasMovingArg && typeof args.moving !== 'boolean') throw new ToolError('“moving” must be true or false.');
    if (target.type !== 'task') {
        if (hasMovingArg || hasDaysArg || hasWindowArg) {
            throw new ToolError('“moving”, “allowed_days”, and “window_start”/“window_end” are only for calendar tasks (pass type: "task").');
        }
        delete target.moving;
        delete target.allowedDays;
        delete target.window;
        return;
    }
    if (hasMovingArg) {
        if (args.moving) target.moving = true;
        else {
            delete target.moving;
            delete target.allowedDays;
            delete target.window;
        }
    }
    if (!target.moving) {
        if (hasDaysArg || hasWindowArg) {
            throw new ToolError('“allowed_days” and “window_start”/“window_end” are only for moving tasks (pass moving: true).');
        }
        delete target.moving;
        delete target.allowedDays;
        delete target.window;
        return;
    }
    if (hasDaysArg) {
        if (!Array.isArray(args.allowed_days)) throw new ToolError('“allowed_days” must be a list of weekdays (sun, mon, tue, wed, thu, fri, sat).');
        const mapped = [];
        for (const raw of args.allowed_days) {
            if (typeof raw !== 'string') throw new ToolError('“allowed_days” entries must be weekday names (sun..sat).');
            const idx = WEEKDAYS.indexOf(raw.trim().toLowerCase());
            if (idx === -1) throw new ToolError(`Unknown weekday “${raw}” in “allowed_days”. Use: ${WEEKDAYS.join(', ')}.`);
            mapped.push(idx);
        }
        const normDays = normalizeAllowedDays(mapped);
        if (normDays) target.allowedDays = normDays;
        else delete target.allowedDays;
    }
    if (hasWindowArg) {
        const rawStart = args.window_start === undefined ? (target.window && target.window.start) || '' : args.window_start;
        const rawEnd = args.window_end === undefined ? (target.window && target.window.end) || '' : args.window_end;
        if (typeof rawStart !== 'string' || typeof rawEnd !== 'string') {
            throw new ToolError('“window_start” and “window_end” must be HH:MM times (or "" to clear).');
        }
        if (rawStart === '' && rawEnd === '') {
            delete target.window;
        } else {
            if (!TIME.test(rawStart) || !TIME.test(rawEnd)) {
                throw new ToolError('“window_start” and “window_end” must both be HH:MM (or both "" to clear).');
            }
            const normWin = normalizeTimeWindow({ start: rawStart, end: rawEnd });
            if (!normWin) throw new ToolError('“window_end” must be after “window_start”.');
            target.window = normWin;
        }
    }
    if (target.window && !target.allDay) {
        const startDate = target.start.slice(0, 10);
        const endDate = target.end.slice(0, 10);
        const startTime = target.start.slice(11, 16);
        const endTime = target.end.slice(11, 16);
        if (startDate !== endDate || startTime < target.window.start || endTime > target.window.end) {
            throw new ToolError('A timed moving task\'s start and end must fit inside its time window.');
        }
    }
}

const eventView = event => {
    const link = calendarLinkOf(event);
    const moving = isMovingTask(event);
    const allowedDays = moving ? normalizeAllowedDays(event.allowedDays) : null;
    const win = moving ? normalizeTimeWindow(event.window) : null;
    return {
        id: event.id,
        type: event.type === 'task' ? 'task' : 'event',
        title: event.title || '',
        start: event.start,
        end: event.end,
        all_day: !!event.allDay,
        repeat: repeatOf(event),
        ...(event.repeat && event.repeat.until ? { until: event.repeat.until } : {}),
        status: statusOf(event),
        priority: normalizePriority(event.priority) || 'none',
        color: event.color || EVENT_COLORS[0],
        ...(event.type === 'task' ? {
            moving,
            ...(allowedDays ? { allowed_days: allowedDays.map(d => WEEKDAYS[d]) } : {}),
            ...(win ? { window_start: win.start, window_end: win.end } : {}),
            ...(event.repeat ? { completed: event.completed || [] } : { done: !!event.done }),
        } : {}),
        ...(event.description ? { description: event.description } : {}),
        ...(link ? { note_id: link.noteId, ...(link.itemId ? { todo_id: link.itemId } : {}) } : {}),
    };
};

const entryView = (note, item, events = []) => {
    const linked = linkedEventsFor(events, note.id, item.id);
    return {
        id: item.id,
        text: item.text,
        done: !!item.done,
        ...(linked.length ? { calendar_events: linked.map(eventView) } : {}),
    };
};

/* "checklist", "markdown", or "text" (plain notes, and older ones stored as "text", which the app shows as Markdown if they use it). */
const kindOf = note => ({ list: 'checklist', markdown: 'markdown' })[note.type] || 'text';

const noteView = (note, events = []) => {
    const linked = linkedEventsFor(events, note.id);
    return {
        id: note.id,
        title: note.title || '',
        type: kindOf(note),
        ...(note.type === 'list' ? { entries: (note.items || []).map(item => entryView(note, item, events)) } : { text: note.text || '' }),
        labels: note.labels || [],
        color: note.color || 'default',
        priority: normalizePriority(note.priority) || 'none',
        pinned_to_home: !!note.pinned,
        archived: !!note.archived,
        ...(linked.length ? { calendar_events: linked.map(eventView) } : {}),
    };
};

function findNote(draft, id) {
    const note = draft.notes.find(candidate => candidate.id === id);
    if (!note) throw new ToolError(`There is no note with id “${id}”. Use list_notes to see the notes.`);
    return note;
}

function findChecklist(draft, noteId) {
    const note = findNote(draft, noteId || TODO_NOTE_ID);
    if (note.type !== 'list') throw new ToolError(`“${note.title || note.id}” is a text note, not a checklist.`);
    return note;
}

const replaceNote = (draft, note) => { draft.notes = draft.notes.map(existing => existing.id === note.id ? note : existing); };

/* Start and end for an event from the arguments, keeping `previous`' length when only the start moves. */
function eventTimes(args, previous) {
    const start = when(args, 'start', { required: !previous });
    let end = when(args, 'end');
    if (start === undefined && end === undefined) return {};
    const newStart = start || previous.start;
    const allDay = isDate(newStart);
    if (end === undefined) {
        if (previous && !!previous.allDay === allDay) {
            const before = eventBounds(previous);
            const lengthMs = before.end - before.start;
            end = allDay
                ? toYMD(addDays(parseLocal(newStart), Math.round(lengthMs / 86400000) - 1))
                : toLocalISO(new Date(parseLocal(newStart).getTime() + lengthMs));
        } else {
            end = allDay ? newStart : toLocalISO(new Date(parseLocal(newStart).getTime() + 60 * 60 * 1000));
        }
    }
    if (isDate(end) !== allDay) throw new ToolError('“start” and “end” must both be dates (an all-day event) or both be date-times.');
    if (allDay ? end < newStart : end <= newStart) throw new ToolError('“end” must be after “start”.');
    return { start: newStart, end, allDay };
}

const whenSchema = description => ({ type: 'string', description });
const TASK_PROPERTIES = {
    due: whenSchema('When it is on the calendar: YYYY-MM-DD (all day) or YYYY-MM-DDTHH:MM (local time; takes 30 minutes). Pass "" to take it off the calendar.'),
    repeat: { type: 'string', enum: REPEATS },
    status: { type: 'string', enum: STATUSES, description: 'suggested (default; may overlap others and be moved) or committed (fixed; needs the manage access level).' },
};

/* ---------- Tools ---------- */

export const TOOLS = [
    {
        name: 'get_context',
        title: 'Get workspace context',
        scope: 'read',
        description: 'Start here. Returns the current local date and time, the user\'s time zone, what this token may do, the scheduling rules, and the labels in use.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        async run(ctx) {
            const { notes, events } = await loadWorkspace(ctx.db, ctx.userId);
            const activeNotes = notes.filter(note => !note.archived);
            const now = parseLocal(ctx.now);
            return {
                now: ctx.now,
                weekday: now.toLocaleDateString('en', { weekday: 'long' }),
                time_zone: ctx.timezone || 'not set (times are treated as UTC until the user sets it in Minuet under Settings)',
                access: ctx.auth.scopes,
                date_format: 'All times are local wall-clock: YYYY-MM-DD for all-day, YYYY-MM-DDTHH:MM for timed. Never send UTC or offsets.',
                rules: [
                    'Every calendar task is suggested or committed. New tasks are suggested unless asked otherwise.',
                    'Suggested tasks may overlap. Only one committed task can hold a time.',
                    'When a committed task lands on suggested ones they are moved to the next free time that day, or taken off the calendar if the day is full. Write tools report this under "adjustments".',
                    'All-day tasks never clash.',
                    'Everything on the calendar is a calendar event or calendar task (type: "task"), which may optionally link to a note (note_id) or a checklist entry (note_id + todo_id).',
                    'Calendar tasks track completion (per occurrence when repeating) and are fixed by default (they stay on their scheduled date). Pass moving: true for a moving task that rolls forward day by day until completed, optionally restricted to allowed_days (sun..sat) and a window_start..window_end HH:MM completion window. Completion of a non-repeating task linked to a checklist entry syncs both ways.',
                ],
                counts: {
                    notes: activeNotes.length,
                    archived_notes: notes.length - activeNotes.length,
                    events: events.length,
                    open_todos: (notes.find(note => note.id === TODO_NOTE_ID).items || []).filter(item => !item.done).length,
                },
                labels: [...new Set(activeNotes.flatMap(note => note.labels || []))].sort(),
            };
        },
    },
    {
        name: 'list_schedule',
        title: 'List schedule',
        scope: 'read',
        description: 'Everything on the calendar between two dates (inclusive, at most 92 days): events, notes and to-dos, with repeating tasks expanded into their occurrences.',
        inputSchema: {
            type: 'object',
            properties: { from: whenSchema('First day, YYYY-MM-DD.'), to: whenSchema('Last day, YYYY-MM-DD.') },
            required: ['from', 'to'],
            additionalProperties: false,
        },
        async run(ctx, args) {
            const from = when(args, 'from', { required: true, dateOnly: true });
            const to = when(args, 'to', { required: true, dateOnly: true });
            if (to < from) throw new ToolError('“to” must not be before “from”.');
            const end = addDays(parseLocal(to), 1);
            if ((end - parseLocal(from)) / 86400000 > 93) throw new ToolError('Ask for at most 92 days at a time.');
            const { events } = await loadWorkspace(ctx.db, ctx.userId);
            const today = todayOf(ctx);
            return {
                occurrences: expandEvents(events, parseLocal(from), end, today).map(({ event: task, start, end: finish, key, done, rolledOver }) => {
                    const link = calendarLinkOf(task);
                    const prio = normalizePriority(task.priority);
                    const moving = isMovingTask(task);
                    const allowedDays = moving ? normalizeAllowedDays(task.allowedDays) : null;
                    const win = moving ? normalizeTimeWindow(task.window) : null;
                    return {
                        task_id: task.id,
                        kind: task.type === 'task' ? 'task' : 'event',
                        title: task.title || '(No title)',
                        start: task.allDay ? toYMD(start) : toLocalISO(start),
                        end: task.allDay ? toYMD(addDays(finish, -1)) : toLocalISO(finish),
                        all_day: !!task.allDay,
                        status: statusOf(task),
                        ...(prio ? { priority: prio } : {}),
                        ...(task.repeat ? { repeat: task.repeat.freq, occurrence: key } : {}),
                        ...(task.type === 'task' ? {
                            done: !!done,
                            moving,
                            ...(allowedDays ? { allowed_days: allowedDays.map(d => WEEKDAYS[d]) } : {}),
                            ...(win ? { window_start: win.start, window_end: win.end } : {}),
                            ...(rolledOver ? { rescheduled_from: key } : {}),
                        } : {}),
                        ...(link ? { note_id: link.noteId, ...(link.itemId ? { todo_id: link.itemId } : {}) } : {}),
                    };
                }),
            };
        },
    },
    {
        name: 'find_free_time',
        title: 'Find free time',
        scope: 'read',
        description: 'Free slots of at least the given length between two dates (inclusive, at most 31 days), within the given hours of each day. Past times today are skipped.',
        inputSchema: {
            type: 'object',
            properties: {
                from: whenSchema('First day, YYYY-MM-DD.'),
                to: whenSchema('Last day, YYYY-MM-DD.'),
                duration_minutes: { type: 'integer', minimum: 5, maximum: 1440 },
                earliest: { type: 'string', description: 'Start of the usable day, HH:MM. Default 08:00.' },
                latest: { type: 'string', description: 'End of the usable day, HH:MM. Default 20:00.' },
                avoid: { type: 'string', enum: ['all', 'committed'], description: 'all (default): avoid every timed task. committed: only avoid committed tasks, i.e. where a committed task could go.' },
            },
            required: ['from', 'to', 'duration_minutes'],
            additionalProperties: false,
        },
        async run(ctx, args) {
            const from = when(args, 'from', { required: true, dateOnly: true });
            const to = when(args, 'to', { required: true, dateOnly: true });
            const minutes = args.duration_minutes;
            if (!Number.isInteger(minutes) || minutes < 5 || minutes > 1440) throw new ToolError('“duration_minutes” must be a whole number from 5 to 1440.');
            const earliest = args.earliest ?? '08:00';
            const latest = args.latest ?? '20:00';
            if (!TIME.test(earliest) || !TIME.test(latest) || latest <= earliest) throw new ToolError('“earliest” and “latest” must be HH:MM, with latest after earliest.');
            const avoid = choice(args, 'avoid', ['all', 'committed']) || 'all';
            if (to < from) throw new ToolError('“to” must not be before “from”.');
            if ((parseLocal(to) - parseLocal(from)) / 86400000 > 31) throw new ToolError('Ask for at most 31 days at a time.');

            const { events } = await loadWorkspace(ctx.db, ctx.userId);
            const tasks = events.filter(task => !task.allDay && (avoid === 'all' || task.status === 'committed'));
            const busy = expandEvents(tasks, parseLocal(from), addDays(parseLocal(to), 1), todayOf(ctx)).filter(o => !o.done);
            const now = parseLocal(ctx.now);
            const slots = [];
            for (let day = parseLocal(from); toYMD(day) <= to && slots.length < 60; day = addDays(day, 1)) {
                const windowEnd = parseLocal(`${toYMD(day)}T${latest}`);
                let cursor = parseLocal(`${toYMD(day)}T${earliest}`);
                if (now > cursor) cursor = new Date(Math.ceil(now.getTime() / 300000) * 300000);   // next 5 minutes
                const dayBusy = busy.filter(o => o.start < windowEnd && o.end > cursor).sort((a, b) => a.start - b.start);
                for (const block of [...dayBusy, { start: windowEnd, end: windowEnd }]) {
                    if (block.start - cursor >= minutes * 60000) slots.push({ start: toLocalISO(cursor), end: toLocalISO(block.start) });
                    if (block.end > cursor) cursor = block.end;
                }
            }
            return { duration_minutes: minutes, free: slots };
        },
    },
    {
        name: 'list_notes',
        title: 'List notes',
        scope: 'read',
        description: 'The user\'s notes, in brief. Returns active notes by default; pass archived: true for archived notes. Optionally filter by words they contain or by label. Use get_note for the full text or entries.',
        inputSchema: {
            type: 'object',
            properties: {
                query: { type: 'string' },
                label: { type: 'string' },
                archived: { type: 'boolean', description: 'false (default): active notes only. true: archived notes only.' },
            },
            additionalProperties: false,
        },
        async run(ctx, args) {
            if (args.archived !== undefined && typeof args.archived !== 'boolean') throw new ToolError('“archived” must be true or false.');
            const wantArchived = args.archived === true;
            const words = (text(args, 'query') || '').toLowerCase().split(/\s+/).filter(Boolean);
            const label = (text(args, 'label') || '').toLowerCase();
            const { notes, events } = await loadWorkspace(ctx.db, ctx.userId);
            const matches = note => {
                if (!!note.archived !== wantArchived) return false;
                const haystack = [note.title, note.text, ...(note.items || []).map(item => item.text), ...(note.labels || [])].join('\n').toLowerCase();
                return words.every(word => haystack.includes(word)) && (!label || (note.labels || []).some(l => l.toLowerCase() === label));
            };
            return {
                notes: notes.filter(matches).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).map(note => {
                    const linked = linkedEventsFor(events, note.id);
                    return {
                        id: note.id,
                        title: note.title || '',
                        type: kindOf(note),
                        ...(note.type === 'list'
                            ? { entries: (note.items || []).length, open_entries: (note.items || []).filter(item => !item.done).length }
                            : { preview: (note.text || '').slice(0, 200) }),
                        labels: note.labels || [],
                        priority: normalizePriority(note.priority) || 'none',
                        pinned_to_home: !!note.pinned,
                        archived: !!note.archived,
                        ...(linked.length ? { calendar_events: linked.map(eventView) } : {}),
                    };
                }),
            };
        },
    },
    {
        name: 'get_note',
        title: 'Get note',
        scope: 'read',
        description: 'One note in full: its text, or its checklist entries with their ids, plus any linked calendar events/tasks.',
        inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
        async run(ctx, args) {
            const ws = await loadWorkspace(ctx.db, ctx.userId);
            return noteView(findNote(ws, text(args, 'id', { required: true })), ws.events);
        },
    },
    {
        name: 'list_todos',
        title: 'List to-dos',
        scope: 'read',
        description: 'The user\'s to-do list (the checklist on the Pomodoro page), including which to-do they are working on now and any linked calendar tasks.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        async run(ctx) {
            const ws = await loadWorkspace(ctx.db, ctx.userId);
            const note = findNote(ws, TODO_NOTE_ID);
            return { note_id: note.id, working_on: note.current || null, todos: (note.items || []).map(item => entryView(note, item, ws.events)) };
        },
    },
    {
        name: 'list_history',
        title: 'List change history',
        scope: 'read',
        description: 'Recent changes made through access tokens (newest first), each with an id that undo_change accepts.',
        inputSchema: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 100 } }, additionalProperties: false },
        async run(ctx, args) {
            return { changes: await listHistory(ctx.db, ctx.userId, Number.isInteger(args.limit) ? Math.min(args.limit, 100) : 20) };
        },
    },
    {
        name: 'add_event',
        title: 'Add calendar event or task',
        scope: 'suggest',
        description: 'Add a calendar event or task (pass type: "task" for a completable task; tasks are fixed by default, or pass moving: true to roll forward day by day until done). Give start as YYYY-MM-DD for all-day or YYYY-MM-DDTHH:MM for timed (end defaults to one hour later).',
        inputSchema: {
            type: 'object',
            properties: {
                type: { type: 'string', enum: EVENT_TYPES, description: 'event (default) or task.' },
                title: { type: 'string' },
                start: whenSchema('YYYY-MM-DD or YYYY-MM-DDTHH:MM.'),
                end: whenSchema('Same form as start. For all-day entries this is the last day.'),
                repeat: { type: 'string', enum: REPEATS },
                until: whenSchema('Last date a repeating entry occurs, YYYY-MM-DD.'),
                status: TASK_PROPERTIES.status,
                priority: { type: 'string', enum: PRIORITIES, description: 'none (default), low, medium, or high.' },
                done: { type: 'boolean', description: 'For a non-repeating task only: whether it is already completed.' },
                moving: { type: 'boolean', description: 'For tasks only: false (default, fixed on its date) or true (rolls forward day by day until completed).' },
                allowed_days: { type: 'array', items: { type: 'string', enum: WEEKDAYS }, description: 'For moving tasks only: allowed weekdays (sun..sat). Omit or pass all 7 for every day.' },
                window_start: { type: 'string', description: 'For moving tasks only: earliest HH:MM completion time (requires window_end).' },
                window_end: { type: 'string', description: 'For moving tasks only: latest HH:MM completion time (requires window_start).' },
                description: { type: 'string' },
                color: { type: 'string', enum: EVENT_COLORS, description: 'Optional; picked randomly when left out.' },
                note_id: { type: 'string', description: 'Optional. Link this calendar event/task to a note.' },
                todo_id: { type: 'string', description: 'Optional. Link to a specific checklist entry inside note_id (defaults to the To-do list when note_id is omitted).' },
            },
            required: ['title', 'start'],
            additionalProperties: false,
        },
        run(ctx, args) {
            const type = choice(args, 'type', EVENT_TYPES) || 'event';
            const repeat = choice(args, 'repeat', REPEATS) || 'none';
            const until = when(args, 'until', { dateOnly: true });
            const status = choice(args, 'status', STATUSES) || 'suggested';
            const priority = choice(args, 'priority', PRIORITIES);
            if (args.done !== undefined) {
                if (typeof args.done !== 'boolean') throw new ToolError('“done” must be true or false.');
                if (type !== 'task') throw new ToolError('“done” is only for calendar tasks (pass type: "task").');
                if (repeat !== 'none') throw new ToolError('A repeating task tracks completion per occurrence; use update_event with “occurrence” to mark one done.');
            }
            if (status === 'committed') requireManage(ctx, 'Committing a task to a fixed time');
            const eventId = crypto.randomUUID();
            const baseEvent = {
                id: eventId,
                ...(type === 'task' ? { type: 'task' } : {}),
                title: text(args, 'title', { required: true }).trim(),
                description: (text(args, 'description', { max: 5000 }) || '').trim(),
                color: choice(args, 'color', EVENT_COLORS) || randomEventColor(),
                ...(priority && priority !== 'none' ? { priority } : {}),
                ...eventTimes(args, null),
                status,
                repeat: repeat === 'none' ? null : { freq: repeat, until: until || null },
                exdates: [],
                ...(type === 'task' ? (repeat === 'none' ? { done: !!args.done } : { completed: [] }) : {}),
            };
            applyMovingArgs(baseEvent, args);
            return mutate(ctx.db, ctx.userId, ctx.actor, draft => {
                const { provided, link } = resolveLinkArgs(draft, args);
                const event = provided && link ? { ...baseEvent, link } : { ...baseEvent };
                draft.events.push(event);
                if (event.type === 'task' && !event.repeat && args.done !== undefined && link && link.itemId) {
                    const synced = syncCompletionToNote(draft.notes, event, !!args.done);
                    draft.notes = synced.notes;
                }
                return { summary: `Added ${type} “${event.title}”`, taskIds: [event.id], result: { id: event.id } };
            }, todayOf(ctx)).then(outcome => withLatest(ctx, outcome, ws => ({ event: viewOrGone(ws.events.find(e => e.id === eventId), eventView) })));
        },
    },
    {
        name: 'update_event',
        title: 'Update calendar event or task',
        scope: 'suggest',
        idempotent: true,
        description: 'Change a calendar event or task (the whole series if it repeats). Only the fields you pass change; moving start alone keeps its length. To mark one occurrence of a repeating task done/undone, pass “done” and “occurrence”.',
        inputSchema: {
            type: 'object',
            properties: {
                id: { type: 'string' },
                type: { type: 'string', enum: EVENT_TYPES },
                title: { type: 'string' },
                start: whenSchema('YYYY-MM-DD or YYYY-MM-DDTHH:MM.'),
                end: whenSchema('Same form as start.'),
                repeat: { type: 'string', enum: REPEATS },
                until: whenSchema('Last date it occurs, YYYY-MM-DD; "" for no end.'),
                status: TASK_PROPERTIES.status,
                priority: { type: 'string', enum: PRIORITIES },
                done: { type: 'boolean', description: 'For calendar tasks: mark completed or not completed.' },
                occurrence: whenSchema('For repeating tasks with “done”: the occurrence key YYYY-MM-DD from list_schedule.'),
                moving: { type: 'boolean', description: 'For tasks only: false (fixed) or true (rolls forward day by day until completed).' },
                allowed_days: { type: 'array', items: { type: 'string', enum: WEEKDAYS }, description: 'For moving tasks only: allowed weekdays (sun..sat); pass [] to allow every day.' },
                window_start: { type: 'string', description: 'For moving tasks only: earliest HH:MM completion time (pass "" with window_end "" to clear).' },
                window_end: { type: 'string', description: 'For moving tasks only: latest HH:MM completion time (pass "" with window_start "" to clear).' },
                description: { type: 'string' },
                color: { type: 'string', enum: EVENT_COLORS },
                note_id: { type: 'string', description: 'Link to a note (pass "" to unlink).' },
                todo_id: { type: 'string', description: 'Link to a checklist entry inside note_id.' },
            },
            required: ['id'],
            additionalProperties: false,
        },
        run(ctx, args) {
            const id = text(args, 'id', { required: true });
            const type = choice(args, 'type', EVENT_TYPES);
            const title = text(args, 'title');
            const description = text(args, 'description', { max: 5000 });
            const color = choice(args, 'color', EVENT_COLORS);
            const priority = choice(args, 'priority', PRIORITIES);
            const repeat = choice(args, 'repeat', REPEATS);
            const until = when(args, 'until', { dateOnly: true });
            const status = choice(args, 'status', STATUSES);
            const occurrence = when(args, 'occurrence', { dateOnly: true });
            if (args.done !== undefined && typeof args.done !== 'boolean') throw new ToolError('“done” must be true or false.');
            if (occurrence !== undefined && args.done === undefined) throw new ToolError('Pass “done” when specifying “occurrence”.');
            const today = todayOf(ctx);
            return mutate(ctx.db, ctx.userId, ctx.actor, draft => {
                const event = draft.events.find(candidate => candidate.id === id);
                if (!event) throw new ToolError(`There is no event with id “${id}”. Use list_schedule to find events.`);
                const completionOnly = args.done !== undefined && type === undefined && title === undefined && description === undefined
                    && color === undefined && priority === undefined && repeat === undefined && until === undefined && status === undefined
                    && args.start === undefined && args.end === undefined && args.note_id === undefined && args.todo_id === undefined
                    && args.moving === undefined && args.allowed_days === undefined && args.window_start === undefined && args.window_end === undefined;
                if (event.status === 'committed' && !completionOnly) requireManage(ctx, 'Changing a committed task');
                if (status === 'committed' && event.status !== 'committed') requireManage(ctx, 'Committing a task to a fixed time');
                const times = eventTimes(args, event);
                let next = { ...event, ...times };
                const resolvedLink = resolveLinkArgs(draft, args);
                if (resolvedLink.provided) {
                    if (resolvedLink.link) next.link = resolvedLink.link;
                    else delete next.link;
                }
                if (type) next.type = type;
                if (title !== undefined) next.title = title.trim();
                if (description !== undefined) next.description = description.trim();
                if (color) next.color = color;
                if (priority !== undefined) {
                    if (priority === 'none') delete next.priority;
                    else next.priority = priority;
                }
                if (status) next.status = status;
                if (repeat !== undefined) next.repeat = repeat === 'none' ? null : { freq: repeat, until: (event.repeat && event.repeat.until) || null };
                if (until !== undefined && next.repeat) next.repeat = { ...next.repeat, until: until || null };
                // Skipped, moved and completed occurrences belonged to the old times/pattern.
                if (times.start !== undefined && times.start !== event.start || repeat !== undefined && repeat !== repeatOf(event)) {
                    next.exdates = [];
                    delete next.moves;
                    if (next.type === 'task' && next.repeat) next.completed = [];
                }
                applyMovingArgs(next, args);
                if (next.type !== 'task') {
                    delete next.done;
                    delete next.completed;
                    if (args.done !== undefined) throw new ToolError('“done” is only for calendar tasks.');
                } else {
                    if (next.repeat) {
                        delete next.done;
                        if (!Array.isArray(next.completed)) next.completed = [];
                    } else {
                        delete next.completed;
                        delete next.moves;
                    }
                    if (args.done !== undefined) {
                        if (next.repeat) {
                            if (!occurrence) throw new ToolError('Pass “occurrence” (YYYY-MM-DD) to mark one occurrence of a repeating task done or undone.');
                            const day = parseLocal(occurrence);
                            const movedDay = next.moves && next.moves[occurrence] ? startOfDay(parseLocal(next.moves[occurrence])) : day;
                            const allowedToday = isMovingTask(next) ? nextAllowedDate(today, normalizeAllowedDays(next.allowedDays)) : today;
                            const from = new Date(Math.min(day, movedDay, today));
                            const to = addDays(new Date(Math.max(day, movedDay, today, allowedToday)), 1);
                            const found = expandEvents([next], from, to, today).find(o => o.key === occurrence);
                            if (!found) throw new ToolError(`This task has no occurrence on ${occurrence}.`);
                            next = setTaskDone(next, occurrence, args.done, found.start, found.end);
                        } else {
                            const { start } = eventBounds(next);
                            const startDay = startOfDay(start);
                            const targetDay = isMovingTask(next)
                                ? nextAllowedDate(startDay < today ? today : startDay, normalizeAllowedDays(next.allowedDays))
                                : startDay;
                            const from = startDay < targetDay ? startDay : targetDay;
                            const to = addDays(startDay > targetDay ? startDay : targetDay, 2);
                            const found = expandEvents([next], from, to, today)[0];
                            next = setTaskDone(next, toYMD(start), args.done, found && found.start, found && found.end);
                            const synced = syncCompletionToNote(draft.notes, next, args.done);
                            draft.notes = synced.notes;
                        }
                    }
                }
                draft.events = draft.events.map(existing => existing.id === id ? next : existing);
                const noun = next.type === 'task' ? 'task' : 'event';
                return { summary: `Changed ${noun} “${next.title}”`, taskIds: [id], result: { id } };
            }, today).then(outcome => withLatest(ctx, outcome, ws => ({ event: viewOrGone(ws.events.find(e => e.id === id), eventView) })));
        },
    },
    {
        name: 'add_todo',
        title: 'Add to-do',
        scope: 'suggest',
        description: 'Add a to-do to the user\'s to-do list (or an entry to another checklist note via note_id). Give “due” to also put it on the calendar.',
        inputSchema: {
            type: 'object',
            properties: {
                text: { type: 'string' },
                note_id: { type: 'string', description: 'A checklist note to add to instead of the to-do list.' },
                ...TASK_PROPERTIES,
                due: whenSchema('Optional. YYYY-MM-DD (all day) or YYYY-MM-DDTHH:MM (local time; takes 30 minutes).'),
            },
            required: ['text'],
            additionalProperties: false,
        },
        run(ctx, args) {
            const item = { id: crypto.randomUUID(), text: text(args, 'text', { max: 500, required: true }).trim(), done: false };
            if (args.due === '') throw new ToolError('Leave “due” out to add a to-do that isn\'t on the calendar.');
            const noteId = text(args, 'note_id');
            const newTaskId = crypto.randomUUID();
            return mutate(ctx.db, ctx.userId, ctx.actor, draft => {
                const note = findChecklist(draft, noteId);
                const next = { ...note, items: [...(note.items || []), item] };
                replaceNote(draft, next);
                const colors = labelColorMap(draft.notes);
                const color = noteColorToEventColor(effectiveNoteColor(next, colors));
                const taskIds = applyLinkedTaskArgs(ctx, draft, { noteId: note.id, itemId: item.id }, {
                    title: item.text,
                    done: false,
                    color,
                    newTaskId,
                }, args);
                return { summary: `Added to-do “${item.text}”` + (note.id === TODO_NOTE_ID ? '' : ` to “${note.title || 'a checklist'}”`), taskIds, result: { note_id: note.id, id: item.id } };
            }, todayOf(ctx)).then(outcome => withLatest(ctx, outcome, ws => ({ todo: viewOrGone(entryOf(ws, outcome.result.note_id, item.id), entry => entryView({ id: outcome.result.note_id }, entry, ws.events)) })));
        },
    },
    {
        name: 'update_todo',
        title: 'Update to-do',
        scope: 'suggest',
        idempotent: true,
        description: 'Change a to-do or checklist entry: its text, whether it is done, or its linked calendar task. Only the fields you pass change.',
        inputSchema: {
            type: 'object',
            properties: {
                id: { type: 'string', description: 'The to-do\'s id (from list_todos or get_note).' },
                note_id: { type: 'string', description: 'The checklist note it is in, if not the to-do list.' },
                text: { type: 'string' },
                done: { type: 'boolean' },
                ...TASK_PROPERTIES,
            },
            required: ['id'],
            additionalProperties: false,
        },
        run(ctx, args) {
            const id = text(args, 'id', { required: true });
            const noteId = text(args, 'note_id');
            const newText = text(args, 'text', { max: 500 });
            if (args.done !== undefined && typeof args.done !== 'boolean') throw new ToolError('“done” must be true or false.');
            const newTaskId = crypto.randomUUID();
            const today = todayOf(ctx);
            return mutate(ctx.db, ctx.userId, ctx.actor, draft => {
                const note = findChecklist(draft, noteId);
                const item = (note.items || []).find(candidate => candidate.id === id);
                if (!item) throw new ToolError(`“${note.title || note.id}” has no entry with id “${id}”.`);
                const next = { ...item };
                if (newText !== undefined) {
                    if (!newText.trim()) throw new ToolError('“text” can\'t be empty; use delete_todo to remove a to-do.');
                    next.text = newText.trim();
                }
                if (args.done !== undefined) next.done = args.done;
                const nextNote = { ...note, items: note.items.map(existing => existing.id === id ? next : existing) };
                if (next.done && note.current === id) nextNote.current = null;
                replaceNote(draft, nextNote);
                const colors = labelColorMap(draft.notes);
                const color = noteColorToEventColor(effectiveNoteColor(nextNote, colors));
                const taskIds = applyLinkedTaskArgs(ctx, draft, { noteId: note.id, itemId: id }, {
                    title: next.text,
                    done: !!next.done,
                    color,
                    newTaskId,
                }, args);
                if (args.done !== undefined) {
                    const synced = syncCompletionToEvents(draft.events, note.id, id, args.done, today);
                    draft.events = synced.events;
                    if (!args.done) {
                        for (const ev of synced.changedEvents) {
                            if (ev.status === 'committed' && !ev.allDay && !taskIds.includes(ev.id)) taskIds.push(ev.id);
                        }
                    }
                }
                return { summary: `Changed to-do “${next.text}”`, taskIds, result: { note_id: note.id, id } };
            }, today).then(outcome => withLatest(ctx, outcome, ws => ({ todo: viewOrGone(entryOf(ws, outcome.result.note_id, id), entry => entryView({ id: outcome.result.note_id }, entry, ws.events)) })));
        },
    },
    {
        name: 'create_note',
        title: 'Create note',
        scope: 'suggest',
        description: 'Create a note: plain text, Markdown (pass markdown: true), or a checklist if you pass “entries”. Give “due” to also create a linked calendar task.',
        inputSchema: {
            type: 'object',
            properties: {
                title: { type: 'string' },
                text: { type: 'string', description: 'The body of a text note.' },
                markdown: { type: 'boolean', description: 'true: the text is Markdown and is shown formatted. false: plain text, shown as typed. Left out: shown formatted only if it uses Markdown.' },
                entries: { type: 'array', items: { type: 'string' }, description: 'Makes it a checklist with these entries.' },
                labels: { type: 'array', items: { type: 'string' } },
                color: { type: 'string', enum: NOTE_COLORS },
                priority: { type: 'string', enum: PRIORITIES, description: 'none (default), low, medium, or high.' },
                pinned_to_home: { type: 'boolean', description: 'Pin it to the top of the Notes page.' },
                ...TASK_PROPERTIES,
                due: whenSchema('Optional. YYYY-MM-DD (all day) or YYYY-MM-DDTHH:MM (local time; takes 30 minutes).'),
            },
            additionalProperties: false,
        },
        run(ctx, args) {
            const entries = args.entries;
            if (entries !== undefined && (!Array.isArray(entries) || entries.length > 200 || entries.some(entry => typeof entry !== 'string' || !entry.trim() || entry.length > 500))) {
                throw new ToolError('“entries” must be a list of up to 200 non-empty texts.');
            }
            if (entries && args.text) throw new ToolError('Pass either “text” or “entries”, not both.');
            if (args.markdown !== undefined && typeof args.markdown !== 'boolean') throw new ToolError('“markdown” must be true or false.');
            if (entries && args.markdown !== undefined) throw new ToolError('“markdown” is for text notes, not checklists.');
            const priority = choice(args, 'priority', PRIORITIES);
            const now = Date.now();
            const note = {
                id: crypto.randomUUID(),
                type: entries ? 'list' : ({ true: 'markdown', false: 'plain' })[args.markdown] || 'text',
                title: (text(args, 'title') || '').trim(),
                text: entries ? '' : (text(args, 'text', { max: 200000 }) || ''),
                items: (entries || []).map(entry => ({ id: crypto.randomUUID(), text: entry.trim(), done: false })),
                color: choice(args, 'color', NOTE_COLORS) || 'default',
                ...(priority && priority !== 'none' ? { priority } : {}),
                labels: labels(args) || [],
                pinned: args.pinned_to_home === true,
                createdAt: now,
            };
            if (!note.title && !note.text.trim() && !note.items.length) throw new ToolError('Give the note a title, some text, or entries.');
            if (args.due === '') throw new ToolError('Leave “due” out for a note that isn\'t on the calendar.');
            const newTaskId = crypto.randomUUID();
            return mutate(ctx.db, ctx.userId, ctx.actor, draft => {
                draft.notes.push(note);
                const colors = labelColorMap(draft.notes);
                const color = noteColorToEventColor(effectiveNoteColor(note, colors));
                const taskIds = applyLinkedTaskArgs(ctx, draft, { noteId: note.id }, {
                    title: noteHeading(note),
                    priority: note.priority,
                    done: false,
                    color,
                    newTaskId,
                }, args);
                return { summary: `Created note “${noteHeading(note)}”`, taskIds, result: { id: note.id } };
            }, todayOf(ctx)).then(outcome => withLatest(ctx, outcome, ws => ({ note: viewOrGone(ws.notes.find(n => n.id === note.id), n => noteView(n, ws.events)) })));
        },
    },
    {
        name: 'update_note',
        title: 'Update note',
        scope: 'suggest',
        idempotent: true,
        description: 'Change a note\'s title, text, labels, colour, priority, pin, archive state, or its linked calendar task. Only the fields you pass change. Use the to-do tools for checklist entries.',
        inputSchema: {
            type: 'object',
            properties: {
                id: { type: 'string' },
                title: { type: 'string' },
                text: { type: 'string', description: 'Replaces the whole body of a text note.' },
                labels: { type: 'array', items: { type: 'string' } },
                color: { type: 'string', enum: NOTE_COLORS },
                priority: { type: 'string', enum: PRIORITIES },
                pinned_to_home: { type: 'boolean' },
                archived: { type: 'boolean', description: 'true: archive the note (unpins it and hides it from active notes). false: unarchive it. The to-do list and distraction diary can\'t be archived.' },
                ...TASK_PROPERTIES,
            },
            required: ['id'],
            additionalProperties: false,
        },
        run(ctx, args) {
            const id = text(args, 'id', { required: true });
            const title = text(args, 'title');
            const body = text(args, 'text', { max: 200000 });
            const color = choice(args, 'color', NOTE_COLORS);
            const priority = choice(args, 'priority', PRIORITIES);
            const newLabels = labels(args);
            if (args.pinned_to_home !== undefined && typeof args.pinned_to_home !== 'boolean') throw new ToolError('“pinned_to_home” must be true or false.');
            if (args.archived !== undefined && typeof args.archived !== 'boolean') throw new ToolError('“archived” must be true or false.');
            if (args.archived === true && args.pinned_to_home === true) throw new ToolError('A note can\'t be both pinned and archived.');
            const newTaskId = crypto.randomUUID();
            return mutate(ctx.db, ctx.userId, ctx.actor, draft => {
                const note = findNote(draft, id);
                const next = { ...note };
                if (title !== undefined) next.title = title.trim();
                if (body !== undefined) {
                    if (note.type === 'list') throw new ToolError('This note is a checklist; change its entries with add_todo and update_todo (pass note_id).');
                    next.text = body;
                }
                if (color) next.color = color;
                if (priority !== undefined) {
                    if (priority === 'none') delete next.priority;
                    else next.priority = priority;
                }
                if (newLabels) next.labels = newLabels;
                if (args.archived === true) {
                    if (isDefaultNote(note)) throw new ToolError('The to-do list and the distraction diary can\'t be archived.');
                    next.archived = true;
                    next.pinned = false;
                } else if (args.archived === false) {
                    delete next.archived;
                }
                if (args.pinned_to_home !== undefined) {
                    next.pinned = args.pinned_to_home;
                    if (args.pinned_to_home === true) delete next.archived;
                }
                replaceNote(draft, next);
                const colors = labelColorMap(draft.notes);
                const eventColor = noteColorToEventColor(effectiveNoteColor(next, colors));
                const taskIds = applyLinkedTaskArgs(ctx, draft, { noteId: id }, {
                    title: noteHeading(next),
                    priority: next.priority,
                    done: false,
                    color: eventColor,
                    newTaskId,
                }, args);
                const archiveOnly = args.archived !== undefined && title === undefined && body === undefined && color === undefined
                    && priority === undefined && newLabels === undefined && args.pinned_to_home === undefined
                    && args.due === undefined && args.repeat === undefined && args.status === undefined;
                const summary = archiveOnly
                    ? `${args.archived ? 'Archived' : 'Unarchived'} note “${noteHeading(next)}”`
                    : `Changed note “${noteHeading(next)}”`;
                return { summary, taskIds, result: { id } };
            }, todayOf(ctx)).then(outcome => withLatest(ctx, outcome, ws => ({ note: viewOrGone(ws.notes.find(n => n.id === id), n => noteView(n, ws.events)) })));
        },
    },
    {
        name: 'reschedule_task',
        title: 'Reschedule calendar item',
        scope: 'suggest',
        idempotent: true,
        description: 'Move anything on the calendar to a new start, by the task_id from list_schedule; its length is kept. For one occurrence of a repeating task, also pass “occurrence” (the new start must be on that same day).',
        inputSchema: {
            type: 'object',
            properties: {
                task_id: { type: 'string' },
                start: whenSchema('New start: YYYY-MM-DDTHH:MM, or YYYY-MM-DD for an all-day task.'),
                occurrence: whenSchema('The occurrence to move, YYYY-MM-DD, as given by list_schedule. Omit to move a one-off task or the whole series.'),
            },
            required: ['task_id', 'start'],
            additionalProperties: false,
        },
        run(ctx, args) {
            const taskId = text(args, 'task_id', { required: true });
            const start = when(args, 'start', { required: true });
            const occurrence = when(args, 'occurrence', { dateOnly: true });
            const today = todayOf(ctx);
            return mutate(ctx.db, ctx.userId, ctx.actor, draft => {
                const task = draft.events.find(candidate => candidate.id === taskId);
                if (!task) throw new ToolError(`Nothing on the calendar has task_id “${taskId}”. Use list_schedule to find it.`);
                if (task.status === 'committed') requireManage(ctx, 'Moving a committed task');
                if (isDate(start) !== !!task.allDay) throw new ToolError(task.allDay ? 'This is an all-day task: give “start” as YYYY-MM-DD.' : 'This is a timed task: give “start” as YYYY-MM-DDTHH:MM.');

                let change;
                if (occurrence) {
                    if (!task.repeat) throw new ToolError('This task doesn\'t repeat; leave “occurrence” out.');
                    if (task.allDay) throw new ToolError('Single occurrences of all-day tasks can\'t be moved.');
                    const day = parseLocal(occurrence);
                    const movedDay = task.moves && task.moves[occurrence] ? startOfDay(parseLocal(task.moves[occurrence])) : day;
                    const from = new Date(Math.min(day, movedDay, today));
                    const to = addDays(new Date(Math.max(day, movedDay, today)), 1);
                    const found = expandEvents([task], from, to, today).find(o => o.key === occurrence);
                    if (!found) throw new ToolError(`This task has no occurrence on ${occurrence}.`);
                    if (start.slice(0, 10) !== toYMD(found.start)) throw new ToolError('A single occurrence can only be moved within its own day.');
                    change = source => ({ ...source, moves: { ...(source.moves || {}), [occurrence]: start } });
                } else {
                    const times = eventTimes({ start }, task);
                    change = source => { const next = { ...source, ...times, exdates: [] }; delete next.moves; return next; };
                }

                draft.events = draft.events.map(event => event.id === taskId ? change(event) : event);
                return { summary: `Moved “${task.title || '(No title)'}” to ${start}`, taskIds: [taskId], result: { task_id: taskId } };
            }, today);
        },
    },
    {
        name: 'delete_event',
        title: 'Delete calendar event or task',
        scope: 'manage',
        destructive: true,
        description: 'Delete a calendar event or task (the whole series if it repeats).',
        inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
        run(ctx, args) {
            const id = text(args, 'id', { required: true });
            return mutate(ctx.db, ctx.userId, ctx.actor, draft => {
                const event = draft.events.find(candidate => candidate.id === id);
                if (!event) throw new ToolError(`There is no event with id “${id}”.`);
                draft.events = draft.events.filter(candidate => candidate.id !== id);
                const noun = event.type === 'task' ? 'task' : 'event';
                return { summary: `Deleted ${noun} “${event.title || '(No title)'}”`, result: { deleted: id } };
            });
        },
    },
    {
        name: 'delete_todo',
        title: 'Delete to-do',
        scope: 'manage',
        destructive: true,
        description: 'Delete a to-do or checklist entry. To just tick it off, use update_todo with done: true instead.',
        inputSchema: {
            type: 'object',
            properties: { id: { type: 'string' }, note_id: { type: 'string', description: 'The checklist note it is in, if not the to-do list.' } },
            required: ['id'],
            additionalProperties: false,
        },
        run(ctx, args) {
            const id = text(args, 'id', { required: true });
            const noteId = text(args, 'note_id');
            return mutate(ctx.db, ctx.userId, ctx.actor, draft => {
                const note = findChecklist(draft, noteId);
                const item = (note.items || []).find(candidate => candidate.id === id);
                if (!item) throw new ToolError(`“${note.title || note.id}” has no entry with id “${id}”.`);
                replaceNote(draft, { ...note, items: note.items.filter(candidate => candidate.id !== id), ...(note.current === id ? { current: null } : {}) });
                return { summary: `Deleted to-do “${item.text}”`, result: { deleted: id } };
            });
        },
    },
    {
        name: 'delete_note',
        title: 'Delete note',
        scope: 'manage',
        destructive: true,
        description: 'Delete a note. The to-do list and the distraction diary can\'t be deleted.',
        inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
        run(ctx, args) {
            const id = text(args, 'id', { required: true });
            return mutate(ctx.db, ctx.userId, ctx.actor, draft => {
                const note = findNote(draft, id);
                if (isDefaultNote(note)) throw new ToolError('The to-do list and the distraction diary can\'t be deleted.');
                draft.notes = draft.notes.filter(candidate => candidate.id !== id);
                return { summary: `Deleted note “${noteHeading(note)}”`, result: { deleted: id } };
            });
        },
    },
    {
        name: 'undo_change',
        title: 'Undo change',
        scope: 'manage',
        destructive: true,
        description: 'Undo one earlier change made through a token, by its id from list_history or from a write tool\'s “change_id”. Everything that change touched goes back to how it was before it.',
        inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
        run(ctx, args) {
            return undo(ctx.db, ctx.userId, ctx.actor, text(args, 'id', { required: true }));
        },
    },
];

const entryOf = (workspace, noteId, itemId) => ((workspace.notes.find(note => note.id === noteId) || {}).items || []).find(item => item.id === itemId);
const viewOrGone = (item, view) => item ? view(item) : 'no longer on record (the scheduling rules removed it; see adjustments)';

/* Add the saved item, as it now is (the rules may have moved it), to a write's outcome. */
async function withLatest(ctx, outcome, describe) {
    return { ...outcome, result: { ...outcome.result, ...describe(await loadWorkspace(ctx.db, ctx.userId)) } };
}

/* What a write tool reports back: its own result, what the scheduling rules moved, and how to undo it. */
export function describeOutcome(outcome) {
    if (!outcome || !('adjustments' in outcome)) return outcome;
    return {
        ...outcome.result,
        ...(outcome.adjustments.length ? {
            adjustments: outcome.adjustments.map(move => ({
                task_id: move.task_id,
                title: move.title,
                from: toLocalISO(move.from),
                to: move.to ? toLocalISO(move.to) : 'taken off the calendar (no free time left that day)',
            })),
        } : {}),
        ...(outcome.historyId ? { change_id: outcome.historyId } : { note: 'Nothing needed changing.' }),
    };
}
