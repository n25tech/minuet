import test from 'node:test';
import assert from 'node:assert';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

// Runs the real notebook.js archive logic against minimal DOM stubs.
const source = file => readFileSync(new URL(`../js/${file}`, import.meta.url), 'utf8');

function node(tag = 'div', props = {}) {
    const el = {
        tag,
        className: props.class || '',
        dataset: { ...(props.dataset || {}) },
        attrs: {},
        style: {},
        hidden: false,
        value: '',
        textContent: '',
        innerHTML: '',
        placeholder: '',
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
        querySelector(sel) {
            if (sel === '[data-notes-view="active"]') return this.children.find(c => c.dataset?.notesView === 'active') || null;
            if (sel === '[data-notes-view="archived"]') return this.children.find(c => c.dataset?.notesView === 'archived') || null;
            return null;
        },
        querySelectorAll() { return []; },
        setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; },
        focus() {},
        showModal() { this.open = true; },
        close() { this.open = false; this.dispatch('close'); },
    };
    return el;
}

function loadNotebook(initialNotes) {
    const ids = [
        'notes-grid', 'notes-labels', 'notes-search', 'notes-search-icon', 'notes-view',
        'notes-new-text', 'notes-new-list', 'notes-new-markdown',
        'note-dialog', 'note-form', 'note-title', 'note-text', 'note-code', 'note-preview',
        'note-body', 'note-items', 'note-when', 'note-date', 'note-time', 'note-repeat',
        'note-status', 'note-when-remove', 'note-chips', 'note-panel-colors', 'note-panel-priority',
        'note-panel-labels', 'note-labels', 'note-label-menu', 'note-pin', 'note-color-button',
        'note-priority-button', 'note-label-button', 'note-archive-button', 'note-settings',
        'note-menu', 'note-to-plain', 'note-to-list', 'note-to-markdown', 'note-toggle-calendar',
        'note-delete', 'note-edited', 'note-format', 'note-format-tools', 'note-preview-toggle',
        'note-split-toggle',
    ];
    const elements = Object.fromEntries(ids.map(id => [id, node('div')]));
    const activeBtn = node('button', { dataset: { notesView: 'active' } });
    const archiveBtn = node('button', { dataset: { notesView: 'archived' } });
    elements['notes-view'].append(activeBtn, archiveBtn);
    const composer = node('div', { class: 'note-composer' });

    const toasts = [];
    const settled = [];
    let uuid = 0;

    class StubSyncedList {
        constructor({ onChange }) {
            this.items = structuredClone(initialNotes);
            this.onChange = onChange;
            this.doc = { signedIn: false, online: null, remote: false, status: 'local' };
        }
        init() { return this; }
        get(id) { return this.items.find(item => item.id === id); }
        upsert(...changed) {
            for (const item of changed) {
                item.updatedAt = Date.now();
                const index = this.items.findIndex(existing => existing.id === item.id);
                if (index === -1) this.items.push(item);
                else this.items[index] = item;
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
        console, JSON, Date, Math, Number, String, Array, Map, Set, Object, Promise, structuredClone,
        setTimeout, clearTimeout,
        crypto: { randomUUID: () => `id-${++uuid}` },
        localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        matchMedia: () => ({ matches: false, addEventListener() {} }),
        CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
        SyncedList: StubSyncedList,
        settleSchedule: ids => settled.push(...ids),
        toast: (lines, opts) => toasts.push({ lines, opts }),
        hasMarkdown: () => false,
        renderMarkdown: text => text,
        el: (tag, props = {}, ...children) => {
            const n = node(tag, props);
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
            getElementById: id => elements[id] || null,
            querySelector: sel => sel === '.note-composer' ? composer : null,
            querySelectorAll: () => [],
            createElement: tag => node(tag),
            addEventListener() {},
            dispatchEvent() {},
        },
        window: {
            APP_CONFIG: { BACKEND_API_URL: '' },
            minuetAuth: { user: null },
            addEventListener() {},
        },
    };
    vm.createContext(sandbox);
    vm.runInContext(
        source('calendar-core.js') + source('tasks-core.js') + source('notebook.js') + '\nglobalThis.nb = notebook;',
        sandbox,
    );
    return { notebook: sandbox.nb, elements, activeBtn, archiveBtn, composer, toasts, settled };
}

const plain = value => JSON.parse(JSON.stringify(value));

test('Notebook separates active and archived views, filters labels/search, and supports Undo toast', () => {
    const notes = [
        { id: 'pomodoro-todo', type: 'list', title: 'To-do list', labels: ['pomodoro'], items: [], pinned: false, updatedAt: 10 },
        { id: 'pomodoro-diary', type: 'text', title: 'Distraction diary', labels: ['pomodoro'], text: '', pinned: false, updatedAt: 10 },
        { id: 'n1', type: 'plain', title: 'Pinned plan', text: 'Roadmap', labels: ['work'], pinned: true, calendar: true, due: '2030-04-01', updatedAt: 30 },
        { id: 'n2', type: 'plain', title: 'Old idea', text: 'Archived note', labels: ['ideas'], pinned: false, archived: true, updatedAt: 20 },
    ];
    const { notebook, elements, activeBtn, archiveBtn, composer, toasts, settled } = loadNotebook(notes);

    // Active view shows only non-archived notes and shows the composer.
    assert.deepStrictEqual(plain(notebook.visibleNotes().map(n => n.id)), ['n1', 'pomodoro-todo', 'pomodoro-diary']);
    assert.equal(composer.hidden, false);
    assert.equal(activeBtn.getAttribute('aria-pressed'), 'true');
    assert.equal(archiveBtn.getAttribute('aria-pressed'), 'false');

    // Default notes cannot be archived.
    notebook.setArchived('pomodoro-todo', true);
    assert.equal(!!notebook.store.get('pomodoro-todo').archived, false);

    // Archiving a pinned note unpins it, moves it out of active notes, and emits an Undo toast.
    notebook.setArchived('n1', true);
    assert.equal(notebook.store.get('n1').archived, true);
    assert.equal(notebook.store.get('n1').pinned, false);
    assert.deepStrictEqual(plain(notebook.visibleNotes().map(n => n.id)), ['pomodoro-todo', 'pomodoro-diary']);
    assert.equal(toasts.length, 1);
    assert.deepStrictEqual(plain(toasts[0].lines), ['Note archived.']);

    // Switch to Archive view: composer hides, archived notes appear, search filters archived notes.
    notebook.setView(true);
    assert.equal(composer.hidden, true);
    assert.equal(elements['notes-search'].placeholder, 'Search archived notes');
    assert.deepStrictEqual(plain(notebook.visibleNotes().map(n => n.id)), ['n1', 'n2']);

    elements['notes-search'].value = 'roadmap';
    assert.deepStrictEqual(plain(notebook.visibleNotes().map(n => n.id)), ['n1']);
    elements['notes-search'].value = '';

    // Clicking Undo on the archive toast restores both archived=false and pinned=true, and re-settles calendar tasks.
    toasts[0].opts.action.onClick();
    assert.equal(!!notebook.store.get('n1').archived, false);
    assert.equal(notebook.store.get('n1').pinned, true);
    assert.deepStrictEqual(plain(settled), ['note:n1']);
    assert.deepStrictEqual(plain(notebook.visibleNotes().map(n => n.id)), ['n2']);
});

test('Note editor archives, unarchives, and unarchives when pinning an archived note', () => {
    const notes = [
        { id: 'pomodoro-todo', type: 'list', title: 'To-do list', labels: ['pomodoro'], items: [], pinned: false, updatedAt: 10 },
        { id: 'n1', type: 'plain', title: 'Draft', text: 'Hello', labels: [], pinned: true, updatedAt: 20 },
    ];
    const { notebook, elements, toasts } = loadNotebook(notes);

    // Default note hides archive button in editor.
    notebook.open('pomodoro-todo');
    assert.equal(elements['note-archive-button'].hidden, true);
    elements['note-dialog'].close();

    // Regular note shows archive button; clicking it saves pending edits, closes dialog, and announces Undo.
    notebook.open('n1');
    assert.equal(elements['note-archive-button'].hidden, false);
    assert.equal(elements['note-archive-button'].getAttribute('aria-pressed'), 'false');
    notebook.draft.text = 'Hello updated';
    elements['note-archive-button'].dispatch('click');
    assert.equal(elements['note-dialog'].open, false);
    assert.equal(notebook.store.get('n1').archived, true);
    assert.equal(notebook.store.get('n1').pinned, false);
    assert.equal(notebook.store.get('n1').text, 'Hello updated');
    assert.equal(toasts.length, 1);

    // Re-opening the archived note shows Archived chip & Unarchive state; pinning it unarchives it.
    notebook.open('n1');
    assert.equal(elements['note-dialog'].dataset.archived, 'true');
    assert.equal(elements['note-archive-button'].getAttribute('aria-pressed'), 'true');
    elements['note-pin'].dispatch('click');
    assert.equal(!!notebook.draft.archived, false);
    assert.equal(notebook.draft.pinned, true);
    assert.equal(elements['note-dialog'].dataset.archived, undefined);
    elements['note-dialog'].close();
    assert.equal(!!notebook.store.get('n1').archived, false);
    assert.equal(notebook.store.get('n1').pinned, true);
});

test('Changing labels works via input/change, handles missing labels array, and keeps editor panels in sticky footer', () => {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    const footerMatch = html.match(/<div class="note-footer">([\s\S]*?)<\/div>\s*<\/form>/);
    assert.ok(footerMatch, 'note-footer wrapper should exist inside note-form');
    for (const id of ['note-panel-colors', 'note-panel-priority', 'note-panel-labels', 'note-bar']) {
        assert.ok(footerMatch[1].includes(id), `${id} should be inside sticky note-footer`);
    }

    const notes = [
        { id: 'n1', type: 'plain', title: 'Munnar trip distance', text: 'Long note\n'.repeat(80), labels: null, pinned: false, updatedAt: 20 },
    ];
    const { notebook, elements } = loadNotebook(notes);
    notebook.open('n1');
    elements['note-form'].scrollTop = 420;
    elements['note-labels'].value = 'travel, kerala';
    elements['note-labels'].dispatch('change', { target: elements['note-labels'] });
    assert.deepStrictEqual(plain(notebook.draft.labels), ['travel', 'kerala']);
    assert.equal(elements['note-form'].scrollTop, 420);
    elements['note-dialog'].close();
    assert.deepStrictEqual(plain(notebook.store.get('n1').labels), ['travel', 'kerala']);
});

test('Checklist items can be moved to top and reordered via buttons, keyboard shortcuts, and group reorder', () => {
    const notes = [
        {
            id: 'list-1',
            type: 'list',
            title: 'Groceries',
            labels: [],
            pinned: false,
            updatedAt: 20,
            items: [
                { id: 'd1', text: 'Done 1', done: true },
                { id: 'a', text: 'Apples', done: false },
                { id: 'b', text: 'Bread', done: false },
                { id: 'c', text: 'Cheese', done: false },
                { id: 'd2', text: 'Done 2', done: true },
            ],
        },
    ];
    const { notebook, elements } = loadNotebook(notes);
    notebook.open('list-1');

    const itemRows = () => elements['note-items'].children.filter(c => c.classList.contains('note-item'));
    const findChild = (root, predicate) => {
        if (!root || !root.children) return null;
        for (const child of root.children) {
            if (predicate(child)) return child;
            const nested = findChild(child, predicate);
            if (nested) return nested;
        }
        return null;
    };

    // First unticked item has drag handle (group > 1) and NO move-to-top button; later unticked items have both.
    let rows = itemRows();
    assert.deepStrictEqual(rows.map(r => r.dataset.itemId), ['a', 'b', 'c', 'd1', 'd2']);
    assert.ok(findChild(rows[0], n => n.classList.contains('note-item-drag')));
    assert.equal(findChild(rows[0], n => n.classList.contains('note-item-top')), null);
    const moveCToTop = findChild(rows[2], n => n.classList.contains('note-item-top'));
    assert.ok(moveCToTop);

    // Click "Move to top" on item 'c': moves to index 0 of draft.items (even ahead of done items).
    moveCToTop.dispatch('click');
    assert.deepStrictEqual(plain(notebook.draft.items.map(i => i.id)), ['c', 'a', 'b', 'd1', 'd2']);
    assert.deepStrictEqual(itemRows().map(r => r.dataset.itemId), ['c', 'a', 'b', 'd1', 'd2']);

    // Alt+ArrowDown on 'c' text input moves it down one position; Alt+ArrowUp moves it back.
    const cInput = findChild(itemRows()[0], n => n.tag === 'input' && n.getAttribute('type') === 'text');
    cInput.dispatch('keydown', { key: 'ArrowDown', altKey: true, preventDefault() {} });
    assert.deepStrictEqual(plain(notebook.draft.items.map(i => i.id)), ['a', 'c', 'b', 'd1', 'd2']);
    const cHandle = findChild(itemRows()[1], n => n.classList.contains('note-item-drag'));
    cHandle.dispatch('keydown', { key: 'ArrowDown', preventDefault() {} });
    assert.deepStrictEqual(plain(notebook.draft.items.map(i => i.id)), ['a', 'b', 'c', 'd1', 'd2']);

    // Alt+Home moves 'c' back to the top.
    const cInputAfter = findChild(itemRows()[2], n => n.tag === 'input' && n.getAttribute('type') === 'text');
    cInputAfter.dispatch('keydown', { key: 'Home', altKey: true, preventDefault() {} });
    assert.deepStrictEqual(plain(notebook.draft.items.map(i => i.id)), ['c', 'a', 'b', 'd1', 'd2']);

    // Moving a ticked item ('d2') to top puts it first among ticked items, keeping unticked items ahead.
    const d2TopBtn = findChild(itemRows()[4], n => n.classList.contains('note-item-top'));
    assert.ok(d2TopBtn);
    d2TopBtn.dispatch('click');
    assert.deepStrictEqual(plain(notebook.draft.items.map(i => i.id)), ['c', 'a', 'b', 'd2', 'd1']);

    // Reordering a group directly (as drag-and-drop does) persists when closing the dialog.
    assert.equal(notebook._reorderGroup(false, ['b', 'c', 'a']), true);
    elements['note-dialog'].close();
    assert.deepStrictEqual(plain(notebook.store.get('list-1').items.map(i => i.id)), ['b', 'c', 'a', 'd2', 'd1']);
});

test('Tab autocompletes label names and double-Tab opens a selectable dropdown of existing labels', () => {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    assert.ok(!html.includes('note-label-options'), 'datalist options should be removed');
    assert.ok(!/<input[^>]*id="note-labels"[^>]*\blist=/.test(html), 'note-labels input must not attach a datalist');
    assert.ok(/<input[^>]*id="note-labels"[^>]*\bautocomplete="off"/.test(html), 'note-labels should disable browser autocomplete popup');
    assert.ok(html.includes('id="note-label-menu"'), 'label dropdown menu container should exist');

    const notes = [
        { id: 'n1', type: 'plain', title: 'Existing 1', text: 'A', labels: ['Work', 'workout', 'writing', 'my label'], pinned: false, updatedAt: 10 },
        { id: 'n2', type: 'plain', title: 'Existing 2', text: 'B', labels: ['ideas', 'personal', 'pomodoro'], pinned: false, updatedAt: 10 },
        { id: 'n3', type: 'plain', title: 'Target', text: 'C', labels: [], pinned: false, updatedAt: 20 },
    ];
    const { notebook, elements } = loadNotebook(notes);
    const input = elements['note-labels'];
    const menu = elements['note-label-menu'];
    const optionText = btn => btn.children.filter(c => typeof c === 'string').join('');
    const menuLabels = () => menu.children.map(optionText);

    const typeInto = (value, start = value.length, end = start) => {
        input.value = value;
        input.setSelectionRange(start, end);
        input.dispatch('input', { target: input });
    };
    const pressKey = (key, extra = {}) => {
        let prevented = false;
        let stopped = false;
        input.dispatch('keydown', {
            key,
            preventDefault() { prevented = true; },
            stopPropagation() { stopped = true; },
            ...extra,
        });
        return { prevented, stopped };
    };
    const pressTab = (extra = {}) => pressKey('Tab', extra).prevented;

    notebook.open('n3');
    assert.equal(menu.hidden, true);

    // Double-Tab on an empty input arms on first Tab and opens the dropdown listing all existing labels on second Tab.
    typeInto('');
    assert.equal(pressTab(), true);
    assert.equal(menu.hidden, true);
    assert.equal(input.value, '');
    assert.equal(pressTab(), true);
    assert.equal(menu.hidden, false);
    assert.equal(input.getAttribute('aria-expanded'), 'true');
    assert.deepStrictEqual(menuLabels(), ['ideas', 'my label', 'personal', 'pomodoro', 'Work', 'workout', 'writing']);
    assert.equal(menu.children[0].getAttribute('aria-selected'), 'true');

    // ArrowDown / ArrowUp / Tab navigate the dropdown; Enter inserts the highlighted label and closes it.
    assert.equal(pressKey('ArrowDown').prevented, true);
    assert.equal(menu.children[1].getAttribute('aria-selected'), 'true');
    assert.equal(pressKey('Tab').prevented, true);
    assert.equal(menu.children[2].getAttribute('aria-selected'), 'true');
    assert.equal(pressKey('ArrowUp').prevented, true);
    assert.equal(menu.children[1].getAttribute('aria-selected'), 'true');
    assert.equal(pressKey('Enter').prevented, true);
    assert.equal(menu.hidden, true);
    assert.equal(input.getAttribute('aria-expanded'), 'false');
    assert.equal(input.value, 'my label');
    assert.deepStrictEqual(plain(notebook.draft.labels), ['my label']);

    // Double-Tab on a prefix completes on first Tab, then opens a dropdown of matching labels on second Tab.
    typeInto('w');
    assert.equal(pressTab(), true);
    assert.equal(input.value, 'Work');
    assert.equal(input.selectionStart, 4);
    assert.equal(menu.hidden, true);
    assert.deepStrictEqual(plain(notebook.draft.labels), ['Work']);

    assert.equal(pressTab(), true);
    assert.equal(menu.hidden, false);
    assert.deepStrictEqual(menuLabels(), ['Work', 'workout', 'writing']);

    // Clicking an option in the dropdown selects it and replaces the completed label.
    let mousedownPrevented = false;
    menu.children[1].dispatch('mousedown', { preventDefault() { mousedownPrevented = true; } });
    assert.equal(mousedownPrevented, true);
    menu.children[1].dispatch('click');
    assert.equal(menu.hidden, true);
    assert.equal(input.value, 'workout');
    assert.equal(input.selectionStart, 7);
    assert.deepStrictEqual(plain(notebook.draft.labels), ['workout']);

    // Escape closes the dropdown without changing the value or closing the dialog.
    typeInto('w');
    assert.equal(pressTab(), true);
    assert.equal(pressTab(), true);
    assert.equal(menu.hidden, false);
    const esc = pressKey('Escape');
    assert.equal(esc.prevented, true);
    assert.equal(esc.stopped, true);
    assert.equal(menu.hidden, true);
    assert.equal(input.value, 'Work');
    assert.equal(elements['note-dialog'].open, true);

    // Double-Tab after a trailing comma (with or without space) lists only unused labels and inserts cleanly.
    typeInto('personal,');
    assert.equal(pressTab(), true);
    assert.equal(pressTab(), true);
    assert.equal(menu.hidden, false);
    assert.ok(!menuLabels().includes('personal'));
    menu.children[0].dispatch('click'); // 'ideas'
    assert.equal(input.value, 'personal, ideas');
    assert.deepStrictEqual(plain(notebook.draft.labels), ['personal', 'ideas']);

    // Comma-separated prefix autocomplete skips already-used labels and preserves spacing.
    typeInto('personal, p');
    assert.equal(pressTab(), true);
    assert.equal(input.value, 'personal, pomodoro');
    assert.equal(input.selectionStart, 'personal, pomodoro'.length);
    assert.deepStrictEqual(plain(notebook.draft.labels), ['personal', 'pomodoro']);
    // Only one remaining match, so a second Tab falls through to focus movement.
    assert.equal(pressTab(), false);

    // Completing a segment in the middle of comma-separated labels preserves following labels.
    typeInto('id, personal', 2);
    assert.equal(pressTab(), true);
    assert.equal(input.value, 'ideas, personal');
    assert.equal(input.selectionStart, 5);
    assert.deepStrictEqual(plain(notebook.draft.labels), ['ideas', 'personal']);

    // Multi-word existing labels complete even after typing the space.
    typeInto('my ');
    assert.equal(pressTab(), true);
    assert.equal(input.value, 'my label');

    // Autosaving a half-typed label does not pollute autocomplete candidates.
    typeInto('wo');
    notebook._autosave();
    assert.deepStrictEqual(plain(notebook.store.get('n3').labels), ['wo']);
    assert.equal(pressTab(), true);
    assert.equal(input.value, 'Work');

    // Non-matching prefix, exact match (not cycling), mid-word caret, selection, and modifiers do not hijack Tab.
    typeInto('brandnew');
    assert.equal(pressTab(), false);
    typeInto('ideas');
    assert.equal(pressTab(), false);
    typeInto('wo', 1);
    assert.equal(pressTab(), false);
    typeInto('wo', 0, 2);
    assert.equal(pressTab(), false);
    typeInto('w');
    assert.equal(pressTab({ shiftKey: true }), false);
    assert.equal(pressTab({ ctrlKey: true }), false);
    assert.equal(pressTab({ isComposing: true }), false);

    // Closing the editor persists the autocompleted label.
    typeInto('id');
    assert.equal(pressTab(), true);
    elements['note-dialog'].close();
    assert.deepStrictEqual(plain(notebook.store.get('n3').labels), ['ideas']);

    // With no existing labels at all, Tab on an empty input falls through to focus movement.
    const emptyEnv = loadNotebook([{ id: 'solo', type: 'plain', title: 'Solo', text: 'Hi', labels: [], pinned: false, updatedAt: 1 }]);
    emptyEnv.notebook.open('solo');
    let soloPrevented = false;
    emptyEnv.elements['note-labels'].dispatch('keydown', { key: 'Tab', preventDefault() { soloPrevented = true; } });
    assert.equal(soloPrevented, false);
});
