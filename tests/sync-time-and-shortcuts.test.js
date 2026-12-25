import test from 'node:test';
import assert from 'node:assert';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const source = file => readFileSync(new URL(`../js/${file}`, import.meta.url), 'utf8');
const plain = value => JSON.parse(JSON.stringify(value));

function makeNode(tag = 'div', props = {}) {
    const n = {
        tag,
        tagName: tag.toUpperCase(),
        type: props.type || '',
        className: props.class || '',
        dataset: { ...(props.dataset || {}) },
        attrs: {},
        style: {},
        hidden: false,
        open: false,
        disabled: false,
        value: '',
        textContent: '',
        innerHTML: '',
        placeholder: '',
        title: '',
        children: [],
        listeners: {},
        focused: 0,
        blurred: 0,
        selected: 0,
        parent: null,
        classList: {
            set: new Set((props.class || '').split(/\s+/).filter(Boolean)),
            add(name) { this.set.add(name); },
            remove(name) { this.set.delete(name); },
            toggle(name, force) {
                if (force === undefined) {
                    if (this.set.has(name)) this.set.delete(name);
                    else this.set.add(name);
                } else if (force) this.set.add(name);
                else this.set.delete(name);
            },
            contains(name) { return this.set.has(name); },
        },
        setAttribute(k, v) { this.attrs[k] = String(v); },
        getAttribute(k) { return this.attrs[k]; },
        removeAttribute(k) { delete this.attrs[k]; },
        addEventListener(type, fn, capture = false) {
            (this.listeners[type] ||= []).push({ fn, capture: !!capture });
        },
        dispatch(type, event = {}) {
            const list = this.listeners[type] || [];
            for (const entry of list.filter(e => e.capture)) entry.fn(event);
            for (const entry of list.filter(e => !e.capture)) entry.fn(event);
        },
        append(...items) {
            for (const item of items.flat().filter(Boolean)) {
                if (typeof item === 'object') item.parent = this;
                this.children.push(item);
            }
        },
        replaceChildren(...items) {
            this.children = [];
            this.append(...items);
        },
        closest(sel) {
            let cur = this;
            while (cur) {
                if (sel === '.note-card' && cur.classList.contains('note-card')) return cur;
                if (sel === '.cm-editor' && cur.classList.contains('cm-editor')) return cur;
                if (sel === '#note-panel-labels' && cur.id === 'note-panel-labels') return cur;
                if (sel === '#note-items' && cur.id === 'note-items') return cur;
                cur = cur.parent;
            }
            return null;
        },
        querySelector(sel) {
            if (sel === '[data-notes-view="active"]') return this.children.find(c => c.dataset?.notesView === 'active') || null;
            if (sel === '[data-notes-view="archived"]') return this.children.find(c => c.dataset?.notesView === 'archived') || null;
            if (sel === '[aria-pressed="true"]') return this.children.find(c => c.attrs?.['aria-pressed'] === 'true') || null;
            return null;
        },
        querySelectorAll(sel) {
            const out = [];
            const walk = node => {
                for (const child of node.children || []) {
                    if (typeof child !== 'object') continue;
                    if (sel === '.note-card' && child.classList.contains('note-card')) out.push(child);
                    walk(child);
                }
            };
            walk(this);
            return out;
        },
        setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; },
        setRangeText(insert, start, end) {
            this.value = this.value.slice(0, start) + insert + this.value.slice(end);
        },
        dispatchEvent(ev) { this.dispatch(ev.type, ev); },
        select() { this.selected++; },
        scrollIntoView() {},
        focus() {
            this.focused++;
            if (this._doc) this._doc.activeElement = this;
        },
        blur() {
            this.blurred++;
            if (this._doc && this._doc.activeElement === this) this._doc.activeElement = null;
        },
        showModal() { this.open = true; },
        close() {
            this.open = false;
            if (this._doc) this._doc.activeElement = null;
            this.dispatch('close');
        },
    };
    return n;
}

function collectText(node) {
    if (!node) return '';
    if (typeof node === 'string') return node;
    return (node.textContent || '') + (node.children || []).map(collectText).join('');
}

function setupNotebookEnv({ initialNotes, signedIn = true, serverVersion = 1, online = true, wide = true, userAgent = '', touchOnly = false } = {}) {
    const ids = [
        'notes-grid', 'notes-labels', 'notes-search', 'notes-search-icon', 'notes-view', 'notes-sync-status',
        'notes-new-text', 'notes-new-list', 'notes-new-markdown',
        'note-dialog', 'note-form', 'note-title', 'note-text', 'note-code', 'note-preview',
        'note-body', 'note-items', 'note-calendar-links', 'note-chips', 'note-panel-colors', 'note-panel-priority',
        'note-panel-labels', 'note-labels', 'note-label-menu', 'note-pin', 'note-color-button',
        'note-priority-button', 'note-label-button', 'note-calendar-button', 'note-archive-button', 'note-settings',
        'note-menu', 'note-to-plain', 'note-to-list', 'note-to-markdown', 'note-toggle-calendar',
        'note-delete', 'note-edited', 'note-sync-status', 'note-format', 'note-format-tools', 'note-preview-toggle',
        'note-split-toggle', 'note-switcher-dialog', 'note-switcher-input', 'note-switcher-list',
    ];
    const docListeners = {};
    const windowListeners = {};
    const storage = new Map();
    const server = { notes: structuredClone(initialNotes), version: serverVersion };
    let isOnline = online;
    let currentHash = '#/notes';
    let uuid = 0;
    const toasts = [];
    const formats = [];

    const doc = {
        hidden: false,
        visibilityState: 'visible',
        activeElement: null,
        getElementById: id => elements[id] || null,
        querySelector(sel) {
            if (sel === '.note-composer') return composer;
            if (sel === 'dialog[open]') {
                return ['note-dialog', 'note-switcher-dialog'].map(id => elements[id]).find(d => d.open) || null;
            }
            if (sel === 'dialog[open]:not(#note-dialog)') {
                return elements['note-switcher-dialog'].open ? elements['note-switcher-dialog'] : null;
            }
            return null;
        },
        querySelectorAll: () => [],
        createElement: tag => {
            const el = makeNode(tag);
            el._doc = doc;
            return el;
        },
        addEventListener(type, fn) { (docListeners[type] ||= []).push(fn); },
        dispatchEvent(ev) {
            for (const fn of docListeners[ev.type] || []) fn(ev);
        },
    };

    const elements = Object.fromEntries(ids.map(id => {
        const tag = id.includes('dialog') ? 'dialog'
            : (id === 'notes-search' || id === 'note-title' || id === 'note-labels' || id === 'note-switcher-input') ? 'input'
            : id === 'note-text' ? 'textarea'
            : 'div';
        const el = makeNode(tag);
        el.id = id;
        el._doc = doc;
        return [id, el];
    }));
    const activeBtn = makeNode('button', { dataset: { notesView: 'active' } });
    const archiveBtn = makeNode('button', { dataset: { notesView: 'archived' } });
    elements['notes-view'].append(activeBtn, archiveBtn);
    const composer = makeNode('div', { class: 'note-composer' });
    composer._doc = doc;

    const auth = {
        user: signedIn ? { userId: 'user-1', email: 'me@example.com', name: 'Me' } : null,
        ready: Promise.resolve(),
        docs: [],
        sessionExpired() { auth.user = null; },
    };

    const sandbox = {
        console, JSON, Date, Math, Number, String, Array, Map, Set, Object, Promise, structuredClone, Response,
        setTimeout, clearTimeout, setInterval: () => 0,
        crypto: { randomUUID: () => `id-${++uuid}` },
        localStorage: {
            get length() { return storage.size; },
            key: i => [...storage.keys()][i] ?? null,
            getItem: key => storage.has(key) ? storage.get(key) : null,
            setItem: (key, value) => storage.set(key, String(value)),
            removeItem: key => storage.delete(key),
        },
        matchMedia: query => ({
            matches: query.includes('min-width') ? wide : query.includes('pointer: coarse') ? touchOnly : false,
            addEventListener() {},
        }),
        navigator: { userAgent },
        CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
        Event: class Event { constructor(type) { this.type = type; } },
        settleSchedule: () => {},
        toast: (lines, opts) => toasts.push({ lines, opts }),
        hasMarkdown: text => /[*#`[\]]/.test(text || ''),
        renderMarkdown: text => text || '',
        formatEdit: (kind, value, start, end) => {
            formats.push(kind);
            return { start, end, insert: `~~${value.slice(start, end)}~~`, selStart: start + 2, selEnd: end + 2 };
        },
        currentView: () => currentHash.replace(/^#\/?/, '') || 'pomodoro',
        location: {
            get hash() { return currentHash; },
            set hash(val) { currentHash = val; },
        },
        el: (tag, props = {}, ...children) => {
            const n = makeNode(tag, props);
            n._doc = doc;
            for (const [k, v] of Object.entries(props)) {
                if (k === 'class' || k === 'dataset' || v === undefined || v === null || v === false) continue;
                if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
                else n.setAttribute(k, v === true ? '' : v);
            }
            n.append(...children);
            return n;
        },
        document: doc,
        window: {
            APP_CONFIG: { BACKEND_API_URL: '' },
            minuetAuth: auth,
            addEventListener(type, fn) { (windowListeners[type] ||= []).push(fn); },
        },
        fetch: async (url, options = {}) => {
            if (!isOnline) throw new TypeError('Failed to fetch');
            if (options.method !== 'POST') return new Response(JSON.stringify(server));
            const body = JSON.parse(options.body);
            if (body.version !== server.version) return new Response(JSON.stringify(server), { status: 409 });
            server.notes = structuredClone(body.notes);
            server.version++;
            return new Response(JSON.stringify({ version: server.version }));
        },
    };
    vm.createContext(sandbox);
    vm.runInContext(
        source('sync.js') + source('calendar-core.js') + source('tasks-core.js') + source('notebook.js') + '\nglobalThis.nb = notebook;',
        sandbox,
    );

    const fireDocKey = (key, extra = {}) => {
        let prevented = false;
        let stopped = false;
        const ev = {
            type: 'keydown',
            key,
            target: extra.target || doc.activeElement || null,
            preventDefault() { prevented = true; this.defaultPrevented = true; },
            stopPropagation() { stopped = true; },
            ...extra,
        };
        doc.dispatchEvent(ev);
        return { prevented, stopped };
    };
    const fireDialogKey = (key, extra = {}) => {
        let prevented = false;
        let stopped = false;
        const ev = {
            type: 'keydown',
            key,
            preventDefault() { prevented = true; this.defaultPrevented = true; },
            stopPropagation() { stopped = true; },
            ...extra,
        };
        elements['note-dialog'].dispatch('keydown', ev);
        return { prevented, stopped };
    };

    return {
        notebook: sandbox.nb,
        elements,
        doc,
        auth,
        server,
        storage,
        toasts,
        formats,
        sandbox,
        setOnline(v) { isOnline = v; },
        getHash: () => currentHash,
        setHash: h => { currentHash = h; },
        fireDocKey,
        fireDialogKey,
    };
}

test('SyncedDoc tracks lastSyncedAt across load, save, refresh, offline reload, and signOut cleanup', async () => {
    const notes = [{ id: 'n1', title: 'Alpha', text: 'Cloud note', labels: [], updatedAt: 100 }];
    const env = setupNotebookEnv({ initialNotes: notes, signedIn: true, online: true });
    await env.auth.ready;
    await env.notebook.store.doc.load();

    const firstSync = env.notebook.store.doc.lastSyncedAt;
    assert.ok(typeof firstSync === 'number' && firstSync > 0, 'load() should record lastSyncedAt');
    assert.strictEqual(Number(env.storage.get('notebook:synced:user-1')), firstSync);

    // Toolbar indicator reflects cloud sync time.
    const toolbarText = collectText(env.elements['notes-sync-status']);
    assert.match(toolbarText, /Cloud synced /);
    assert.strictEqual(env.elements['notes-sync-status'].dataset.sync, 'synced');

    // Refresh with unchanged server version still confirms cloud state and refreshes lastSyncedAt.
    await new Promise(resolve => setTimeout(resolve, 10));
    await env.notebook.store.doc.refresh();
    assert.ok(env.notebook.store.doc.lastSyncedAt >= firstSync);

    // Opening Note n1 shows per-note cloud synced status and timestamp.
    env.notebook.open('n1');
    assert.strictEqual(env.elements['note-sync-status'].dataset.sync, 'synced');
    assert.match(collectText(env.elements['note-sync-status']), /Cloud synced /);
    assert.match(env.elements['note-sync-status'].title, /Confirmed in the cloud at/);

    // Going offline and editing Note n1 marks Note n1 as saved locally / not synced,
    // while Note n2 (untouched) still shows Offline · Cloud synced <time>.
    env.notebook.store.upsert({ id: 'n2', title: 'Beta', text: 'Untouched', labels: [] });
    await env.notebook.store.doc.saving;
    env.elements['note-dialog'].close();

    env.setOnline(false);
    env.notebook.open('n1');
    env.notebook.draft.text = 'Offline edit';
    env.notebook._autosave();
    await env.notebook.store.doc.saving;
    assert.strictEqual(env.elements['note-sync-status'].dataset.sync, 'pending');
    assert.match(collectText(env.elements['note-sync-status']), /Saved locally · last sync/);

    env.elements['note-dialog'].close();
    env.notebook.open('n2');
    assert.strictEqual(env.elements['note-sync-status'].dataset.sync, 'offline');
    assert.match(collectText(env.elements['note-sync-status']), /Offline · Cloud synced /);
    env.elements['note-dialog'].close();
});

test('Signed-out notes clearly show Local storage only in both toolbar and note editor', () => {
    const notes = [{ id: 'n1', title: 'Local Note', text: 'Only here', labels: [], updatedAt: 100 }];
    const env = setupNotebookEnv({ initialNotes: notes, signedIn: false });
    env.notebook.store._set(notes);
    env.notebook._renderSyncIndicators();

    assert.strictEqual(env.elements['notes-sync-status'].dataset.sync, 'local');
    assert.match(collectText(env.elements['notes-sync-status']), /Local storage only/);

    env.notebook.open('n1');
    assert.strictEqual(env.elements['note-sync-status'].dataset.sync, 'local');
    assert.match(collectText(env.elements['note-sync-status']), /Local storage only/);
});

test('signin.js displays last cloud sync time in account status and cleans up synced keys on signOut', async () => {
    const storage = new Map([
        ['notebook:cache:user-1', '{"value":[],"version":1}'],
        ['notebook:synced:user-1', String(Date.now())],
    ]);
    const makeEl = () => ({
        hidden: false, disabled: false, textContent: '', innerHTML: '', title: '', dataset: {}, children: [], attrs: {},
        classList: { toggle() {} },
        setAttribute(k, v) { this.attrs[k] = v; },
        removeAttribute(k) { delete this.attrs[k]; },
        append(...items) { this.children.push(...items); },
        querySelector() { return { dataset: {} }; },
    });
    const els = Object.fromEntries([
        'signin-toggle', 'signin-methods', 'account-panel', 'account-name', 'account-email',
        'account-sync-status', 'sync-now-button', 'sync-banner', 'sync-banner-text',
    ].map(id => [id, makeEl()]));
    const user = { userId: 'user-1', name: 'Me', email: 'me@example.com' };
    const docListeners = {};
    const sandbox = {
        console, CustomEvent, Date,
        window: { APP_CONFIG: { BACKEND_API_URL: '' }, addEventListener() {} },
        document: {
            getElementById: id => els[id] || null,
            createElement: () => makeEl(),
            createTextNode: text => text,
            addEventListener(type, fn) { (docListeners[type] ||= []).push(fn); },
            dispatchEvent(ev) { for (const fn of docListeners[ev.type] || []) fn(ev); },
        },
        localStorage: {
            get length() { return storage.size; },
            key: i => [...storage.keys()][i] ?? null,
            getItem: key => storage.has(key) ? storage.get(key) : null,
            setItem: (key, value) => storage.set(key, String(value)),
            removeItem: key => storage.delete(key),
        },
        confirm: () => true,
        fetch: async () => new Response(JSON.stringify(user)),
    };
    vm.createContext(sandbox);
    vm.runInContext(source('sync.js') + source('signin.js'), sandbox);
    await sandbox.window.minuetAuth.ready;
    const syncedAt = Date.now();
    sandbox.window.minuetAuth.docs.push({ status: 'synced', lastSyncedAt: syncedAt, settle: () => Promise.resolve() });
    sandbox.document.dispatchEvent(new CustomEvent('minuet:sync'));

    assert.match(els['account-sync-status'].textContent, /^Synced to cloud · /);
    assert.match(els['signin-toggle'].title, /Cloud synced /);
    assert.strictEqual(els['sync-now-button'].hidden, false);

    await vm.runInContext('signOut()', sandbox);
    assert.strictEqual(storage.has('notebook:synced:user-1'), false);
    assert.strictEqual(storage.has('notebook:cache:user-1'), false);
});

test('Notes page shortcuts create notes, search, filter labels, toggle archive, and navigate/act on cards', async () => {
    const notes = [
        { id: 'n1', type: 'plain', title: 'Pinned Alpha', text: 'First', labels: ['work'], pinned: true, updatedAt: 10 },
        { id: 'n2', type: 'plain', title: 'Beta Note', text: 'Second', labels: ['ideas'], pinned: false, updatedAt: 30 },
        { id: 'n3', type: 'plain', title: 'Gamma Note', text: 'Third', labels: ['work'], pinned: false, updatedAt: 20 },
    ];
    const env = setupNotebookEnv({ initialNotes: notes });
    await env.notebook.store.doc.load();

    // Create plain (c), checklist (l), markdown (m).
    env.fireDocKey('c');
    assert.strictEqual(env.notebook.draft.type, 'plain');
    env.elements['note-dialog'].close();

    env.fireDocKey('l');
    assert.strictEqual(env.notebook.draft.type, 'list');
    env.elements['note-dialog'].close();

    env.fireDocKey('m');
    assert.strictEqual(env.notebook.draft.type, 'markdown');
    env.elements['note-dialog'].close();

    // "/" focuses search; Enter opens first match; Escape clears search.
    env.fireDocKey('/');
    assert.strictEqual(env.doc.activeElement, env.elements['notes-search']);
    env.elements['notes-search'].value = 'Beta';
    env.notebook.render();
    env.elements['notes-search'].dispatch('keydown', { key: 'Enter', preventDefault() {} });
    assert.strictEqual(env.notebook.draft.id, 'n2');
    env.elements['note-dialog'].close();
    env.elements['notes-search'].dispatch('keydown', { key: 'Escape', preventDefault() {} });
    assert.strictEqual(env.elements['notes-search'].value, '');
    env.elements['notes-search'].blur();

    // Cycle label filters with ] / [ and clear with 0.
    assert.strictEqual(env.notebook.label, null);
    env.fireDocKey(']');
    assert.strictEqual(env.notebook.label, 'ideas');
    env.fireDocKey(']');
    assert.strictEqual(env.notebook.label, 'work');
    env.fireDocKey('[');
    assert.strictEqual(env.notebook.label, 'ideas');
    env.fireDocKey('0');
    assert.strictEqual(env.notebook.label, null);

    // Toggle Notes/Archive with "a".
    env.fireDocKey('a');
    assert.strictEqual(env.notebook.archived, true);
    env.fireDocKey('a');
    assert.strictEqual(env.notebook.archived, false);

    // Navigate cards with j / k in visual order (Pinned Alpha -> Beta Note -> Gamma Note).
    env.fireDocKey('j');
    assert.strictEqual(env.doc.activeElement.dataset.noteId, 'n1');
    env.fireDocKey('j');
    assert.strictEqual(env.doc.activeElement.dataset.noteId, 'n2');
    env.fireDocKey('k');
    assert.strictEqual(env.doc.activeElement.dataset.noteId, 'n1');

    // Pin toggle (p) on focused card.
    env.fireDocKey('p');
    assert.strictEqual(env.notebook.store.get('n1').pinned, false);
    assert.strictEqual(env.doc.activeElement.dataset.noteId, 'n1');

    // Shift+L opens focused card straight to Labels panel and focuses #note-labels.
    env.fireDocKey('L', { shiftKey: true });
    assert.strictEqual(env.notebook.draft.id, 'n1');
    assert.strictEqual(env.elements['note-panel-labels'].hidden, false);
    assert.strictEqual(env.doc.activeElement, env.elements['note-labels']);
    env.elements['note-dialog'].close();

    // Shift+A archives focused card.
    env.fireDocKey('j'); // focuses first card (n2, updatedAt 30)
    const focused = env.doc.activeElement.dataset.noteId;
    env.fireDocKey('A', { shiftKey: true });
    assert.strictEqual(env.notebook.store.get(focused).archived, true);

    // Single-key shortcuts are ignored when typing inside an editable input.
    const fakeInput = makeNode('input', { type: 'text' });
    env.fireDocKey('c', { target: fakeInput });
    assert.strictEqual(env.notebook.draft, null);
});

test('Note editor shortcuts support labels, colour, priority, pin, archive, sync, preview, switching, and macOS Alt codes', async () => {
    const notes = [
        { id: 'pomodoro-todo', type: 'list', title: 'To-do list', labels: ['pomodoro'], items: [], pinned: false, updatedAt: 1 },
        { id: 'pomodoro-diary', type: 'text', title: 'Distraction diary', labels: ['pomodoro'], text: '', pinned: false, updatedAt: 1 },
        { id: 'n1', type: 'markdown', title: 'Doc One', text: '# Heading\nhello', labels: ['work'], pinned: true, updatedAt: 30 },
        { id: 'n2', type: 'plain', title: 'Doc Two', text: 'Second note', labels: ['ideas'], pinned: false, updatedAt: 20 },
        { id: 'n3', type: 'plain', title: 'Doc Three', text: 'Third note', labels: [], pinned: false, updatedAt: 10 },
    ];
    const env = setupNotebookEnv({ initialNotes: notes, wide: true });
    await env.notebook.store.doc.load();

    env.notebook.open('n1');
    assert.strictEqual(env.notebook.previewing, true);

    // Alt+V toggles Markdown preview -> Edit; Alt+S toggles Side-by-side.
    env.fireDialogKey('v', { altKey: true, code: 'KeyV' });
    assert.strictEqual(env.notebook.previewing, false);
    const splitBefore = env.notebook.split;
    env.fireDialogKey('s', { altKey: true, code: 'KeyS' });
    assert.strictEqual(env.notebook.split, !splitBefore);

    // Alt+L opens Labels panel even when macOS Option+L alters event.key to "¬".
    env.fireDialogKey('¬', { altKey: true, code: 'KeyL' });
    assert.strictEqual(env.elements['note-panel-labels'].hidden, false);
    assert.strictEqual(env.doc.activeElement, env.elements['note-labels']);

    // Escape closes the open Labels panel first without closing the note dialog!
    const escPanel = env.fireDialogKey('Escape');
    assert.strictEqual(escPanel.prevented, true);
    assert.strictEqual(env.elements['note-panel-labels'].hidden, true);
    assert.strictEqual(env.elements['note-dialog'].open, true);

    // Alt+C opens Colour panel; Alt+Shift+P opens Priority panel.
    env.fireDialogKey('c', { altKey: true, code: 'KeyC' });
    assert.strictEqual(env.elements['note-panel-colors'].hidden, false);
    env.fireDialogKey('P', { altKey: true, shiftKey: true, code: 'KeyP' });
    assert.strictEqual(env.elements['note-panel-priority'].hidden, false);
    assert.strictEqual(env.elements['note-panel-colors'].hidden, true);

    // Alt+P toggles pin.
    env.fireDialogKey('p', { altKey: true, code: 'KeyP' });
    assert.strictEqual(env.notebook.draft.pinned, false);
    env.fireDialogKey('p', { altKey: true, code: 'KeyP' });
    assert.strictEqual(env.notebook.draft.pinned, true);

    // Alt+T focuses title; Alt+B focuses body.
    env.fireDialogKey('t', { altKey: true, code: 'KeyT' });
    assert.strictEqual(env.doc.activeElement, env.elements['note-title']);
    env.fireDialogKey('b', { altKey: true, code: 'KeyB' });
    assert.strictEqual(env.doc.activeElement, env.elements['note-text']);

    // Ctrl+Shift+X triggers strikethrough formatting in Markdown textarea.
    env.elements['note-text'].setSelectionRange(0, 5);
    env.elements['note-text'].dispatch('keydown', { key: 'X', ctrlKey: true, shiftKey: true, preventDefault() {} });
    assert.deepStrictEqual(env.formats, ['strike']);

    // Ctrl+S immediately saves and syncs edits to cloud.
    env.notebook.draft.title = 'Doc One Edited';
    env.fireDialogKey('s', { ctrlKey: true, code: 'KeyS' });
    await env.notebook.store.doc.saving;
    assert.strictEqual(env.server.notes.find(n => n.id === 'n1').title, 'Doc One Edited');

    // Alt+] switches to next note in-place, saving any edits; Alt+[ goes back.
    env.fireDialogKey(']', { altKey: true, code: 'BracketRight' });
    assert.strictEqual(env.notebook.draft.id, 'n2');
    assert.strictEqual(env.elements['note-dialog'].open, true);
    env.fireDialogKey('[', { altKey: true, code: 'BracketLeft' });
    assert.strictEqual(env.notebook.draft.id, 'n1');

    // Alt+N saves current note and creates a new note of the same kind.
    env.fireDialogKey('n', { altKey: true, code: 'KeyN' });
    assert.strictEqual(env.notebook.draftIsNew, true);
    assert.strictEqual(env.notebook.draft.type, 'markdown');

    // Ctrl+Enter saves & closes the editor dialog.
    env.fireDialogKey('Enter', { ctrlKey: true });
    assert.strictEqual(env.elements['note-dialog'].open, false);
    assert.strictEqual(env.notebook.draft, null);
});

test('Quick Note Switcher (Alt+O) filters and switches notes even while editing another note', async () => {
    const notes = [
        { id: 'n1', type: 'plain', title: 'Alpha Plan', text: 'Roadmap', labels: ['work'], pinned: true, updatedAt: 30 },
        { id: 'n2', type: 'plain', title: 'Grocery List', text: 'Milk', labels: ['home'], pinned: false, updatedAt: 20 },
        { id: 'n3', type: 'plain', title: 'Old Archive', text: 'Past notes', labels: ['history'], archived: true, updatedAt: 10 },
    ];
    const env = setupNotebookEnv({ initialNotes: notes });
    await env.notebook.store.doc.load();

    // Open n1, edit it, then press Alt+O to open the switcher on top of the editor.
    env.notebook.open('n1');
    env.notebook.draft.text = 'Roadmap updated';
    env.fireDialogKey('o', { altKey: true, code: 'KeyO' });
    assert.strictEqual(env.elements['note-switcher-dialog'].open, true);
    assert.strictEqual(env.doc.activeElement, env.elements['note-switcher-input']);
    assert.strictEqual(env.notebook._switcherItems.length, 3);

    // Filter by label "home" and press Enter -> saves n1 and switches to n2.
    env.elements['note-switcher-input'].value = 'home';
    env.elements['note-switcher-input'].dispatch('input');
    assert.deepStrictEqual(plain(env.notebook._switcherItems.map(n => n.id)), ['n2']);
    env.elements['note-switcher-input'].dispatch('keydown', { key: 'Enter', preventDefault() {} });

    assert.strictEqual(env.elements['note-switcher-dialog'].open, false);
    assert.strictEqual(env.notebook.draft.id, 'n2');
    assert.strictEqual(env.notebook.store.get('n1').text, 'Roadmap updated');

    // Switch to an archived note via Alt+O -> switches view to Archive and opens it.
    env.fireDialogKey('o', { altKey: true, code: 'KeyO' });
    env.elements['note-switcher-input'].value = 'history';
    env.elements['note-switcher-input'].dispatch('input');
    env.elements['note-switcher-input'].dispatch('keydown', { key: 'Enter', preventDefault() {} });
    assert.strictEqual(env.notebook.archived, true);
    assert.strictEqual(env.notebook.draft.id, 'n3');
});

test('app.js switches views on 1-5 and toggles keyboard shortcuts modal on ?', () => {
    let hash = '#/pomodoro';
    const docListeners = {};
    const shortcutsDialog = makeNode('dialog');
    const closeBtn = makeNode('button');
    const triggerBtn = makeNode('button');
    const appContainer = makeNode('div');
    const template = { content: { cloneNode: () => makeNode('div') } };
    const sandbox = {
        console, CustomEvent,
        location: {
            get hash() { return hash; },
            set hash(v) { hash = v; },
        },
        document: {
            documentElement: { dataset: {} },
            getElementById: id => ({
                app: appContainer,
                'main-page-template': template,
                'shortcuts-dialog': shortcutsDialog,
                'shortcuts-dialog-close': closeBtn,
                'shortcuts-help-trigger': triggerBtn,
            }[id] || null),
            querySelector: sel => sel === 'dialog[open]' ? (shortcutsDialog.open ? shortcutsDialog : null) : null,
            querySelectorAll: () => [],
            addEventListener(type, fn) { (docListeners[type] ||= []).push(fn); },
            dispatchEvent(ev) { for (const fn of docListeners[ev.type] || []) fn(ev); },
        },
        window: { addEventListener() {} },
    };
    vm.createContext(sandbox);
    vm.runInContext(source('app.js'), sandbox);

    const press = (key, extra = {}) => {
        let prevented = false;
        sandbox.document.dispatchEvent({
            type: 'keydown',
            key,
            preventDefault() { prevented = true; this.defaultPrevented = true; },
            ...extra,
        });
        return prevented;
    };

    assert.strictEqual(press('2'), true);
    assert.strictEqual(hash, '#/notes');
    assert.strictEqual(press('3'), true);
    assert.strictEqual(hash, '#/calendar');

    // Ignored when typing inside a text input.
    assert.strictEqual(press('1', { target: makeNode('input', { type: 'text' }) }), false);
    assert.strictEqual(hash, '#/calendar');

    // "?" toggles the shortcuts modal.
    assert.strictEqual(press('?'), true);
    assert.strictEqual(shortcutsDialog.open, true);
    // While modal is open, number keys do not switch views.
    assert.strictEqual(press('1'), false);
    assert.strictEqual(hash, '#/calendar');
    assert.strictEqual(press('?'), true);
    assert.strictEqual(shortcutsDialog.open, false);
});

test('Keyboard shortcuts are disabled on Android and touch-only devices', async () => {
    const notes = [{ id: 'n1', type: 'plain', title: 'Mobile Note', text: 'Hi', labels: [], updatedAt: 10 }];
    const androidEnv = setupNotebookEnv({
        initialNotes: notes,
        userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36',
    });
    await androidEnv.notebook.store.doc.load();

    // Notes page shortcuts do nothing on Android.
    assert.strictEqual(androidEnv.fireDocKey('c').prevented, false);
    assert.strictEqual(androidEnv.notebook.draft, null);
    assert.strictEqual(androidEnv.fireDocKey('o', { altKey: true, code: 'KeyO' }).prevented, false);
    assert.strictEqual(androidEnv.elements['note-switcher-dialog'].open, false);

    // Editor shortcuts also stay off on Android.
    androidEnv.notebook.open('n1');
    assert.strictEqual(androidEnv.fireDialogKey('l', { altKey: true, code: 'KeyL' }).prevented, false);
    assert.strictEqual(androidEnv.elements['note-panel-labels'].hidden, true);
    androidEnv.elements['note-dialog'].close();

    // Coarse/touch-only pointer devices also disable shortcuts.
    const touchEnv = setupNotebookEnv({ initialNotes: notes, touchOnly: true });
    await touchEnv.notebook.store.doc.load();
    assert.strictEqual(touchEnv.fireDocKey('c').prevented, false);
    assert.strictEqual(touchEnv.notebook.draft, null);

    // app.js sets data-shortcuts="off" and ignores 1-5 and ? on Android.
    let hash = '#/pomodoro';
    const docListeners = {};
    const shortcutsDialog = makeNode('dialog');
    const docEl = { dataset: {} };
    const sandbox = {
        console, CustomEvent,
        navigator: { userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8)' },
        location: { get hash() { return hash; }, set hash(v) { hash = v; } },
        document: {
            documentElement: docEl,
            getElementById: id => ({
                app: makeNode('div'),
                'main-page-template': { content: { cloneNode: () => makeNode('div') } },
                'shortcuts-dialog': shortcutsDialog,
            }[id] || null),
            querySelector: () => null,
            querySelectorAll: () => [],
            addEventListener(type, fn) { (docListeners[type] ||= []).push(fn); },
            dispatchEvent(ev) { for (const fn of docListeners[ev.type] || []) fn(ev); },
        },
        window: { addEventListener() {} },
    };
    vm.createContext(sandbox);
    vm.runInContext(source('app.js'), sandbox);
    assert.strictEqual(docEl.dataset.shortcuts, 'off');
    let prevented = false;
    sandbox.document.dispatchEvent({ type: 'keydown', key: '2', preventDefault() { prevented = true; } });
    sandbox.document.dispatchEvent({ type: 'keydown', key: '?', preventDefault() { prevented = true; } });
    assert.strictEqual(prevented, false);
    assert.strictEqual(hash, '#/pomodoro');
    assert.strictEqual(shortcutsDialog.open, false);
});
