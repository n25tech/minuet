/*
 * SyncedDoc keeps one per-user value in sync with the backend when signed in,
 * and in localStorage when signed out.
 *
 * The server stores a version number per document. Every save sends the version
 * it was based on; if another device saved first the server answers 409 with its
 * current value, which is merged with the local edits (3-way, using the last value
 * both sides agreed on) and saved again.
 *
 * Offline-first (like Google Keep):
 * - Every confirmed server state is mirrored in localStorage ("<localKey>:cache:<userId>")
 *   so the app opens immediately with your notes even offline or on a slow connection.
 * - Every signed-in edit is written to localStorage ("<localKey>:unsynced:<userId>") before
 *   uploading, and stays there until the server confirms it.
 * - While offline (whether the network dropped mid-session or the app opened offline),
 *   edits stay queued for that account and are 3-way merged and uploaded automatically as
 *   soon as the server can be reached again.
 */
class SyncedDoc {
	constructor({ endpoint, field, localKey, empty, merge, isEmpty, onRemoteChange, onOnline, isBusy, normalize, current, flushPending }) {
		this.endpointUrl = `${window.APP_CONFIG.BACKEND_API_URL}${endpoint}`;
		this.field = field;
		this.localKey = localKey;
		this.empty = empty;
		this.merge = merge;
		this.isEmpty = isEmpty;
		this.onRemoteChange = onRemoteChange;
		this.onOnline = onOnline;
		this.normalize = normalize || (value => value);
		this.isBusy = isBusy || (() => false);   // e.g. unsaved typing
		this.current = current || (() => this.value);   // newest local value, including unsaved edits
		this.flushPending = flushPending || (() => {});   // start saving any unsaved edits now
		this.value = empty();
		this.base = empty();   // last value known to match the server
		this.version = 0;
		this.remote = false;   // true while signed in (even offline, using this account's cache/unsynced)
		this.online = null;    // null until first server response, true when reachable, false when offline/failed
		this.userId = null;   // account the remote value belongs to
		this.lastSyncedAt = null;   // ms timestamp when the server last confirmed this document
		this.saving = Promise.resolve();
		this.pending = 0;
	}

	get signedIn() {
		return !!(window.minuetAuth && window.minuetAuth.user);
	}

	/*
	 * Current sync state for UI indicators:
	 *   "local"   - signed out (stored only on this device)
	 *   "syncing" - an upload is currently in flight
	 *   "pending" - signed in with local edits waiting to sync
	 *   "offline" - signed in, showing cached data, no unsynced edits
	 *   "synced"  - signed in and up to date with the server
	 */
	get status() {
		if (!this.signedIn) return "local";
		if (this.pending > 0) return "syncing";
		if (this.userId && this._hasUnsynced()) return "pending";
		if (this.online === false) return "offline";
		if (this.online === null) return "syncing";
		return "synced";
	}

	_notifyStatus() {
		if (typeof CustomEvent === "function" && typeof document !== "undefined" && typeof document.dispatchEvent === "function") {
			document.dispatchEvent(new CustomEvent("minuet:sync", {
				detail: { localKey: this.localKey, status: this.status, lastSyncedAt: this.lastSyncedAt },
			}));
		}
	}

	get syncedAtKey() {
		return `${this.localKey}:synced:${this.userId}`;
	}

	_loadSyncedAt() {
		if (!this.userId) return null;
		try {
			const raw = Number(localStorage.getItem(this.syncedAtKey));
			return Number.isFinite(raw) && raw > 0 ? raw : null;
		} catch {
			return null;
		}
	}

	_saveSyncedAt(timestamp) {
		if (!this.userId || !timestamp) return;
		try {
			localStorage.setItem(this.syncedAtKey, String(timestamp));
		} catch (error) {
			console.error(error);
		}
	}

	_recordSynced(timestamp = Date.now()) {
		this.lastSyncedAt = timestamp;
		this._saveSyncedAt(timestamp);
	}

	_loadLocal() {
		try {
			const raw = localStorage.getItem(this.localKey);
			if (raw !== null) return this.normalize(JSON.parse(raw));
		} catch (error) {
			console.error(error);
		}
		return this.empty();
	}

	_saveLocal(value) {
		try {
			localStorage.setItem(this.localKey, JSON.stringify(value));
		} catch (error) {
			console.error(error);
		}
	}

	get cacheKey() {
		return `${this.localKey}:cache:${this.userId}`;
	}

	_loadCache() {
		if (!this.userId) return null;
		try {
			const raw = JSON.parse(localStorage.getItem(this.cacheKey));
			if (raw && typeof raw === "object" && "value" in raw) {
				return { value: this.normalize(raw.value), version: Number(raw.version) || 0 };
			}
		} catch (error) {
			console.error(error);
		}
		return null;
	}

	_saveCache(value, version) {
		if (!this.userId) return;
		try {
			localStorage.setItem(this.cacheKey, JSON.stringify({ value, version }));
		} catch (error) {
			console.error(error);
		}
	}

	get unsyncedKey() {
		return `${this.localKey}:unsynced:${this.userId}`;
	}

	_hasUnsynced() {
		if (!this.userId) return false;
		try {
			return localStorage.getItem(this.unsyncedKey) !== null;
		} catch {
			return false;
		}
	}

	_loadUnsynced() {
		if (!this.userId) return null;
		try {
			return JSON.parse(localStorage.getItem(this.unsyncedKey));
		} catch (error) {
			console.error(error);
			return null;
		}
	}

	_saveUnsynced() {
		if (!this.userId) return;
		try {
			localStorage.setItem(this.unsyncedKey, JSON.stringify({ value: this.value, base: this.base }));
		} catch (error) {
			console.error(error);
		}
	}

	/* Populate value/base/version from this account's local cache and any unsynced edits. */
	_loadCachedState() {
		const cached = this._loadCache();
		const unsynced = this._loadUnsynced();
		this.version = cached ? cached.version : 0;
		this.lastSyncedAt = this._loadSyncedAt();
		if (unsynced) {
			this.base = this.normalize(unsynced.base);
			this.value = this.normalize(unsynced.value);
		} else if (cached) {
			this.base = structuredClone(cached.value);
			this.value = structuredClone(cached.value);
		} else {
			this.base = this.empty();
			this.value = this.empty();
		}
	}

	/* Merge an earlier failed save into the server value just fetched, and start uploading it. */
	_applyUnsynced() {
		const unsynced = this._loadUnsynced();
		if (unsynced) this.save(this.merge(this.normalize(unsynced.base), this.normalize(unsynced.value), this.value));
	}

	/* First sign-in on this device with nothing on the server yet: carry over signed-out data. */
	_carryOverLocal() {
		const local = this._loadLocal();
		if (this.version === 0 && this.isEmpty(this.value) && !this.isEmpty(local)) {
			this.save(local).then(saved => { if (saved) localStorage.removeItem(this.localKey); });
		}
	}

	/* The session ended on the server: show the user as signed out. */
	_sessionEnded() {
		if (this.signedIn) window.minuetAuth.sessionExpired();
	}

	async _fetchRemote() {
		const response = await fetch(this.endpointUrl, { credentials: "include" });
		if (response.status === 401) {
			this._sessionEnded();
			return null;
		}
		if (!response.ok) throw new Error(`GET ${this.endpointUrl} failed: ${response.status}`);
		return response.json();
	}

	async _postRemote(value, version) {
		return fetch(this.endpointUrl, {
			method: "POST",
			credentials: "include",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ [this.field]: value, version }),
		});
	}

	/*
	 * Synchronously load whatever is already on this device so the UI appears immediately
	 * without waiting for the network (cached + unsynced when signed in, localKey when signed out).
	 */
	hydrate() {
		if (!this.signedIn) {
			this.remote = false;
			this.online = null;
			this.userId = null;
			this.lastSyncedAt = null;
			this.value = this._loadLocal();
			this.base = structuredClone(this.value);
			this.version = 0;
			this._notifyStatus();
			return structuredClone(this.value);
		}
		this.remote = true;
		this.online = (typeof navigator !== "undefined" && navigator.onLine === false) ? false : null;
		this.userId = window.minuetAuth.user.userId;
		this._loadCachedState();
		this._notifyStatus();
		return structuredClone(this.value);
	}

	/* Load from the server when signed in (falling back to cached + unsynced offline), otherwise from localStorage. */
	async load() {
		await this._load();
		return structuredClone(this.value);
	}

	async _load() {
		if (!this.signedIn) {
			this.remote = false;
			this.online = null;
			this.userId = null;
			this.lastSyncedAt = null;
			this.value = this._loadLocal();
			this.base = structuredClone(this.value);
			this.version = 0;
			this._notifyStatus();
			return;
		}
		const targetUserId = window.minuetAuth.user.userId;
		const switchingAccount = this.userId !== targetUserId;
		this.remote = true;
		this.userId = targetUserId;
		if (switchingAccount) {
			this.online = null;
			this._loadCachedState();
		}
		try {
			const data = await this._fetchRemote();
			if (!data) {
				this.remote = false;
				this.online = null;
				this.userId = null;
				this.lastSyncedAt = null;
				this.value = this._loadLocal();
				this.base = structuredClone(this.value);
				this.version = 0;
				this._notifyStatus();
				return;
			}
			// Signed out or switched accounts while the fetch was in flight.
			if (!this.signedIn || window.minuetAuth.user.userId !== targetUserId) return;
			this.online = true;
			// If the user already started saving from the hydrated cache while this GET was in flight,
			// let that save reconcile via version/409 rather than overwriting its in-flight state.
			if (this.pending > 0) {
				this._notifyStatus();
				return;
			}
			this.version = data.version || 0;
			this.value = this.normalize(data[this.field] ?? this.empty());
			this.base = structuredClone(this.value);
			this._saveCache(this.base, this.version);
			this._recordSynced();
			this._applyUnsynced();
			this._carryOverLocal();
			this._notifyStatus();
		} catch (error) {
			console.error(error);
			if (!this.signedIn || window.minuetAuth.user.userId !== targetUserId) return;
			this.remote = true;
			this.online = false;
			if (this.pending === 0 && !this.isBusy()) this._loadCachedState();
			this._notifyStatus();
		}
	}

	/*
	 * Save a new value. Saves are serialised so each one is based on the latest version.
	 * Resolves to true once the value is stored, false if the server write failed.
	 */
	save(value) {
		this.value = structuredClone(value);
		if (!this.remote) {
			this._saveLocal(value);
			return Promise.resolve(true);
		}
		this._saveUnsynced();
		this.pending++;
		this._notifyStatus();
		this.saving = this.saving
			.then(() => this._saveRemote())
			.then(
				() => {
					const wasOffline = this.online !== true;
					this.online = true;
					this._saveCache(this.base, this.version);
					this._recordSynced();
					if (this.pending === 1) {
						localStorage.removeItem(this.unsyncedKey);
					} else {
						if (this._loadUnsynced()) this._saveUnsynced();
					}
					if (wasOffline && this.onOnline) this.onOnline();
					return true;
				},
				(error) => {
					console.error(error);
					if (error.status === 401) {
						this.online = false;
						this._sessionEnded();
					} else if (!error.status || error.status >= 500) {
						this.online = false;
					}
					return false;
				},
			)
			.finally(() => {
				this.pending--;
				this._notifyStatus();
			});
		return this.saving;
	}

	async _saveRemote() {
		for (let attempt = 0; attempt < 5; attempt++) {
			const value = this.value;
			const response = await this._postRemote(value, this.version);
			if (response.ok) {
				this.version = (await response.json()).version;
				this.base = structuredClone(value);
				return;
			}
			if (response.status !== 409) {
				throw Object.assign(new Error(`Save failed: ${response.status} ${await response.text()}`), { status: response.status });
			}
			// Another device saved first: merge their changes with ours and retry.
			const server = await response.json();
			const theirs = this.normalize(server[this.field] ?? this.empty());
			this.value = this.merge(this.base, this.current(), theirs);
			this.base = structuredClone(theirs);
			this.version = server.version;
			this._saveCache(this.base, this.version);
			if (this.onRemoteChange) this.onRemoteChange(structuredClone(this.value));
		}
		throw new Error("Save failed: too many conflicting updates");
	}

	/* Save any unsaved edits; resolves once every queued save has finished. */
	settle() {
		this.flushPending();
		return this.saving;
	}

	/* Pull changes made on other devices and flush any offline edits (called on focus, online, and periodically). */
	async refresh() {
		if (!this.remote || this.pending > 0 || this.isBusy()) return;
		const targetUserId = this.userId;
		try {
			const data = await this._fetchRemote();
			if (!data || this.pending > 0 || this.isBusy() || this.userId !== targetUserId) return;
			const wasOffline = this.online !== true;
			this.online = true;
			const hasUnsynced = this._hasUnsynced();
			const serverValue = this.normalize(data[this.field] ?? this.empty());
			const serverVersion = data.version || 0;
			if (serverVersion !== this.version || hasUnsynced || wasOffline) {
				this.version = serverVersion;
				this.value = serverValue;
				this.base = structuredClone(this.value);
				this._saveCache(this.base, this.version);
				if (!hasUnsynced) this._recordSynced();
				this._applyUnsynced();
				if (wasOffline) this._carryOverLocal();
				if (this.onRemoteChange) this.onRemoteChange(structuredClone(this.value));
				if (wasOffline && this.onOnline) this.onOnline();
			} else {
				this._recordSynced();
			}
			this._notifyStatus();
		} catch (error) {
			console.error(error);
			if (this.online !== false) {
				this.online = false;
				this._notifyStatus();
			}
		}
	}
}

/*
 * Keeps a document in step with sign-in state and other devices:
 * hydrates immediately from local storage, syncs with the server once the session is known,
 * reloads on sign-in/out, and refreshes when connectivity returns, when the tab becomes
 * visible again, and every half minute while it is (changes also arrive from the server
 * itself, when an assistant makes them).
 */
const REFRESH_INTERVAL_MS = 30 * 1000;

function bindSyncedDoc(doc, onLoaded) {
	window.minuetAuth.docs.push(doc);
	onLoaded(doc.hydrate());
	const reload = async () => onLoaded(await doc.load());
	(window.minuetAuth.ready || Promise.resolve()).then(reload);
	document.addEventListener("minuet:auth", reload);
	window.addEventListener("online", () => doc.refresh());
	window.addEventListener("offline", () => {
		if (doc.remote && doc.online !== false) {
			doc.online = false;
			doc._notifyStatus();
		}
	});
	document.addEventListener("visibilitychange", () => {
		if (document.visibilityState === "visible") doc.refresh();
	});
	window.addEventListener("focus", () => doc.refresh());
	setInterval(() => {
		if (document.visibilityState === "visible") doc.refresh();
	}, REFRESH_INTERVAL_MS);
}

/*
 * 3-way merge of two edited lists of { id, updatedAt, ... } items against the last synced list.
 * Items added on either side are kept; an item edited on one side keeps that edit (even if the
 * other side deleted it); an item edited on both sides is combined by mergeEdited; an item
 * deleted on one side and untouched on the other is dropped.
 */
function mergeById(base, mine, theirs) {
	const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
	const baseById = new Map(base.map(item => [item.id, item]));
	const mineById = new Map(mine.map(item => [item.id, item]));
	const theirIds = new Set(theirs.map(item => item.id));
	const merged = [];
	for (const item of theirs) {
		const local = mineById.get(item.id);
		const original = baseById.get(item.id);
		if (local) {
			if (original && same(local, original)) merged.push(item);
			else if (original && same(item, original)) merged.push(local);
			else merged.push(mergeEdited(original, local, item));
		} else if (!original || !same(item, original)) {
			merged.push(item); // added on another device, or edited there after being deleted here
		}
	}
	for (const item of mine) {
		if (theirIds.has(item.id)) continue;
		const original = baseById.get(item.id);
		if (!original || !same(item, original)) merged.push(item); // added here, or edited here after being deleted there
	}
	return merged;
}

const TEXT_CONFLICT_MARKER = "\n\n--- From another device ---\n";

/*
 * One item edited on both devices: the more recent edit wins, except that nothing typed is
 * dropped - a checklist ("items") is merged entry by entry, and when both sides changed the
 * "text" the older version is appended to the newer one.
 */
function mergeEdited(original, local, remote) {
	const localIsNewer = (local.updatedAt || 0) > (remote.updatedAt || 0);
	const [newer, older] = localIsNewer ? [local, remote] : [remote, local];
	const merged = { ...newer };
	if (Array.isArray(local.items) && Array.isArray(remote.items)) {
		merged.items = mergeById((original && original.items) || [], local.items, remote.items);
	}
	if (typeof local.text === "string" && typeof remote.text === "string" && local.text !== remote.text) {
		const baseText = (original && original.text) || "";
		if (local.text === baseText) merged.text = remote.text;
		else if (remote.text === baseText) merged.text = local.text;
		else merged.text = newer.text + TEXT_CONFLICT_MARKER + older.text;
	}
	return merged;
}

/*
 * A synced list of { id, updatedAt, ... } items (notes, calendar events).
 * onChange runs whenever the list changes, locally or from another device; onLoad runs after
 * each (re)load, i.e. at startup and on sign-in/out. isBusy and flushPending are passed to
 * SyncedDoc for edits that haven't reached the list yet.
 */
class SyncedList {
	constructor({ endpoint, field, localKey, onChange, onLoad, isBusy, flushPending }) {
		this.items = [];
		this.onChange = onChange;
		this.onLoad = onLoad;
		this.doc = new SyncedDoc({
			endpoint,
			field,
			localKey,
			empty: () => [],
			isEmpty: list => !Array.isArray(list) || list.length === 0,
			merge: mergeById,
			normalize: value => Array.isArray(value) ? value : [],
			onRemoteChange: list => this._set(list),
			onOnline: () => { if (this.onLoad) this.onLoad(); },
			isBusy,
			flushPending,
		});
	}

	init() {
		bindSyncedDoc(this.doc, list => {
			this._set(list);
			if (this.onLoad) this.onLoad();
		});
		return this;
	}

	_set(list) {
		this.items = Array.isArray(list) ? list : [];
		this.onChange();
	}

	get(id) {
		return this.items.find(item => item.id === id);
	}

	/* Add or replace items (matched by id) and save. */
	upsert(...changed) {
		for (const item of changed) {
			item.updatedAt = Date.now();
			const index = this.items.findIndex(existing => existing.id === item.id);
			if (index === -1) this.items.push(item);
			else this.items[index] = item;
		}
		return this._commit();
	}

	remove(id) {
		this.items = this.items.filter(item => item.id !== id);
		return this._commit();
	}

	_commit() {
		this.onChange();
		return this.doc.save(this.items);
	}
}

/* Short readable cloud-sync time: "6:18 AM" today, "24 Dec, 6:18 AM" earlier this year. */
function formatSyncTime(timestamp, now = Date.now()) {
	if (!timestamp) return "";
	const date = new Date(timestamp);
	if (Number.isNaN(date.getTime())) return "";
	const ref = new Date(now);
	const sameDay = date.getFullYear() === ref.getFullYear()
		&& date.getMonth() === ref.getMonth()
		&& date.getDate() === ref.getDate();
	if (sameDay) return date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
	const options = { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" };
	if (date.getFullYear() !== ref.getFullYear()) options.year = "numeric";
	return date.toLocaleString([], options);
}

/* Exact date and time (with seconds) for hover tooltips on cloud sync indicators. */
function formatSyncTimeFull(timestamp) {
	if (!timestamp) return "";
	const date = new Date(timestamp);
	if (Number.isNaN(date.getTime())) return "";
	try {
		return date.toLocaleString([], { dateStyle: "medium", timeStyle: "medium" });
	} catch {
		return date.toLocaleString();
	}
}
