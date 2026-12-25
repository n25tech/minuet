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
        scrollTop: 0,
        scrollHeight: 600,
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
        click() { this.dispatch('click', { target: this }); },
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
                if (sel === '.note-item' && cur.classList.contains('note-item')) return cur;
                if (sel === '.cm-editor' && cur.classList.contains('cm-editor')) return cur;
                if (sel === '#note-panel-labels' && cur.id === 'note-panel-labels') return cur;
                if (sel === '#note-items' && cur.id === 'note-items') return cur;
                cur = cur.parent;
            }
            return null;
        },
        getBoundingClientRect: () => ({ top: 0, bottom: 20, height: 20 }),
        querySelector(sel) {
            if (sel === '[data-notes-view="active"]') return this.children.find(c => c.dataset?.notesView === 'active') || null;
            if (sel === '[data-notes-view="archived"]') return this.children.find(c => c.dataset?.notesView === 'archived') || null;
            if (sel === '[aria-pressed="true"]') return this.children.find(c => c.attrs?.['aria-pressed'] === 'true') || null;
            const itemMatch = sel.match(/^\.note-item\[data-item-id="([^"]+)"\]$/);
            if (itemMatch) return this.children.find(c => c.dataset?.itemId === itemMatch[1]) || null;
            const inputMatch = sel.match(/^\[data-item-id="([^"]+)"\] input\[type="text"\]$/);
            if (inputMatch) {
                const row = this.children.find(c => c.dataset?.itemId === inputMatch[1]);
                const findInput = node => {
                    if (!node || !node.children) return null;
                    for (const child of node.children) {
                        if (child.tag === 'input' && child.attrs?.type === 'text') return child;
                        const nested = findInput(child);
                        if (nested) return nested;
                    }
                    return null;
                };
                return findInput(row);
            }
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

function setupNotebookEnv({
    initialNotes,
    signedIn = true,
    serverVersion = 1,
    online = true,
    wide = true,
    userAgent = '',
    touchOnly = false,
    vimActive = false,
} = {}) {
    const ids = [
        'notes-grid', 'notes-labels', 'notes-search', 'notes-search-icon', 'notes-view',
        'notes-sync-status', 'notes-sync-now',
        'notes-new-text', 'notes-new-list', 'notes-new-markdown',
        'note-dialog', 'note-form', 'note-title', 'note-text', 'note-code', 'note-preview',
        'note-body', 'note-items', 'note-calendar-links', 'note-chips', 'note-panel-colors', 'note-panel-priority',
        'note-panel-labels', 'note-labels', 'note-label-menu', 'note-pin', 'note-color-button',
        'note-priority-button', 'note-label-button', 'note-calendar-button', 'note-archive-button', 'note-settings',
        'note-menu', 'note-to-plain', 'note-to-list', 'note-to-markdown', 'note-toggle-calendar',
        'note-delete', 'note-edited', 'note-sync-status', 'note-sync-now', 'note-vim-mode',
        'note-format', 'note-format-tools', 'note-preview-toggle', 'note-split-toggle', 'note-split-stack-toggle', 'note-split-swap',
        'note-switcher-dialog', 'note-switcher-input', 'note-switcher-list',
        'label-picker-dialog', 'label-picker-input', 'label-picker-list',
    ];
    const docListeners = {};
    const windowListeners = {};
    const storage = new Map();
    const server = { notes: structuredClone(initialNotes), version: serverVersion };
    let isOnline = online;
    let currentHash = '#/notes';
    let uuid = 0;
    let getRequests = 0;
    let shortcutModeOn = vimActive;
    const toasts = [];
    const formats = [];
    const vimIndicators = [];

    const doc = {
        hidden: false,
        visibilityState: 'visible',
        activeElement: null,
        getElementById: id => elements[id] || null,
        querySelector(sel) {
            if (sel === '.note-composer') return composer;
            if (sel === 'dialog[open]') {
                return ['note-dialog', 'note-switcher-dialog', 'label-picker-dialog'].map(id => elements[id]).find(d => d.open) || null;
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
            : (id === 'notes-search' || id === 'note-title' || id === 'note-labels' || id === 'note-switcher-input' || id === 'label-picker-input') ? 'input'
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

    const desktopAllowed = () => !/Android/i.test(userAgent || '') && !touchOnly;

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
            isDesktopShortcutsEnabled: desktopAllowed,
            isShortcutModeActive: () => desktopAllowed() && shortcutModeOn,
            setVimIndicator: (mode, chord) => vimIndicators.push({ mode, chord }),
            addEventListener(type, fn) { (windowListeners[type] ||= []).push(fn); },
        },
        fetch: async (url, options = {}) => {
            if (!isOnline) throw new TypeError('Failed to fetch');
            if (options.method !== 'POST') {
                getRequests++;
                return new Response(JSON.stringify(server));
            }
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
        vimIndicators,
        sandbox,
        getRequests: () => getRequests,
        setVimActive(v) {
            shortcutModeOn = v;
            doc.dispatchEvent(new sandbox.CustomEvent('minuet:shortcut-mode', { detail: { active: v } }));
        },
        setOnline(v) { isOnline = v; },
        getHash: () => currentHash,
        setHash: h => { currentHash = h; },
        fireDocKey,
        fireDialogKey,
    };
}

test('SyncedDoc tracks lastSyncedAt, shows per-note status, and manual Sync buttons trigger cloud sync', async () => {
    const notes = [{ id: 'n1', title: 'Alpha', text: 'Cloud note', labels: [], updatedAt: 100 }];
    const env = setupNotebookEnv({ initialNotes: notes, signedIn: true, online: true });
    await env.auth.ready;
    await env.notebook.store.doc.load();

    const firstSync = env.notebook.store.doc.lastSyncedAt;
    assert.ok(typeof firstSync === 'number' && firstSync > 0, 'load() should record lastSyncedAt');
    assert.strictEqual(Number(env.storage.get('notebook:synced:user-1')), firstSync);

    // Toolbar indicator & manual Sync button reflect cloud sync state.
    assert.match(collectText(env.elements['notes-sync-status']), /Cloud synced /);
    assert.strictEqual(env.elements['notes-sync-status'].dataset.sync, 'synced');
    assert.strictEqual(env.elements['notes-sync-now'].hidden, false);
    assert.match(collectText(env.elements['notes-sync-now']), /Sync/);

    // Clicking the subtle manual Sync button in Notes toolbar refreshes from the server.
    const getsBefore = env.getRequests();
    env.elements['notes-sync-now'].click();
    await new Promise(resolve => setTimeout(resolve, 15));
    assert.strictEqual(env.getRequests(), getsBefore + 1);
    assert.ok(env.notebook.store.doc.lastSyncedAt >= firstSync);

    // Opening Note n1 shows both the cloud synced pill and the manual Sync button in the editor footer.
    env.notebook.open('n1');
    assert.strictEqual(env.elements['note-sync-status'].dataset.sync, 'synced');
    assert.match(collectText(env.elements['note-sync-status']), /Cloud synced /);
    assert.strictEqual(env.elements['note-sync-now'].hidden, false);

    // Editing and clicking the editor's manual Sync button flushes edits to server immediately.
    env.notebook.draft.title = 'Alpha Manual Sync';
    env.elements['note-sync-now'].click();
    await env.notebook.store.doc.saving;
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.strictEqual(env.server.notes.find(n => n.id === 'n1').title, 'Alpha Manual Sync');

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

test('Signed-out notes show Local storage only and hide the manual Sync buttons', () => {
    const notes = [{ id: 'n1', title: 'Local Note', text: 'Only here', labels: [], updatedAt: 100 }];
    const env = setupNotebookEnv({ initialNotes: notes, signedIn: false });
    env.notebook.store._set(notes);
    env.notebook._renderSyncIndicators();

    assert.strictEqual(env.elements['notes-sync-status'].dataset.sync, 'local');
    assert.match(collectText(env.elements['notes-sync-status']), /Local storage only/);
    assert.strictEqual(env.elements['notes-sync-now'].hidden, true);

    env.notebook.open('n1');
    assert.strictEqual(env.elements['note-sync-status'].dataset.sync, 'local');
    assert.strictEqual(env.elements['note-sync-now'].hidden, true);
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
    sandbox.window.minuetAuth.docs.push({ status: 'synced', lastSyncedAt: Date.now(), settle: () => Promise.resolve() });
    sandbox.document.dispatchEvent(new CustomEvent('minuet:sync'));

    assert.match(els['account-sync-status'].textContent, /^Synced to cloud · /);
    assert.match(els['signin-toggle'].title, /Cloud synced /);
    assert.strictEqual(els['sync-now-button'].hidden, false);

    await vm.runInContext('signOut()', sandbox);
    assert.strictEqual(storage.has('notebook:synced:user-1'), false);
    assert.strictEqual(storage.has('notebook:cache:user-1'), false);
});

test('Shortcuts stay inactive until Vim shortcut mode is activated', async () => {
    const notes = [{ id: 'n1', type: 'plain', title: 'Alpha', text: 'Hi', labels: [], updatedAt: 10 }];
    const env = setupNotebookEnv({ initialNotes: notes, vimActive: false });
    await env.notebook.store.doc.load();

    // With Vim mode OFF, single-key commands do nothing.
    assert.strictEqual(env.fireDocKey('n').prevented, false);
    assert.strictEqual(env.notebook.draft, null);
    assert.strictEqual(env.fireDocKey('/').prevented, false);
    assert.strictEqual(env.fireDocKey('o').prevented, false);
    assert.strictEqual(env.elements['note-switcher-dialog'].open, false);

    // Opening a note with Vim mode OFF hides the Vim badge and does not intercept typing keys.
    env.notebook.open('n1');
    assert.strictEqual(env.elements['note-vim-mode'].hidden, true);
    assert.strictEqual(env.fireDialogKey('l').prevented, false);
    assert.strictEqual(env.elements['note-panel-labels'].hidden, true);
    env.elements['note-dialog'].close();
});

test('Notes page Vim controls navigate cards, create notes, filter labels, toggle archive, and sync', async () => {
    const notes = [
        { id: 'pomodoro-todo', type: 'list', title: 'To-do list', labels: ['pomodoro'], items: [], pinned: false, updatedAt: 1 },
        { id: 'pomodoro-diary', type: 'text', title: 'Distraction diary', labels: ['pomodoro'], text: '', pinned: false, updatedAt: 1 },
        { id: 'n1', type: 'plain', title: 'Pinned Alpha', text: 'First', labels: ['work'], pinned: true, updatedAt: 10 },
        { id: 'n2', type: 'plain', title: 'Beta Note', text: 'Second', labels: ['ideas'], pinned: false, updatedAt: 30 },
        { id: 'n3', type: 'plain', title: 'Gamma Note', text: 'Third', labels: ['work'], pinned: false, updatedAt: 20 },
    ];
    const env = setupNotebookEnv({ initialNotes: notes, vimActive: true });
    await env.notebook.store.doc.load();

    // Create plain (n), markdown (N), checklist (t) — all open in INSERT mode.
    env.fireDocKey('n');
    assert.strictEqual(env.notebook.draft.type, 'plain');
    assert.strictEqual(env.notebook.vimMode, 'insert');
    env.elements['note-dialog'].close();

    env.fireDocKey('N', { shiftKey: true });
    assert.strictEqual(env.notebook.draft.type, 'markdown');
    assert.strictEqual(env.notebook.vimMode, 'insert');
    env.elements['note-dialog'].close();

    env.fireDocKey('t');
    assert.strictEqual(env.notebook.draft.type, 'list');
    assert.strictEqual(env.notebook.vimMode, 'insert');
    env.elements['note-dialog'].close();

    // "/" focuses search; Enter opens first match in NORMAL mode; Escape clears search.
    env.fireDocKey('/');
    assert.strictEqual(env.doc.activeElement, env.elements['notes-search']);
    env.elements['notes-search'].value = 'Beta';
    env.notebook.render();
    env.elements['notes-search'].dispatch('keydown', { key: 'Enter', preventDefault() {} });
    assert.strictEqual(env.notebook.draft.id, 'n2');
    assert.strictEqual(env.notebook.vimMode, 'normal');
    env.elements['note-dialog'].close();
    env.elements['notes-search'].dispatch('keydown', { key: 'Escape', preventDefault() {} });
    assert.strictEqual(env.elements['notes-search'].value, '');
    env.elements['notes-search'].blur();

    // Label cycling with ] / [ and clearing with 0.
    assert.strictEqual(env.notebook.label, null);
    env.fireDocKey(']');
    assert.strictEqual(env.notebook.label, 'ideas');
    env.fireDocKey('[');
    assert.strictEqual(env.notebook.label, null);
    env.fireDocKey(']');
    env.fireDocKey('0');
    assert.strictEqual(env.notebook.label, null);

    // "g a" toggles Notes / Archive view.
    env.fireDocKey('g');
    env.fireDocKey('a');
    assert.strictEqual(env.notebook.archived, true);
    env.fireDocKey('g');
    env.fireDocKey('a');
    assert.strictEqual(env.notebook.archived, false);

    // "j" / "k" / "gg" / "G" navigate cards in visual order.
    env.fireDocKey('j');
    assert.strictEqual(env.doc.activeElement.dataset.noteId, 'n1');
    env.fireDocKey('j');
    assert.strictEqual(env.doc.activeElement.dataset.noteId, 'n2');
    env.fireDocKey('G', { shiftKey: true });
    assert.strictEqual(env.doc.activeElement.dataset.noteId, 'pomodoro-diary');
    env.fireDocKey('g');
    env.fireDocKey('g');
    assert.strictEqual(env.doc.activeElement.dataset.noteId, 'n1');

    // "i" on focused card opens it directly in INSERT mode.
    env.fireDocKey('i');
    assert.strictEqual(env.notebook.draft.id, 'n1');
    assert.strictEqual(env.notebook.vimMode, 'insert');
    env.elements['note-dialog'].close();

    // "p" pins/unpins, "L" opens directly to Labels panel, "a" archives, "w" triggers manual sync.
    env.fireDocKey('j'); // n1
    env.fireDocKey('p');
    assert.strictEqual(env.notebook.store.get('n1').pinned, false);
    env.fireDocKey('L', { shiftKey: true });
    assert.strictEqual(env.notebook.draft.id, 'n1');
    assert.strictEqual(env.elements['note-panel-labels'].hidden, false);
    assert.strictEqual(env.notebook.vimMode, 'insert');
    env.elements['note-dialog'].close();

    env.fireDocKey('j');
    const firstId = env.doc.activeElement.dataset.noteId;
    env.fireDocKey('a');
    assert.strictEqual(env.notebook.store.get(firstId).archived, true);

    const getsBefore = env.getRequests();
    env.fireDocKey('w');
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.strictEqual(env.getRequests(), getsBefore + 1);
});

test('Note editor Vim NORMAL and INSERT modes edit, label, colour, scroll, switch, sync, and manage checklists', async () => {
    const notes = [
        { id: 'pomodoro-todo', type: 'list', title: 'To-do list', labels: ['pomodoro'], items: [
            { id: 'i1', text: 'Buy milk', done: false },
            { id: 'i2', text: 'Call mom', done: false },
            { id: 'i3', text: 'Walk dog', done: false },
        ], pinned: false, updatedAt: 1 },
        { id: 'pomodoro-diary', type: 'text', title: 'Distraction diary', labels: ['pomodoro'], text: '', pinned: false, updatedAt: 1 },
        { id: 'n1', type: 'markdown', title: 'Doc One', text: '# Heading\nhello', labels: ['work'], pinned: true, updatedAt: 30 },
        { id: 'n2', type: 'plain', title: 'Doc Two', text: 'Second note', labels: ['ideas'], pinned: false, updatedAt: 20 },
    ];
    const env = setupNotebookEnv({ initialNotes: notes, wide: true, vimActive: true });
    await env.notebook.store.doc.load();

    // Opening existing note enters NORMAL mode.
    env.notebook.open('n1');
    assert.strictEqual(env.notebook.vimMode, 'normal');
    assert.strictEqual(env.elements['note-vim-mode'].hidden, false);
    assert.strictEqual(env.elements['note-vim-mode'].textContent, 'NORMAL');

    // "v" toggles preview; "s" cycles split modes (lr -> tb -> off -> lr); "S" swaps panes.
    assert.strictEqual(env.notebook.previewing, true);
    env.fireDialogKey('v');
    assert.strictEqual(env.notebook.previewing, false);
    assert.strictEqual(env.notebook.splitMode, 'lr');
    env.fireDialogKey('s');
    assert.strictEqual(env.notebook.splitMode, 'tb');
    assert.strictEqual(env.elements['note-body'].dataset.split, 'tb');
    env.fireDialogKey('S', { shiftKey: true });
    assert.strictEqual(env.notebook.splitSwap, true);
    assert.strictEqual(env.elements['note-body'].dataset.splitSwap, 'true');
    env.fireDialogKey('s');
    assert.strictEqual(env.notebook.splitMode, 'off');
    assert.strictEqual(env.elements['note-body'].dataset.split, undefined);
    assert.strictEqual(env.elements['note-split-swap'].hidden, true);

    // "i" enters INSERT mode and focuses body; Escape returns to NORMAL without closing dialog!
    env.fireDialogKey('i');
    assert.strictEqual(env.notebook.vimMode, 'insert');
    assert.strictEqual(env.doc.activeElement, env.elements['note-text']);
    env.fireDialogKey('Escape');
    assert.strictEqual(env.notebook.vimMode, 'normal');
    assert.strictEqual(env.elements['note-dialog'].open, true);

    // "t" focuses title in INSERT mode; Escape returns to NORMAL.
    env.fireDialogKey('t');
    assert.strictEqual(env.notebook.vimMode, 'insert');
    assert.strictEqual(env.doc.activeElement, env.elements['note-title']);
    env.fireDialogKey('Escape');
    assert.strictEqual(env.notebook.vimMode, 'normal');

    // "l" opens Labels panel in INSERT mode; Escape closes panel & returns to NORMAL.
    env.fireDialogKey('l');
    assert.strictEqual(env.elements['note-panel-labels'].hidden, false);
    assert.strictEqual(env.notebook.vimMode, 'insert');
    env.fireDialogKey('Escape');
    assert.strictEqual(env.elements['note-panel-labels'].hidden, true);
    assert.strictEqual(env.notebook.vimMode, 'normal');

    // "c" opens Colour panel; "l" moves swatch focus; Enter selects and closes panel back to NORMAL.
    env.fireDialogKey('c');
    assert.strictEqual(env.elements['note-panel-colors'].hidden, false);
    env.fireDialogKey('l');
    env.fireDialogKey('Enter');
    assert.strictEqual(env.elements['note-panel-colors'].hidden, true);
    assert.strictEqual(env.notebook.draft.color, 'red');
    assert.strictEqual(env.notebook.vimMode, 'normal');

    // "p" toggles pin; "j" / "k" / "G" / "gg" scroll form.
    env.fireDialogKey('p');
    assert.strictEqual(env.notebook.draft.pinned, false);
    env.fireDialogKey('p');
    assert.strictEqual(env.notebook.draft.pinned, true);
    env.fireDialogKey('j');
    assert.strictEqual(env.elements['note-form'].scrollTop, 64);
    env.fireDialogKey('g');
    env.fireDialogKey('g');
    assert.strictEqual(env.elements['note-form'].scrollTop, 0);

    // "w" syncs immediately to server.
    env.notebook.draft.title = 'Doc One Vim';
    env.fireDialogKey('w');
    await env.notebook.store.doc.saving;
    assert.strictEqual(env.server.notes.find(n => n.id === 'n1').title, 'Doc One Vim');

    // "]" and "g T" switch between notes in-place in NORMAL mode.
    env.fireDialogKey(']');
    assert.strictEqual(env.notebook.draft.id, 'n2');
    assert.strictEqual(env.notebook.vimMode, 'normal');
    env.fireDialogKey('g');
    env.fireDialogKey('T', { shiftKey: true });
    assert.strictEqual(env.notebook.draft.id, 'n1');

    // "O" opens Quick Note Switcher on top of the editor; switch to checklist note.
    env.fireDialogKey('O', { shiftKey: true });
    assert.strictEqual(env.elements['note-switcher-dialog'].open, true);
    env.elements['note-switcher-input'].value = 'To-do';
    env.elements['note-switcher-input'].dispatch('input');
    env.elements['note-switcher-input'].dispatch('keydown', { key: 'Enter', preventDefault() {} });
    assert.strictEqual(env.notebook.draft.id, 'pomodoro-todo');
    assert.strictEqual(env.notebook.vimMode, 'normal');
    assert.strictEqual(env.notebook._vimItemId, 'i1');

    // Checklist Vim NORMAL controls: j moves selection, x toggles done, K moves item up, dd deletes item.
    env.fireDialogKey('j');
    assert.strictEqual(env.notebook._vimItemId, 'i2');
    env.fireDialogKey('K', { shiftKey: true });
    assert.deepStrictEqual(plain(env.notebook.draft.items.map(i => i.id)), ['i2', 'i1', 'i3']);
    env.fireDialogKey('x');
    assert.strictEqual(env.notebook.draft.items.find(i => i.id === 'i2').done, true);
    env.fireDialogKey('g');
    env.fireDialogKey('g');
    assert.strictEqual(env.notebook._vimItemId, 'i1');
    env.fireDialogKey('d');
    env.fireDialogKey('d');
    assert.deepStrictEqual(plain(env.notebook.draft.items.map(i => i.id)), ['i2', 'i3']);

    // "Z Z" saves & closes the editor.
    env.fireDialogKey('Z', { shiftKey: true });
    env.fireDialogKey('Z', { shiftKey: true });
    assert.strictEqual(env.elements['note-dialog'].open, false);
    assert.strictEqual(env.notebook.draft, null);
});

test('app.js toggles Vim shortcut mode via button/Alt+Shift+V, supports view switching, and stays off on Android', () => {
    const setupApp = ({ userAgent = '', touchOnly = false } = {}) => {
        let hash = '#/pomodoro';
        const docListeners = {};
        const storage = new Map();
        const shortcutsDialog = makeNode('dialog');
        const modeBtn = makeNode('button');
        const modeLabel = makeNode('span');
        const docEl = { dataset: {} };
        const sandbox = {
            console, setTimeout, clearTimeout,
            CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
            navigator: { userAgent },
            matchMedia: q => ({ matches: q.includes('pointer: coarse') ? touchOnly : false }),
            localStorage: {
                getItem: k => storage.has(k) ? storage.get(k) : null,
                setItem: (k, v) => storage.set(k, String(v)),
            },
            location: { get hash() { return hash; }, set hash(v) { hash = v; } },
            document: {
                documentElement: docEl,
                getElementById: id => ({
                    app: makeNode('div'),
                    'main-page-template': { content: { cloneNode: () => makeNode('div') } },
                    'shortcuts-dialog': shortcutsDialog,
                    'shortcut-mode-toggle': modeBtn,
                    'shortcut-mode-label': modeLabel,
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
        return { sandbox, docEl, modeBtn, modeLabel, shortcutsDialog, storage, press, getHash: () => hash };
    };

    // Desktop: defaults OFF; view keys do nothing until activated.
    const desktop = setupApp();
    assert.strictEqual(desktop.docEl.dataset.shortcuts, 'desktop');
    assert.strictEqual(desktop.docEl.dataset.vim, 'off');
    assert.strictEqual(desktop.press('2'), false);
    assert.strictEqual(desktop.getHash(), '#/pomodoro');

    // Activate via Alt+Shift+V -> persists to localStorage and enables Vim view switching & ?.
    assert.strictEqual(desktop.press('V', { altKey: true, shiftKey: true, code: 'KeyV' }), true);
    assert.strictEqual(desktop.docEl.dataset.vim, 'on');
    assert.strictEqual(desktop.storage.get('minuet_shortcut_mode'), 'on');
    assert.strictEqual(desktop.modeBtn.getAttribute('aria-pressed'), 'true');
    assert.strictEqual(desktop.modeLabel.textContent, 'Vim · NORMAL');

    // 1-5 and g+view chords work.
    assert.strictEqual(desktop.press('2'), true);
    assert.strictEqual(desktop.getHash(), '#/notes');
    desktop.press('g');
    assert.strictEqual(desktop.press('c'), true);
    assert.strictEqual(desktop.getHash(), '#/calendar');

    // "?" toggles reference dialog.
    assert.strictEqual(desktop.press('?'), true);
    assert.strictEqual(desktop.shortcutsDialog.open, true);
    assert.strictEqual(desktop.press('?'), true);
    assert.strictEqual(desktop.shortcutsDialog.open, false);

    // Click toggle turns Vim mode back off.
    desktop.modeBtn.click();
    assert.strictEqual(desktop.docEl.dataset.vim, 'off');
    assert.strictEqual(desktop.press('1'), false);

    // Android: shortcuts stay off even if Alt+Shift+V is sent or button clicked.
    const android = setupApp({ userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8)' });
    assert.strictEqual(android.docEl.dataset.shortcuts, 'off');
    assert.strictEqual(android.press('V', { altKey: true, shiftKey: true, code: 'KeyV' }), false);
    android.modeBtn.click();
    assert.strictEqual(android.docEl.dataset.vim, 'off');
    assert.strictEqual(android.press('2'), false);
    assert.strictEqual(android.getHash(), '#/pomodoro');
});

test('Markdown editor supports Left/Right, Top/Bottom, and Swap split layouts across wide and narrow screens', async () => {
    const notes = [
        { id: 'md1', type: 'markdown', title: 'Spec', text: '# Title\n- item', labels: [], updatedAt: 10 },
    ];
    // Wide screen: Left/Right active by default when editing; can switch to Top/Bottom, Swap, or Off.
    const wideEnv = setupNotebookEnv({ initialNotes: notes, wide: true });
    await wideEnv.notebook.store.doc.load();
    wideEnv.notebook.open('md1');
    wideEnv.elements['note-preview-toggle'].click(); // exit preview -> editing
    assert.strictEqual(wideEnv.notebook.previewing, false);
    assert.strictEqual(wideEnv.elements['note-body'].dataset.split, 'lr');
    assert.strictEqual(wideEnv.elements['note-split-toggle'].getAttribute('aria-pressed'), 'true');
    assert.strictEqual(wideEnv.elements['note-split-stack-toggle'].getAttribute('aria-pressed'), 'false');
    assert.strictEqual(wideEnv.elements['note-split-swap'].hidden, false);
    assert.strictEqual(wideEnv.elements['note-preview'].hidden, false);

    // Switch to Top / Bottom split.
    wideEnv.elements['note-split-stack-toggle'].click();
    assert.strictEqual(wideEnv.notebook.splitMode, 'tb');
    assert.strictEqual(wideEnv.elements['note-body'].dataset.split, 'tb');
    assert.strictEqual(wideEnv.elements['note-split-toggle'].getAttribute('aria-pressed'), 'false');
    assert.strictEqual(wideEnv.elements['note-split-stack-toggle'].getAttribute('aria-pressed'), 'true');
    assert.strictEqual(wideEnv.storage.get('note_split'), 'tb');

    // Swap panes (Preview on top, Editor on bottom).
    wideEnv.elements['note-split-swap'].click();
    assert.strictEqual(wideEnv.notebook.splitSwap, true);
    assert.strictEqual(wideEnv.elements['note-body'].dataset.splitSwap, 'true');
    assert.strictEqual(wideEnv.storage.get('note_split_swap'), 'on');

    // Clicking Top / Bottom again turns split OFF (editor only).
    wideEnv.elements['note-split-stack-toggle'].click();
    assert.strictEqual(wideEnv.notebook.splitMode, 'off');
    assert.strictEqual(wideEnv.elements['note-body'].dataset.split, undefined);
    assert.strictEqual(wideEnv.elements['note-preview'].hidden, true);
    assert.strictEqual(wideEnv.elements['note-split-swap'].hidden, true);
    assert.strictEqual(wideEnv.storage.get('note_split'), 'off');

    // Narrow screen: Left/Right hides, while Top/Bottom remains available and works!
    const narrowEnv = setupNotebookEnv({ initialNotes: notes, wide: false });
    await narrowEnv.notebook.store.doc.load();
    narrowEnv.notebook.open('md1');
    narrowEnv.elements['note-preview-toggle'].click();
    assert.strictEqual(narrowEnv.elements['note-split-toggle'].hidden, true);
    assert.strictEqual(narrowEnv.elements['note-split-stack-toggle'].hidden, false);
    assert.strictEqual(narrowEnv.elements['note-body'].dataset.split, undefined);

    narrowEnv.elements['note-split-stack-toggle'].click();
    assert.strictEqual(narrowEnv.elements['note-body'].dataset.split, 'tb');
    assert.strictEqual(narrowEnv.elements['note-preview'].hidden, false);
    assert.strictEqual(narrowEnv.elements['note-split-swap'].hidden, false);
});

test('Vim mode switches labels via fuzzy Label Picker (f / g l), gt / gT, [ / ], and chip h/l navigation', async () => {
    const notes = [
        { id: 'pomodoro-todo', type: 'list', title: 'To-do list', labels: ['pomodoro'], items: [], pinned: false, updatedAt: 1 },
        { id: 'pomodoro-diary', type: 'text', title: 'Distraction diary', labels: ['pomodoro'], text: '', pinned: false, updatedAt: 1 },
        { id: 'n1', type: 'plain', title: 'Work Plan', text: 'Q1', labels: ['work'], pinned: false, updatedAt: 30 },
        { id: 'n2', type: 'plain', title: 'Idea One', text: 'App', labels: ['ideas'], pinned: false, updatedAt: 20 },
    ];
    const env = setupNotebookEnv({ initialNotes: notes, vimActive: true });
    await env.notebook.store.doc.load();

    // Pressing "f" from Pomodoro view opens the Label Picker; choosing "work" jumps to Notes filtered to "work" and focuses first card.
    env.setHash('#/pomodoro');
    env.fireDocKey('f');
    assert.strictEqual(env.elements['label-picker-dialog'].open, true);
    assert.strictEqual(env.doc.activeElement, env.elements['label-picker-input']);
    assert.deepStrictEqual(plain(env.notebook._labelPickerItems.map(i => i.name)), ['All labels', 'ideas', 'pomodoro', 'work']);

    env.elements['label-picker-input'].value = 'wo';
    env.elements['label-picker-input'].dispatch('input');
    assert.deepStrictEqual(plain(env.notebook._labelPickerItems.map(i => i.name)), ['work']);
    env.elements['label-picker-input'].dispatch('keydown', { key: 'Enter', preventDefault() {} });

    assert.strictEqual(env.elements['label-picker-dialog'].open, false);
    assert.strictEqual(env.getHash(), '#/notes');
    assert.strictEqual(env.notebook.label, 'work');
    assert.deepStrictEqual(plain(env.notebook.visibleNotes().map(n => n.id)), ['n1']);
    assert.strictEqual(env.doc.activeElement.dataset.noteId, 'n1');

    // "g t" / "g T" cycle labels while keeping card focus.
    env.fireDocKey('g');
    env.fireDocKey('T', { shiftKey: true });
    assert.strictEqual(env.notebook.label, 'pomodoro');
    assert.strictEqual(env.doc.activeElement.dataset.noteId, 'pomodoro-todo');

    env.fireDocKey('g');
    env.fireDocKey('t');
    assert.strictEqual(env.notebook.label, 'work');
    assert.strictEqual(env.doc.activeElement.dataset.noteId, 'n1');

    // "g l" opens Label Picker and picking "All labels" clears the filter.
    env.fireDocKey('g');
    env.fireDocKey('l');
    assert.strictEqual(env.elements['label-picker-dialog'].open, true);
    env.elements['label-picker-input'].dispatch('keydown', { key: 'Enter', preventDefault() {} });
    assert.strictEqual(env.notebook.label, null);

    // Focusing a label chip lets h/l move between label chips and j drop down to the first note card.
    const chips = env.elements['notes-labels'].children;
    chips[0].focus();
    env.fireDocKey('l');
    assert.strictEqual(env.doc.activeElement, chips[1]);
    env.fireDocKey('h');
    assert.strictEqual(env.doc.activeElement, chips[0]);
    env.fireDocKey('j');
    assert.strictEqual(env.doc.activeElement.dataset.noteId, 'n1');
});
