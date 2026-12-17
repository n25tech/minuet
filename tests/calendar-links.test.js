import test from 'node:test';
import assert from 'node:assert';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { SqliteD1Database, MockKVNamespace } from './helpers/d1.js';
import { createSession } from '../functions/api/_lib/sessions.js';
import * as mcpApi from '../functions/api/mcp.js';
import * as tokensApi from '../functions/api/tokens.js';
import * as notebookApi from '../functions/api/storage/notebook.js';
import * as calendarApi from '../functions/api/storage/calendar.js';

const source = file => readFileSync(new URL(`../js/${file}`, import.meta.url), 'utf8');
const plain = value => JSON.parse(JSON.stringify(value));

function loadCore() {
    const sandbox = { console, JSON, Date, Math, Number, String, Array, Map, Set, Object };
    vm.createContext(sandbox);
    vm.runInContext(
        source('calendar-core.js') + source('tasks-core.js')
        + `\nglobalThis.api = {
            parseLocal, toYMD, toLocalISO, expandEvents, setTaskDone,
            calendarLinkOf, linkedEventsFor, allLinkedEventsForNote, noteColorToEventColor,
            linkedTaskFromDue, migrateLegacyNoteTasks, syncCompletionToNote, syncCompletionToEvents,
        };`,
        sandbox,
    );
    return sandbox.api;
}

test('calendarLinkOf and linkedEventsFor separate whole-note links from checklist-item links', () => {
    const { calendarLinkOf, linkedEventsFor, allLinkedEventsForNote } = loadCore();
    const events = [
        { id: 'e1', title: 'Standalone', start: '2030-04-01', end: '2030-04-01' },
        { id: 'e2', title: 'Note task', start: '2030-04-01', end: '2030-04-01', link: { noteId: 'n1' } },
        { id: 'e3', title: 'Note follow-up', start: '2030-04-05', end: '2030-04-05', link: { noteId: 'n1' } },
        { id: 'e4', title: 'Item task', start: '2030-04-02', end: '2030-04-02', link: { noteId: 'n1', itemId: 'i1' } },
        { id: 'e5', title: 'Broken link', start: '2030-04-03', end: '2030-04-03', link: { noteId: '' } },
    ];
    assert.strictEqual(calendarLinkOf(events[0]), null);
    assert.deepStrictEqual(plain(calendarLinkOf(events[1])), { noteId: 'n1' });
    assert.deepStrictEqual(plain(calendarLinkOf(events[3])), { noteId: 'n1', itemId: 'i1' });
    assert.strictEqual(calendarLinkOf(events[4]), null);

    assert.deepStrictEqual(linkedEventsFor(events, 'n1').map(e => e.id), ['e2', 'e3']);
    assert.deepStrictEqual(linkedEventsFor(events, 'n1', 'i1').map(e => e.id), ['e4']);
    assert.deepStrictEqual(allLinkedEventsForNote(events, 'n1').map(e => e.id), ['e2', 'e3', 'e4']);
});

test('migrateLegacyNoteTasks converts legacy note/item calendar fields into real linked calendar tasks idempotently', () => {
    const { migrateLegacyNoteTasks } = loadCore();
    const notes = [
        {
            id: 'n1', type: 'plain', title: 'Tax prep', text: 'Gather receipts',
            color: 'blue', priority: 'high', labels: ['finance'],
            calendar: true, due: '2030-04-10T09:00', status: 'committed',
        },
        {
            id: 'n2', type: 'list', title: 'Errands', color: 'default', labels: ['pomodoro'],
            items: [
                { id: 'i1', text: 'Buy milk', done: true, calendar: true, due: '2030-04-11' },
                { id: 'i2', text: 'Water plants', done: false, calendar: true, due: '2030-04-12', repeat: { freq: 'weekly', until: null } },
                { id: 'i3', text: 'Plain item', done: false },
            ],
        },
        {
            id: 'n3', type: 'plain', title: 'Archived reminder', text: 'Old',
            archived: true, calendar: true, due: '2030-04-15',
        },
    ];

    const first = migrateLegacyNoteTasks([], notes);
    assert.strictEqual(first.migratedCount, 3);
    assert.deepStrictEqual(plain(first.events.map(e => e.id)), ['note:n1', 'item:n2:i1', 'item:n2:i2']);

    const noteTask = first.events.find(e => e.id === 'note:n1');
    assert.deepStrictEqual(plain(noteTask), {
        id: 'note:n1',
        type: 'task',
        title: 'Tax prep',
        description: '',
        color: 'blue',
        priority: 'high',
        allDay: false,
        start: '2030-04-10T09:00',
        end: '2030-04-10T09:30',
        status: 'committed',
        repeat: null,
        exdates: [],
        done: false,
        link: { noteId: 'n1' },
    });

    const milkTask = first.events.find(e => e.id === 'item:n2:i1');
    assert.strictEqual(milkTask.done, true);
    assert.strictEqual(milkTask.color, 'green'); // inherited from "pomodoro" label
    assert.deepStrictEqual(plain(milkTask.link), { noteId: 'n2', itemId: 'i1' });

    const repeatTask = first.events.find(e => e.id === 'item:n2:i2');
    assert.deepStrictEqual(plain(repeatTask.repeat), { freq: 'weekly', until: null });
    assert.deepStrictEqual(plain(repeatTask.completed), []);
    assert.strictEqual('done' in repeatTask, false);

    // Legacy fields are stripped from all notes (including archived), and archived notes are not put on the calendar.
    for (const note of first.notes) {
        assert.strictEqual(note.calendar, undefined);
        assert.strictEqual(note.due, undefined);
        for (const item of note.items || []) {
            assert.strictEqual(item.calendar, undefined);
            assert.strictEqual(item.due, undefined);
        }
    }

    // Running migration again (or against another device's already-migrated calendar) is a no-op / never duplicates.
    const second = migrateLegacyNoteTasks(first.events, first.notes);
    assert.strictEqual(second.migratedCount, 0);
    assert.strictEqual(second.changedNotes.length, 0);

    const dupDevice = migrateLegacyNoteTasks(first.events, notes);
    assert.strictEqual(dupDevice.events.length, 3);
    assert.strictEqual(dupDevice.changedEvents.length, 0);
});

test('Completion syncs bidirectionally between checklist items and linked non-repeating calendar tasks', () => {
    const { syncCompletionToNote, syncCompletionToEvents, parseLocal } = loadCore();
    const notes = [
        {
            id: 'pomodoro-todo', type: 'list', title: 'To-do list', current: 'i1',
            items: [
                { id: 'i1', text: 'Ship release', done: false },
                { id: 'i2', text: 'Daily standup', done: false },
            ],
        },
    ];
    const events = [
        { id: 't1', type: 'task', moving: true, title: 'Ship release', allDay: true, start: '2026-12-01', end: '2026-12-01', done: false, link: { noteId: 'pomodoro-todo', itemId: 'i1' } },
        { id: 't2', type: 'task', moving: true, title: 'Daily standup', allDay: true, start: '2026-12-01', end: '2026-12-01', repeat: { freq: 'daily', until: null }, completed: [], link: { noteId: 'pomodoro-todo', itemId: 'i2' } },
        { id: 'e1', type: 'event', title: 'Release party', allDay: true, start: '2026-12-05', end: '2026-12-05', link: { noteId: 'pomodoro-todo', itemId: 'i1' } },
    ];

    // Checklist -> Calendar: completing overdue i1 freezes t1 on today and leaves plain event e1 alone.
    const today = parseLocal('2026-12-06');
    const toEvents = syncCompletionToEvents(events, 'pomodoro-todo', 'i1', true, today);
    assert.strictEqual(toEvents.changedEvents.length, 1);
    assert.deepStrictEqual(
        [toEvents.changedEvents[0].id, toEvents.changedEvents[0].done, toEvents.changedEvents[0].start],
        ['t1', true, '2026-12-06'],
    );
    assert.strictEqual('done' in toEvents.events.find(e => e.id === 'e1'), false);

    // Repeating task t2 is NOT overwritten by checklist item i2.
    assert.strictEqual(syncCompletionToEvents(events, 'pomodoro-todo', 'i2', true, today).changedEvents.length, 0);

    // Calendar -> Checklist: completing t1 marks i1 done and clears note.current.
    const toNote = syncCompletionToNote(notes, events[0], true);
    assert.ok(toNote.changedNote);
    assert.strictEqual(toNote.changedNote.items.find(i => i.id === 'i1').done, true);
    assert.strictEqual(toNote.changedNote.current, null);

    // Repeating tasks and plain events do not sync to checklist done.
    assert.strictEqual(syncCompletionToNote(notes, events[1], true).changedNote, null);
    assert.strictEqual(syncCompletionToNote(notes, events[2], true).changedNote, null);
});

function makeNode(tag = 'div', props = {}) {
    return {
        tag,
        className: props.class || '',
        dataset: { ...(props.dataset || {}) },
        attrs: {},
        style: {},
        hidden: false,
        checked: false,
        open: false,
        value: '',
        textContent: '',
        innerHTML: '',
        children: [],
        listeners: {},
        classList: {
            set: new Set((props.class || '').split(/\s+/).filter(Boolean)),
            add(name) { this.set.add(name); },
            remove(name) { this.set.delete(name); },
            toggle(name, force) { if (force === undefined) { if (this.set.has(name)) this.set.delete(name); else this.set.add(name); } else if (force) this.set.add(name); else this.set.delete(name); },
            contains(name) { return this.set.has(name); },
        },
        setAttribute(k, v) { this.attrs[k] = String(v); },
        getAttribute(k) { return this.attrs[k]; },
        removeAttribute(k) { delete this.attrs[k]; },
        addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
        dispatch(type, event = {}) { for (const fn of this.listeners[type] || []) fn(event); },
        append(...items) { this.children.push(...items.flat().filter(Boolean)); },
        prepend(...items) { this.children.unshift(...items.flat().filter(Boolean)); },
        replaceChildren(...items) { this.children = items.flat().filter(Boolean); },
        closest() { return null; },
        querySelector() { return null; },
        querySelectorAll() { return []; },
        focus() {},
        showModal() { this.open = true; },
        close() { this.open = false; this.dispatch('close'); },
    };
}

test('Browser UI: notebook.js and calendar.js create real linked calendar tasks, edit/unlink them, and migrate legacy notes', () => {
    const noteIds = [
        'notes-grid', 'notes-labels', 'notes-search', 'notes-search-icon', 'notes-view',
        'notes-new-text', 'notes-new-list', 'notes-new-markdown',
        'note-dialog', 'note-form', 'note-title', 'note-text', 'note-code', 'note-preview',
        'note-body', 'note-items', 'note-calendar-links', 'note-chips', 'note-panel-colors', 'note-panel-priority',
        'note-panel-labels', 'note-labels', 'note-label-menu', 'note-pin', 'note-color-button',
        'note-priority-button', 'note-label-button', 'note-calendar-button', 'note-archive-button', 'note-settings',
        'note-menu', 'note-to-plain', 'note-to-list', 'note-to-markdown', 'note-toggle-calendar',
        'note-delete', 'note-edited', 'note-format', 'note-format-tools', 'note-preview-toggle',
        'note-split-toggle',
    ];
    const calIds = [
        'calendar-root', 'event-dialog', 'event-form', 'event-type', 'event-done-field', 'event-done',
        'event-title', 'event-rescheduled', 'event-link-bar', 'event-link-label', 'event-link-open', 'event-link-remove',
        'event-link-picker', 'event-link-labels', 'event-link-select', 'event-task-mode-row', 'event-task-mode',
        'event-task-mode-hint', 'event-moving-options', 'event-allowed-days', 'event-window-start', 'event-window-end',
        'event-allday', 'event-status', 'event-start-label',
        'event-start-date', 'event-start-time', 'event-end-field', 'event-end-date', 'event-end-time',
        'event-repeat', 'event-until-field', 'event-until', 'event-priority', 'event-colors', 'event-description',
        'event-scope', 'event-scope-legend', 'event-scope-this', 'event-scope-all', 'event-error',
        'event-delete', 'event-cancel',
    ];
    const elements = Object.fromEntries([...noteIds, ...calIds].map(id => [id, makeNode('div')]));
    const scopeThis = makeNode('input');
    scopeThis.value = 'this';
    scopeThis.checked = true;
    elements['event-scope'].querySelector = () => scopeThis;
    elements['event-dialog'].querySelector = sel => sel.includes('event-scope') ? scopeThis : null;
    elements['event-repeat'].closest = () => makeNode('div');
    const fixedModeBtn = makeNode('button', { dataset: { mode: 'fixed' } });
    const movingModeBtn = makeNode('button', { dataset: { mode: 'moving' } });
    elements['event-task-mode'].append(fixedModeBtn, movingModeBtn);

    const docListeners = {};
    let uuid = 0;
    const initialNotes = [
        { id: 'pomodoro-todo', type: 'list', title: 'To-do list', labels: ['pomodoro'], items: [{ id: 'i1', text: 'Buy coffee', done: false }], updatedAt: 10 },
        { id: 'pomodoro-diary', type: 'text', title: 'Distraction diary', labels: ['pomodoro'], text: '', updatedAt: 10 },
        { id: 'n1', type: 'plain', title: 'Trip plan', text: 'Book hotel', color: 'teal', priority: 'high', labels: ['travel'], updatedAt: 20 },
        { id: 'legacy', type: 'plain', title: 'Legacy scheduled', text: 'Old format', labels: ['work'], calendar: true, due: '2030-06-01', updatedAt: 15 },
        { id: 'archived-note', type: 'plain', title: 'Old archive', text: 'Hidden', labels: ['archived-only'], archived: true, updatedAt: 5 },
    ];
    const initialEvents = [];

    class StubSyncedList {
        constructor({ localKey, onChange }) {
            this.items = structuredClone(localKey === 'notebook' ? initialNotes : initialEvents);
            this.onChange = onChange;
            this.doc = { signedIn: false, online: null, remote: false, status: 'local' };
        }
        init() { return this; }
        get(id) { return this.items.find(item => item.id === id); }
        upsert(...changed) {
            for (const item of changed) {
                item.updatedAt = Date.now();
                const idx = this.items.findIndex(existing => existing.id === item.id);
                if (idx === -1) this.items.push(item);
                else this.items[idx] = item;
            }
            this.onChange();
            return Promise.resolve(true);
        }
        remove(id) {
            this.items = this.items.filter(item => item.id !== id);
            this.onChange();
            return Promise.resolve(true);
        }
    }

    const sandbox = {
        console, JSON, Date, Math, Number, String, Array, Map, Set, Object, Promise, structuredClone, Intl,
        setTimeout, clearTimeout, setInterval: () => 0,
        crypto: { randomUUID: () => `uuid-${++uuid}` },
        localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        location: { hash: '#/notes' },
        currentView: () => 'notes',
        matchMedia: () => ({ matches: false, addEventListener() {} }),
        CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
        SyncedList: StubSyncedList,
        toast: () => {},
        hasMarkdown: () => false,
        renderMarkdown: text => text,
        el: (tag, props = {}, ...children) => {
            const n = makeNode(tag, props);
            for (const [k, v] of Object.entries(props)) {
                if (k === 'class' || k === 'dataset' || v === undefined || v === null || v === false) continue;
                if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
                else n.setAttribute(k, v === true ? '' : v);
            }
            n.append(...children);
            return n;
        },
        document: {
            hidden: false,
            activeElement: null,
            getElementById: id => elements[id] || null,
            querySelector: () => null,
            querySelectorAll: () => [],
            createElement: tag => makeNode(tag),
            addEventListener(type, fn) { (docListeners[type] ||= []).push(fn); },
            dispatchEvent(ev) { for (const fn of docListeners[ev.type] || []) fn(ev); },
        },
        window: {
            APP_CONFIG: { BACKEND_API_URL: '' },
            minuetAuth: { user: null },
            addEventListener() {},
        },
    };
    vm.createContext(sandbox);
    vm.runInContext(
        source('calendar-core.js') + source('tasks-core.js') + source('notebook.js') + source('calendar.js')
        + '\nglobalThis.api = { notebook, calendarView };',
        sandbox,
    );
    const { notebook, calendarView } = sandbox.api;

    // 1. Legacy note with calendar:true / due was automatically migrated into a real linked calendar task on init.
    const migrated = calendarView.store.get('note:legacy');
    assert.ok(migrated);
    assert.deepStrictEqual(plain(migrated.link), { noteId: 'legacy' });
    assert.strictEqual(migrated.start, '2030-06-01');
    assert.strictEqual(notebook.store.get('legacy').calendar, undefined);

    // 2. Opening note "Trip plan" and clicking Add to calendar pre-fills #event-dialog with link + note metadata.
    notebook.open('n1');
    elements['note-calendar-button'].dispatch('click');
    assert.strictEqual(elements['event-dialog'].open, true);
    assert.strictEqual(elements['event-title'].value, 'Trip plan');
    assert.strictEqual(calendarView.dialogType, 'task');
    assert.strictEqual(calendarView.dialogPriority, 'high');
    assert.strictEqual(calendarView.dialogColor, 'teal');
    assert.deepStrictEqual(plain(calendarView.dialogLink), { noteId: 'n1' });
    assert.strictEqual(elements['event-link-bar'].hidden, false);
    assert.strictEqual(elements['event-link-picker'].hidden, true);

    // Saving the dialog creates a real calendar task linked to n1 and displays a chip inside #note-dialog.
    elements['event-form'].dispatch('submit', { preventDefault() {} });
    assert.strictEqual(elements['event-dialog'].open, false);
    const createdNoteTask = calendarView.store.items.find(e => e.link && e.link.noteId === 'n1');
    assert.ok(createdNoteTask);
    assert.strictEqual(elements['note-calendar-links'].hidden, false);
    assert.strictEqual(elements['note-calendar-links'].children.length, 1);
    elements['note-dialog'].close();

    // 3. Linking a checklist item creates a linked task and toggling it on the calendar syncs item.done.
    notebook.open('pomodoro-todo');
    notebook._openItemCalendar(notebook.draft.items[0], false);
    assert.deepStrictEqual(plain(calendarView.dialogLink), { noteId: 'pomodoro-todo', itemId: 'i1' });
    elements['event-form'].dispatch('submit', { preventDefault() {} });
    const itemTask = calendarView.store.items.find(e => e.link && e.link.itemId === 'i1');
    assert.ok(itemTask);
    calendarView.toggleTask({ event: itemTask, key: itemTask.start, start: new Date(), end: new Date(), done: false });
    assert.strictEqual(notebook.store.get('pomodoro-todo').items[0].done, true);
    assert.strictEqual(notebook.draft.items[0].done, true);

    // 4. Editing a linked event and clicking Unlink removes `link` on save without deleting the event.
    calendarView.editEventById(createdNoteTask.id);
    elements['event-link-remove'].dispatch('click');
    assert.strictEqual(calendarView.dialogLink, null);
    assert.strictEqual(elements['event-link-bar'].hidden, true);
    elements['event-form'].dispatch('submit', { preventDefault() {} });
    assert.strictEqual(calendarView.store.get(createdNoteTask.id).link, undefined);

    // 5. Linking from the calendar dialog shows label filter chips (excluding archived-only labels) and filters options.
    calendarView.newTask(new Date(2030, 5, 10), true);
    assert.strictEqual(elements['event-link-picker'].hidden, false);
    assert.strictEqual(elements['event-link-labels'].hidden, false);
    const chipTexts = elements['event-link-labels'].children.map(btn => btn.children.filter(c => typeof c === 'string').join(''));
    assert.deepStrictEqual(plain(chipTexts), ['All', 'pomodoro', 'travel', 'work']);
    const allOptions = () => elements['event-link-select'].children.map(opt => opt.getAttribute('value') || '');
    assert.strictEqual(allOptions()[0], '');
    assert.deepStrictEqual(plain(allOptions().slice(1).sort()), ['legacy', 'n1', 'pomodoro-diary', 'pomodoro-todo']);

    // Clicking the "travel" label chip filters the note dropdown to only travel-labelled notes.
    const travelChip = elements['event-link-labels'].children[2];
    travelChip.dispatch('click');
    assert.strictEqual(calendarView.dialogLinkLabel, 'travel');
    assert.deepStrictEqual(plain(allOptions()), ['', 'n1']);
    assert.strictEqual(elements['event-link-labels'].children[2].getAttribute('aria-pressed'), 'true');
    assert.strictEqual(elements['event-link-labels'].children[0].getAttribute('aria-pressed'), 'false');

    // Clicking the active "travel" chip again (or "All") clears the filter and restores all active notes.
    elements['event-link-labels'].children[2].dispatch('click');
    assert.strictEqual(calendarView.dialogLinkLabel, null);
    assert.deepStrictEqual(plain(allOptions().slice(1).sort()), ['legacy', 'n1', 'pomodoro-diary', 'pomodoro-todo']);

    // Filter to "pomodoro" and pick "To-do list" to link it.
    elements['event-link-labels'].children[1].dispatch('click');
    assert.deepStrictEqual(plain(allOptions()), ['', 'pomodoro-todo', 'pomodoro-diary']);
    elements['event-link-select'].value = 'pomodoro-todo';
    elements['event-link-select'].dispatch('change');
    assert.deepStrictEqual(plain(calendarView.dialogLink), { noteId: 'pomodoro-todo' });
    assert.strictEqual(elements['event-link-picker'].hidden, true);
    assert.strictEqual(elements['event-link-bar'].hidden, false);

    // 6. Task defaults to Fixed; toggling to Moving reveals allowed days + time window and saves cleanly.
    assert.strictEqual(calendarView.dialogMoving, false);
    assert.strictEqual(elements['event-task-mode-row'].hidden, false);
    assert.strictEqual(elements['event-moving-options'].hidden, true);
    movingModeBtn.dispatch('click');
    assert.strictEqual(calendarView.dialogMoving, true);
    assert.strictEqual(elements['event-moving-options'].hidden, false);
    // Toggle off Sun (0) and Sat (6) -> Mon–Fri, and set window 09:00–17:00.
    elements['event-allowed-days'].children[0].dispatch('click');
    elements['event-allowed-days'].children[6].dispatch('click');
    elements['event-window-start'].value = '09:00';
    elements['event-window-end'].value = '17:00';
    elements['event-title'].value = 'Call bank';
    elements['event-form'].dispatch('submit', { preventDefault() {} });
    const movingTask = calendarView.store.items.find(e => e.title === 'Call bank');
    assert.ok(movingTask);
    assert.strictEqual(movingTask.moving, true);
    assert.deepStrictEqual(plain(movingTask.allowedDays), [1, 2, 3, 4, 5]);
    assert.deepStrictEqual(plain(movingTask.window), { start: '09:00', end: '17:00' });

    // Editing it and switching back to Fixed strips moving, allowedDays, and window.
    calendarView.editEventById(movingTask.id);
    assert.strictEqual(calendarView.dialogMoving, true);
    assert.strictEqual(elements['event-window-start'].value, '09:00');
    fixedModeBtn.dispatch('click');
    elements['event-form'].dispatch('submit', { preventDefault() {} });
    const fixedAgain = calendarView.store.get(movingTask.id);
    assert.strictEqual(fixedAgain.moving, undefined);
    assert.strictEqual(fixedAgain.allowedDays, undefined);
    assert.strictEqual(fixedAgain.window, undefined);
});

test('Help tab is wired into navigation, views, and APP_VIEWS with all four sections', () => {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    const appJs = source('app.js');
    assert.match(appJs, /APP_VIEWS\s*=\s*\[[^\]]*"help"/);
    assert.ok(html.includes('href="#/help" data-nav="help"'), 'Help nav tab missing');
    assert.ok(html.includes('data-view="help"'), 'Help view section missing');
    for (const heading of ['Pomodoro label', 'Types of notes', 'Calendar item types', 'Linking notes and the calendar']) {
        assert.ok(html.includes(`<h3>${heading}</h3>`), `Help section "${heading}" missing`);
    }
});

async function setupMcp() {
    const env = { db: new SqliteD1Database(), sessions: new MockKVNamespace() };
    env.db.addUser('u-link', 'link@example.com', 'Linker');
    const { sessionId } = await createSession({ env }, 'u-link');
    const cookie = `minuet_session=${sessionId}`;
    const app = (api, method = 'GET', body) => {
        const headers = { Cookie: cookie, ...(body ? { 'Content-Type': 'application/json' } : {}) };
        const req = new Request('http://localhost/api/test', { method, headers, body: body ? JSON.stringify(body) : undefined });
        return api[method === 'GET' ? 'onRequestGet' : 'onRequestPost']({ request: req, env });
    };
    const tokenRes = await app(tokensApi, 'POST', { name: 'T', scopes: ['read', 'suggest', 'manage'], expiresInDays: 30 });
    const { token } = await tokenRes.json();
    const call = async (name, args = {}) => {
        const req = new Request('http://localhost/api/mcp', {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
        });
        const { result, error } = await (await mcpApi.onRequestPost({ request: req, env })).json();
        if (error) throw new Error(error.message);
        if (result.isError) throw new Error(result.content[0].text);
        return JSON.parse(result.content[0].text);
    };
    const stored = async api => (await app(api)).json();
    return { app, call, stored };
}

test('MCP tools link events/tasks to notes and checklist items, sync completion, unlink, and migrate legacy records', async () => {
    const { app, call, stored } = await setupMcp();
    const day = '2030-05-20';

    // Create a checklist note and link a calendar event and a calendar task to it / its entry.
    const note = await call('create_note', { title: 'Launch', entries: ['Publish blog', 'Send email'] });
    const blogId = note.note.entries[0].id;

    const launchMeeting = await call('add_event', {
        type: 'event',
        title: 'Launch sync',
        start: `${day}T10:00`,
        end: `${day}T11:00`,
        note_id: note.id,
    });
    assert.strictEqual(launchMeeting.event.note_id, note.id);
    assert.strictEqual(launchMeeting.event.todo_id, undefined);

    const blogTask = await call('add_event', {
        type: 'task',
        title: 'Publish blog post',
        start: day,
        note_id: note.id,
        todo_id: blogId,
    });
    assert.deepStrictEqual([blogTask.event.note_id, blogTask.event.todo_id], [note.id, blogId]);

    // get_note shows linked calendar_events on both the note and the checklist entry.
    const fullNote = await call('get_note', { id: note.id });
    assert.deepStrictEqual(fullNote.calendar_events.map(e => e.id), [launchMeeting.id]);
    assert.deepStrictEqual(fullNote.entries[0].calendar_events.map(e => e.id), [blogTask.id]);

    // list_schedule exposes note_id and todo_id on linked items.
    const sched = await call('list_schedule', { from: day, to: day });
    assert.deepStrictEqual(
        sched.occurrences.map(o => [o.title, o.kind, o.note_id, o.todo_id || null]),
        [
            ['Publish blog post', 'task', note.id, blogId],
            ['Launch sync', 'event', note.id, null],
        ],
    );

    // Completing the calendar task via update_event syncs done=true to the checklist entry.
    await call('update_event', { id: blogTask.id, done: true });
    assert.strictEqual((await call('get_note', { id: note.id })).entries[0].done, true);

    // Unchecking the checklist entry via update_todo syncs done=false back to the calendar task.
    await call('update_todo', { note_id: note.id, id: blogId, done: false });
    assert.strictEqual((await stored(calendarApi)).events.find(e => e.id === blogTask.id).done, false);

    // Unlinking via update_event(note_id: "") keeps the event on the calendar without a link.
    const unlinked = await call('update_event', { id: launchMeeting.id, note_id: '' });
    assert.strictEqual(unlinked.event.note_id, undefined);
    assert.strictEqual((await call('get_note', { id: note.id })).calendar_events, undefined);

    // Legacy note with calendar:true / due stored directly in D1 is migrated transparently on read/write.
    const currentNotes = await stored(notebookApi);
    await app(notebookApi, 'POST', {
        version: currentNotes.version,
        notes: [
            ...currentNotes.notes,
            { id: 'legacy-1', type: 'plain', title: 'Old scheduled note', text: 'Hello', labels: [], calendar: true, due: '2030-05-25', updatedAt: Date.now() },
        ],
    });
    const legacySched = await call('list_schedule', { from: '2030-05-25', to: '2030-05-25' });
    assert.strictEqual(legacySched.occurrences.length, 1);
    assert.deepStrictEqual(
        [legacySched.occurrences[0].task_id, legacySched.occurrences[0].note_id, legacySched.occurrences[0].kind],
        ['note:legacy-1', 'legacy-1', 'task'],
    );
});
