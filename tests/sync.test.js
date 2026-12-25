import test from 'node:test';
import assert from 'node:assert';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

// notes.js is a fixture: a textarea bound to a SyncedDoc, the way the distraction diary used to be stored.
const source = file => readFileSync(new URL(file === 'notes.js' ? './fixtures/synced-textarea.js' : `../js/${file}`, import.meta.url), 'utf8');
const MARKER = '--- From another device ---';

// Runs the real browser scripts (sync.js + notes.js) in a sandbox with a fake DOM,
// localStorage and a scripted backend that follows the /api/storage/notes contract.
function loadNotes({ local, server, onPost, storage = new Map(), postStatus, getStatus }) {
    const listeners = {};
    const windowListeners = {};
    const textarea = {
        value: '',
        selectionStart: 0,
        selectionEnd: 0,
        addEventListener: (type, fn) => { listeners[type] = fn; },
        setSelectionRange() {},
    };
    if (local !== undefined) storage.set('notes', JSON.stringify(local));
    const auth = { user: { userId: 'user-1', email: 'me@example.com' }, ready: new Promise(() => {}), expired: 0, docs: [] };
    auth.sessionExpired = () => { auth.expired++; auth.user = null; };
    const posts = [];
    let gets = 0;
    const sandbox = {
        console, setTimeout, clearTimeout, setInterval: () => 0, structuredClone, Response, JSON, CustomEvent,
        window: {
            APP_CONFIG: { BACKEND_API_URL: '' },
            minuetAuth: auth,
            addEventListener: (type, fn) => { (windowListeners[type] ||= []).push(fn); },
        },
        document: {
            getElementById: () => textarea,
            addEventListener() {},
            dispatchEvent() {},
            activeElement: null,
            visibilityState: 'visible',
        },
        localStorage: {
            getItem: key => storage.has(key) ? storage.get(key) : null,
            setItem: (key, value) => storage.set(key, String(value)),
            removeItem: key => storage.delete(key),
        },
        fetch: async (url, options = {}) => {
            if (options.method !== 'POST') {
                gets++;
                const status = typeof getStatus === 'function' ? getStatus(gets) : getStatus;
                if (status === 'network') throw new TypeError('Failed to fetch');
                if (status) return new Response('{}', { status });
                return new Response(JSON.stringify(server));
            }
            const body = JSON.parse(options.body);
            posts.push(body);
            onPost?.(body, posts.length);
            const status = typeof postStatus === 'function' ? postStatus(posts.length) : postStatus;
            if (status === 'network') throw new TypeError('Failed to fetch');
            if (status) return new Response('{}', { status });
            if (body.version !== server.version) return new Response(JSON.stringify(server), { status: 409 });
            server.content = body.content;
            server.version++;
            return new Response(JSON.stringify({ version: server.version }));
        },
    };
    vm.createContext(sandbox);
    vm.runInContext(source('sync.js') + source('notes.js'), sandbox);
    const notes = vm.runInContext('notes', sandbox);
    const fireWindow = type => Promise.all((windowListeners[type] || []).map(fn => fn()));
    return { notes, textarea, storage, posts, server, auth, fireWindow, type: text => { textarea.value = text; listeners.input(); } };
}

test('First sign-in upload that hits a conflict keeps the anonymous notes', async () => {
    const env = loadNotes({
        local: 'written while signed out',
        server: { content: '', version: 0 },
        // Another device saves between this device's GET and its upload.
        onPost: (_, n) => { if (n === 1) Object.assign(env.server, { content: 'other device', version: 1 }); },
    });
    await env.notes.doc.load();
    await env.notes.doc.saving;
    assert.ok(env.server.content.includes('written while signed out'), env.server.content);
    assert.ok(env.server.content.includes('other device'), env.server.content);
    assert.ok(env.server.content.includes(MARKER));
    assert.strictEqual(env.storage.has('notes'), false);
});

test('Anonymous notes stay in localStorage when the upload fails', async () => {
    const env = loadNotes({ local: 'keep me', server: { content: '', version: 0 } });
    env.server.version = Number.NaN; // every save is rejected as stale
    await env.notes.doc.load();
    await env.notes.doc.saving;
    assert.strictEqual(env.storage.get('notes'), JSON.stringify('keep me'));
});

test('Typing while a conflicting save is in flight is not lost', async () => {
    const env = loadNotes({
        server: { content: 'start', version: 1 },
        onPost: (_, n) => {
            if (n !== 1) return;
            env.type('A plus more typing');
            Object.assign(env.server, { content: 'other device', version: 2 });
        },
    });
    env.textarea.value = await env.notes.doc.load();
    env.type('A');
    await env.notes.flush();
    assert.ok(env.textarea.value.includes('A plus more typing'), env.textarea.value);
    assert.ok(env.textarea.value.includes('other device'), env.textarea.value);
    await env.notes.flush();
    assert.ok(env.server.content.includes('A plus more typing'), env.server.content);
    assert.ok(env.server.content.includes('other device'), env.server.content);
});

test('A signed-in edit that fails to reach the server is uploaded after a reload', async () => {
    const storage = new Map();
    const server = { content: 'start', version: 1 };
    const offline = loadNotes({ storage, server, postStatus: 'network' });
    offline.textarea.value = await offline.notes.doc.load();
    offline.type('edited offline');
    assert.strictEqual(await offline.notes.flush(), false);

    // Meanwhile another device saved, then this page is reloaded with the network back.
    Object.assign(server, { content: 'other device', version: 2 });
    const online = loadNotes({ storage, server });
    const loaded = await online.notes.doc.load();
    await online.notes.doc.saving;
    assert.ok(server.content.includes('edited offline'), server.content);
    assert.ok(server.content.includes('other device'), server.content);
    assert.strictEqual(loaded, server.content);
    assert.strictEqual(storage.has('notes:unsynced:user-1'), false);
    assert.deepStrictEqual(JSON.parse(storage.get('notes:cache:user-1')), { value: server.content, version: server.version });
});

test('An expired session signs the user out and keeps the edit for the next sign-in', async () => {
    const storage = new Map();
    const server = { content: 'start', version: 1 };
    const expired = loadNotes({ storage, server, postStatus: 401 });
    expired.textarea.value = await expired.notes.doc.load();
    expired.type('typed after expiry');
    assert.strictEqual(await expired.notes.flush(), false);
    assert.strictEqual(expired.auth.expired, 1);
    assert.strictEqual(expired.auth.user, null);

    // Signing in as someone else on this device must not pick up the edit.
    const otherUser = loadNotes({ storage, server: { content: '', version: 0 } });
    otherUser.auth.user = { userId: 'user-2' };
    assert.strictEqual(await otherUser.notes.doc.load(), '');

    const again = loadNotes({ storage, server });
    assert.strictEqual(await again.notes.doc.load(), 'typed after expiry');
    await again.notes.doc.saving;
    assert.deepStrictEqual(server, { content: 'typed after expiry', version: 2 });
});

test('A save that fails after an earlier one succeeded does not invent a conflict', async () => {
    const storage = new Map();
    const server = { content: 'start', version: 1 };
    const env = loadNotes({
        storage, server,
        // The first save goes through; the network drops before the second.
        postStatus: n => n === 1 ? null : 'network',
        onPost: (_, n) => { if (n === 1) { env.type('AB'); env.notes.flush(); } },
    });
    env.textarea.value = await env.notes.doc.load();
    env.type('A');
    assert.strictEqual(await env.notes.flush(), true);
    assert.strictEqual(await env.notes.doc.saving, false);

    // Only this device ever edited, so the reload must upload exactly 'AB'.
    const online = loadNotes({ storage, server });
    await online.notes.doc.load();
    await online.notes.doc.saving;
    assert.deepStrictEqual(server, { content: 'AB', version: 3 });
});

test('A failed save after a conflict merge keeps the other device\'s edit on reload', async () => {
    const storage = new Map();
    const server = { content: 'start', version: 1 };
    const env = loadNotes({
        storage, server,
        // Post 1 conflicts, post 2 (the merged retry) succeeds, post 3 (the queued save) is lost.
        postStatus: n => n === 3 ? 'network' : null,
        onPost: (_, n) => {
            if (n !== 1) return;
            Object.assign(server, { content: 'X from other device', version: 2 });
            env.type('AB');
            env.notes.flush();
        },
    });
    env.textarea.value = await env.notes.doc.load();
    env.type('A');
    await env.notes.flush();
    assert.strictEqual(await env.notes.doc.saving, false);

    const online = loadNotes({ storage, server });
    await online.notes.doc.load();
    await online.notes.doc.saving;
    assert.ok(server.content.includes('X from other device'), server.content);
    assert.ok(server.content.includes('AB'), server.content);
});

test('Typing while a refresh uploads an unsynced edit is kept', async () => {
    const server = { content: 'start', version: 1 };
    let offline = true;
    let typed = false;
    const env = loadNotes({
        server,
        postStatus: () => offline ? 'network' : null,
        onPost: () => {
            if (offline || typed) return;
            typed = true;
            env.type(env.textarea.value + ' and more');
        },
    });
    env.textarea.value = await env.notes.doc.load();
    env.type('edited offline');
    assert.strictEqual(await env.notes.flush(), false);

    offline = false;
    await env.notes.doc.refresh();
    await env.notes.doc.saving;
    assert.strictEqual(env.textarea.value, 'edited offline and more');
    await env.notes.flush();
    assert.strictEqual(server.content, 'edited offline and more');
});

// Runs the real signin.js with a fake DOM; confirm() answers with `answer`.
// `session` is what GET /api/auth/session does: a user (or { userId: null }), 'offline' or a status number.
function loadSignin({ storage, user, answer, session = user }) {
    const requests = [];
    const sandbox = {
        console, CustomEvent,
        window: { APP_CONFIG: { BACKEND_API_URL: '' }, addEventListener() {} },
        document: { getElementById: () => null, addEventListener() {}, dispatchEvent() {} },
        localStorage: {
            get length() { return storage.size; },
            key: i => [...storage.keys()][i] ?? null,
            getItem: key => storage.has(key) ? storage.get(key) : null,
            setItem: (key, value) => storage.set(key, String(value)),
            removeItem: key => storage.delete(key),
        },
        confirm: () => answer,
        fetch: async (url, options = {}) => {
            requests.push(options.method || 'GET');
            if (session === 'offline') throw new TypeError('Failed to fetch');
            if (typeof session === 'number') return new Response('', { status: session });
            return new Response(JSON.stringify(session));
        },
    };
    vm.createContext(sandbox);
    vm.runInContext(readFileSync(new URL('../js/signin.js', import.meta.url), 'utf8'), sandbox);
    return { auth: sandbox.window.minuetAuth, requests, signOut: () => vm.runInContext('signOut()', sandbox) };
}

// Storage keys other than the remembered account.
const dataKeys = storage => [...storage.keys()].filter(key => key !== 'auth_user').sort();

test('signin.js renders auth UI and sync status on initial load without TDZ errors', async () => {
    const makeEl = () => ({
        hidden: false, textContent: '', innerHTML: '', title: '', dataset: {}, children: [],
        attrs: {},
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
    const storage = new Map([['auth_user', JSON.stringify(user)]]);
    const sandbox = {
        console, CustomEvent,
        window: { APP_CONFIG: { BACKEND_API_URL: '' }, addEventListener() {} },
        document: {
            getElementById: id => els[id] || null,
            createElement: () => makeEl(),
            createTextNode: text => text,
            addEventListener() {},
            dispatchEvent() {},
        },
        localStorage: {
            get length() { return storage.size; },
            key: i => [...storage.keys()][i] ?? null,
            getItem: key => storage.has(key) ? storage.get(key) : null,
            setItem: (key, value) => storage.set(key, String(value)),
            removeItem: key => storage.delete(key),
        },
        fetch: async () => new Response(JSON.stringify(user)),
    };
    vm.createContext(sandbox);
    vm.runInContext(readFileSync(new URL('../js/signin.js', import.meta.url), 'utf8'), sandbox);
    assert.strictEqual(sandbox.window.minuetAuth.user.userId, 'user-1');
    assert.ok(sandbox.window.minuetAuth.ready);
    assert.match(els['account-sync-status'].textContent, /synced/i);
    await sandbox.window.minuetAuth.ready;
});

test('Sign out with unsynced edits asks first, then deletes only that user\'s copies', async () => {
    const unsynced = () => new Map([
        ['notes:unsynced:user-1', '{}'],
        ['notes:cache:user-1', '{"value":"cached","version":1}'],
        ['todolist:unsynced:user-1', '{}'],
        ['notes:unsynced:user-2', '{}'],
        ['notes:cache:user-2', '{"value":"other","version":1}'],
        ['notes', '"anonymous"'],
    ]);
    const user = { userId: 'user-1', email: 'me@example.com' };

    const storage = unsynced();
    const cancelled = loadSignin({ storage, user, answer: false });
    await cancelled.auth.ready;
    await cancelled.signOut();
    assert.strictEqual(cancelled.auth.user.userId, 'user-1');
    assert.deepStrictEqual(cancelled.requests, ['GET']);
    assert.strictEqual(dataKeys(storage).length, 6);

    const confirmed = loadSignin({ storage, user, answer: true });
    await confirmed.auth.ready;
    await confirmed.signOut();
    assert.strictEqual(confirmed.auth.user, null);
    assert.deepStrictEqual(confirmed.requests, ['GET', 'DELETE']);
    assert.deepStrictEqual(dataKeys(storage), ['notes', 'notes:cache:user-2', 'notes:unsynced:user-2']);
    assert.strictEqual(storage.has('auth_user'), false);
});

test('Offline sign-out persists pending revocation so reload does not silently sign back in', async () => {
    const user = { userId: 'user-1', email: 'me@example.com' };
    const storage = new Map([['auth_user', JSON.stringify(user)]]);
    // Sign out while offline: DELETE fails, so auth_pending_signout is recorded.
    const offline = loadSignin({ storage, user, session: 'offline', answer: true });
    await offline.auth.ready;
    await offline.signOut();
    assert.strictEqual(offline.auth.user, null);
    assert.strictEqual(storage.get('auth_pending_signout'), '1');

    // Reload when back online: checkSession() issues DELETE first and stays signed out.
    const online = loadSignin({ storage, user, session: user });
    await online.auth.ready;
    assert.strictEqual(online.auth.user, null);
    assert.deepStrictEqual(online.requests, ['DELETE']);
    assert.strictEqual(storage.has('auth_pending_signout'), false);
});

test('A session check that fails (offline or a server error) keeps the last known account signed in', async () => {
    const user = { userId: 'user-1', email: 'me@example.com', name: 'Me' };
    const storage = new Map();
    await loadSignin({ storage, user }).auth.ready;   // signed in online: remembered
    for (const session of ['offline', 500, 503]) {
        const { auth } = loadSignin({ storage, session });
        await auth.ready;
        assert.strictEqual(auth.user?.userId, 'user-1', `after ${session}`);
    }
});

test('The server saying "not signed in" does sign out, and forgets the account', async () => {
    const storage = new Map();
    await loadSignin({ storage, user: { userId: 'user-1' } }).auth.ready;
    const { auth } = loadSignin({ storage, session: { userId: null } });
    await auth.ready;
    assert.strictEqual(auth.user, null);
    assert.strictEqual(storage.has('auth_user'), false);
    const offline = loadSignin({ storage, session: 'offline' });
    await offline.auth.ready;
    assert.strictEqual(offline.auth.user, null);
});

test('A session that expires while offline signs out at the first 401', async () => {
    const storage = new Map();
    await loadSignin({ storage, user: { userId: 'user-1' } }).auth.ready;
    const { auth } = loadSignin({ storage, session: 'offline' });
    await auth.ready;
    auth.sessionExpired();
    assert.strictEqual(auth.user, null);
    assert.strictEqual(storage.has('auth_user'), false);
});

test('Sign out waits for unsaved notes to reach the server before ending the session', async () => {
    const storage = new Map();
    const server = { content: 'start', version: 1 };
    const requests = [];
    const listeners = {};
    const textarea = { value: '', addEventListener: (type, fn) => { listeners[type] = fn; }, setSelectionRange() {} };
    let confirmed = 0;
    const sandbox = {
        console, CustomEvent, setTimeout, clearTimeout, setInterval: () => 0, structuredClone,
        window: { APP_CONFIG: { BACKEND_API_URL: '' }, addEventListener() {} },
        document: {
            getElementById: id => id === 'notes-area' ? textarea : null,
            addEventListener() {}, dispatchEvent() {}, activeElement: null, visibilityState: 'visible',
        },
        localStorage: {
            get length() { return storage.size; },
            key: i => [...storage.keys()][i] ?? null,
            getItem: key => storage.has(key) ? storage.get(key) : null,
            setItem: (key, value) => storage.set(key, String(value)),
            removeItem: key => storage.delete(key),
        },
        confirm: () => { confirmed++; return true; },
        fetch: async (url, options = {}) => {
            const method = options.method || 'GET';
            requests.push(`${method} ${url}`);
            if (url === '/api/auth/session') return new Response(JSON.stringify({ userId: 'user-1' }));
            if (method === 'GET') return new Response(JSON.stringify(server));
            await new Promise(resolve => setTimeout(resolve, 5)); // the save is still in flight
            const body = JSON.parse(options.body);
            Object.assign(server, { content: body.content, version: server.version + 1 });
            return new Response(JSON.stringify({ version: server.version }));
        },
    };
    vm.createContext(sandbox);
    vm.runInContext(['signin.js', 'sync.js', 'notes.js'].map(source).join('\n'), sandbox);
    const notes = vm.runInContext('notes', sandbox);
    await sandbox.window.minuetAuth.ready;
    textarea.value = await notes.doc.load();

    textarea.value = 'typed just before signing out';
    listeners.input();
    await vm.runInContext('signOut()', sandbox);

    assert.strictEqual(server.content, 'typed just before signing out');
    assert.strictEqual(confirmed, 0);
    assert.deepStrictEqual(requests.slice(-2), ['POST /api/storage/notes', 'DELETE /api/auth/session']);
    assert.deepStrictEqual([...storage.keys()], []);
});

// Runs the real sync.js with a SyncedList (as notebook.js uses) against a scripted backend.
function loadNotebookList({ server, storage = new Map(), online = true, user = { userId: 'user-1', email: 'me@example.com' } }) {
    const windowListeners = {};
    const auth = { user, ready: new Promise(() => {}), docs: [] };
    auth.sessionExpired = () => { auth.user = null; };
    let isOnline = online;
    let onLoads = 0;
    const sandbox = {
        console, setTimeout, clearTimeout, setInterval: () => 0, structuredClone, Response, JSON, CustomEvent, Date,
        window: {
            APP_CONFIG: { BACKEND_API_URL: '' },
            minuetAuth: auth,
            addEventListener: (type, fn) => { (windowListeners[type] ||= []).push(fn); },
        },
        document: {
            addEventListener() {},
            dispatchEvent() {},
            visibilityState: 'visible',
        },
        localStorage: {
            getItem: key => storage.has(key) ? storage.get(key) : null,
            setItem: (key, value) => storage.set(key, String(value)),
            removeItem: key => storage.delete(key),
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
    vm.runInContext(source('sync.js') + `
        let __changes = 0;
        const list = new SyncedList({
            endpoint: '/api/storage/notebook',
            field: 'notes',
            localKey: 'notebook',
            onChange: () => { __changes++; },
            onLoad: () => { __onLoad(); },
        }).init();
    `, Object.assign(sandbox, { __onLoad: () => { onLoads++; } }));
    const list = vm.runInContext('list', sandbox);
    const fireWindow = type => Promise.all((windowListeners[type] || []).map(fn => fn()));
    const load = async () => { list._set(await list.doc.load()); if (list.onLoad) list.onLoad(); };
    return {
        list, storage, server, auth, load,
        get onLoads() { return onLoads; },
        setOnline(value) { isOnline = value; },
        fireWindow,
    };
}

test('Opening offline shows cached notes, keeps offline edits across reloads, and syncs on online event', async () => {
    const storage = new Map([['notes', '"anonymous note"']]);
    const server = { content: 'synced text', version: 2 };

    // Visit once online so the cache is populated.
    const first = loadNotes({ storage, server });
    assert.strictEqual(await first.notes.doc.load(), 'synced text');
    assert.strictEqual(first.notes.doc.status, 'synced');

    // Cold-start offline: cached signed-in notes appear immediately (not the anonymous note).
    let offline = true;
    const second = loadNotes({
        storage, server,
        getStatus: () => offline ? 'network' : null,
        postStatus: () => offline ? 'network' : null,
    });
    assert.strictEqual(second.textarea.value, 'synced text');
    assert.strictEqual(await second.notes.doc.load(), 'synced text');
    assert.strictEqual(second.notes.doc.status, 'offline');
    assert.strictEqual(second.notes.doc.remote, true);

    // Edit while offline: saved under this user's unsynced key, leaving anonymous localStorage untouched.
    second.type('edited while offline');
    assert.strictEqual(await second.notes.flush(), false);
    assert.strictEqual(second.notes.doc.status, 'pending');
    assert.strictEqual(storage.get('notes'), '"anonymous note"');

    // Reload while STILL offline: the offline edit is still shown and can be edited further.
    const third = loadNotes({
        storage, server,
        getStatus: () => offline ? 'network' : null,
        postStatus: () => offline ? 'network' : null,
    });
    assert.strictEqual(third.textarea.value, 'edited while offline');
    assert.strictEqual(await third.notes.doc.load(), 'edited while offline');
    assert.strictEqual(third.notes.doc.status, 'pending');
    third.type('edited twice offline');
    assert.strictEqual(await third.notes.flush(), false);

    // Another device edits while we are offline, then this device regains connectivity.
    Object.assign(server, { content: 'from phone', version: 3 });
    offline = false;
    await third.fireWindow('online');
    await third.notes.doc.saving;

    assert.strictEqual(third.notes.doc.status, 'synced');
    assert.ok(server.content.includes('edited twice offline'), server.content);
    assert.ok(server.content.includes('from phone'), server.content);
    assert.strictEqual(third.textarea.value, server.content);
    assert.strictEqual(storage.has('notes:unsynced:user-1'), false);
});

test('Notebook list opened offline merges edits and new notes when back online', async () => {
    const storage = new Map();
    const server = {
        notes: [
            { id: 'n1', title: 'Groceries', text: 'milk', updatedAt: 100 },
            { id: 'n2', title: 'Ideas', text: 'old idea', updatedAt: 100 },
        ],
        version: 4,
    };

    // Prime the offline cache while online.
    const online = loadNotebookList({ storage, server, online: true });
    await online.load();
    assert.strictEqual(online.list.items.length, 2);

    // Reopen offline: cached notes are hydrated immediately at 0ms.
    const offline = loadNotebookList({ storage, server, online: false });
    assert.deepStrictEqual(offline.list.items.map(n => n.id), ['n1', 'n2']);
    await offline.load();
    assert.strictEqual(offline.list.doc.status, 'offline');

    // Edit n1 and add n3 while offline.
    await offline.list.upsert({ id: 'n1', title: 'Groceries', text: 'milk, eggs' });
    await offline.list.upsert({ id: 'n3', title: 'Offline note', text: 'written on plane' });
    assert.strictEqual(offline.list.doc.status, 'pending');

    // Meanwhile another device edited n2 and added n4.
    server.notes = [
        { id: 'n1', title: 'Groceries', text: 'milk', updatedAt: 100 },
        { id: 'n2', title: 'Ideas', text: 'new idea from laptop', updatedAt: 200 },
        { id: 'n4', title: 'From laptop', text: 'synced', updatedAt: 200 },
    ];
    server.version = 5;

    // Connectivity returns -> automatic sync via online event.
    offline.setOnline(true);
    await offline.fireWindow('online');
    await offline.list.doc.saving;

    assert.strictEqual(offline.list.doc.status, 'synced');
    const byId = new Map(server.notes.map(n => [n.id, n]));
    assert.deepStrictEqual([...byId.keys()].sort(), ['n1', 'n2', 'n3', 'n4']);
    assert.strictEqual(byId.get('n1').text, 'milk, eggs');
    assert.strictEqual(byId.get('n2').text, 'new idea from laptop');
    assert.strictEqual(byId.get('n3').text, 'written on plane');
    assert.strictEqual(byId.get('n4').text, 'synced');
});

test('Notebook list opened offline with no prior cache still preserves server notes on reconnect', async () => {
    const storage = new Map();
    const server = {
        notes: [{ id: 'existing', title: 'On server', text: 'keep me', updatedAt: 100 }],
        version: 3,
    };

    const offline = loadNotebookList({ storage, server, online: false });
    await offline.load();
    assert.strictEqual(offline.list.items.length, 0);
    assert.strictEqual(offline.list.doc.status, 'offline');

    await offline.list.upsert({ id: 'new-offline', title: 'New', text: 'created offline' });
    assert.strictEqual(offline.list.doc.status, 'pending');

    offline.setOnline(true);
    await offline.fireWindow('online');
    await offline.list.doc.saving;

    assert.strictEqual(offline.list.doc.status, 'synced');
    assert.deepStrictEqual(server.notes.map(n => n.id).sort(), ['existing', 'new-offline']);
});

test('Reconnecting when server version is unchanged still marks the doc online and synced', async () => {
    const storage = new Map();
    const server = { notes: [{ id: 'n1', title: 'Hi', text: 'there', updatedAt: 100 }], version: 2 };

    const first = loadNotebookList({ storage, server, online: true });
    await first.load();

    const offline = loadNotebookList({ storage, server, online: false });
    await offline.load();
    assert.strictEqual(offline.list.doc.status, 'offline');
    const loadsBefore = offline.onLoads;

    offline.setOnline(true);
    await offline.fireWindow('online');
    assert.strictEqual(offline.list.doc.status, 'synced');
    assert.strictEqual(offline.list.doc.online, true);
    assert.strictEqual(offline.onLoads, loadsBefore + 1);
});

test('Edits made from hydrated cache before initial GET completes are not overwritten', async () => {
    const storage = new Map();
    const server = { content: 'cached start', version: 2 };

    const first = loadNotes({ storage, server });
    await first.notes.doc.load();

    // Second load: hydrate shows 'cached start'; user edits while GET is still pending.
    let releaseGet;
    const second = loadNotes({
        storage,
        server,
        getStatus: () => null,
    });
    assert.strictEqual(second.textarea.value, 'cached start');

    // Intercept _fetchRemote so GET waits while user saves an edit.
    const origFetch = second.notes.doc._fetchRemote.bind(second.notes.doc);
    second.notes.doc._fetchRemote = () => new Promise(resolve => { releaseGet = () => resolve(origFetch()); });

    const loadPromise = second.notes.doc.load();
    second.type('typed immediately');
    const savePromise = second.notes.flush();
    // Release the slow GET while save is still pending or right as it runs.
    releaseGet();
    await Promise.all([loadPromise, savePromise]);

    assert.strictEqual(second.textarea.value, 'typed immediately');
    assert.strictEqual(server.content, 'typed immediately');
    assert.strictEqual(second.notes.doc.status, 'synced');
});
