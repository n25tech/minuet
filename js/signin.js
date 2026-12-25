const GOOGLE_CLIENT_ID = "939463706311-ji3do0uatdidaeodo6ipt6ec9dhur0kg.apps.googleusercontent.com";

let googleAuthInitialized = false;

const originDomain = window.APP_CONFIG.BACKEND_API_URL;

/*
 * Auth state shared with the rest of the app.
 * window.minuetAuth.user is null when signed out, or { userId, email, name } when signed in.
 * A "minuet:auth" event is dispatched on document whenever it changes.
 * sessionExpired() is called by sync.js when the server rejects the session;
 * docs lists the SyncedDocs (sync.js) that must finish saving before sign-out.
 */
window.minuetAuth = { user: null, sessionExpired: () => setCurrentUser(null), docs: [] };

/*
 * The last account the server confirmed, kept so that a session check that fails for a reason other
 * than "not signed in" (offline, a flaky connection, a server error) doesn't show the user as signed
 * out. If the session really has ended, the next request that reaches the server gets a 401 and
 * sessionExpired() signs them out then.
 */
const KNOWN_USER_KEY = "auth_user";
const PENDING_SIGNOUT_KEY = "auth_pending_signout";

function hasPendingSignout() {
    try { return localStorage.getItem(PENDING_SIGNOUT_KEY) === "1"; } catch { return false; }
}

function setPendingSignout(pending) {
    try {
        if (pending) localStorage.setItem(PENDING_SIGNOUT_KEY, "1");
        else localStorage.removeItem(PENDING_SIGNOUT_KEY);
    } catch { /* storage blocked */ }
}

function rememberUser(user) {
    try {
        if (user) localStorage.setItem(KNOWN_USER_KEY, JSON.stringify({ userId: user.userId, name: user.name, email: user.email }));
        else localStorage.removeItem(KNOWN_USER_KEY);
    } catch { /* storage blocked */ }
}

function knownUser() {
    try {
        const user = JSON.parse(localStorage.getItem(KNOWN_USER_KEY));
        return user && user.userId ? user : null;
    } catch {
        return null;
    }
}

function setCurrentUser(user) {
    window.minuetAuth.user = user && user.userId ? user : null;
    rememberUser(window.minuetAuth.user);
    renderAuthUI();
    document.dispatchEvent(new CustomEvent("minuet:auth", { detail: window.minuetAuth.user }));
}

/* Ask the server who is signed in. Returns the user, null when signed out, or undefined when it couldn't tell. */
async function checkSession() {
    if (hasPendingSignout()) {
        try {
            const del = await fetch(`${originDomain}/api/auth/session`, { method: "DELETE", credentials: "include" });
            if (del.ok) setPendingSignout(false);
        } catch { /* still offline; remain signed out locally and retry later */ }
        return null;
    }
    try {
        const response = await fetch(`${originDomain}/api/auth/session`, { credentials: "include", cache: "no-store" });
        if (!response.ok) return undefined;
        const data = await response.json();
        return data && data.userId ? data : null;
    } catch (error) {
        console.error("Failed to load session", error);
        return undefined;
    }
}

async function refreshSession() {
    const user = await checkSession();
    window.minuetAuth.user = user === undefined ? knownUser() : user;
    if (user !== undefined) rememberUser(user);
    renderAuthUI();
    return window.minuetAuth.user;
}

// Back online (or back to the tab after a while): confirm the session, which also keeps it alive.
async function recheckSession() {
    const user = await checkSession();
    if (user === undefined) return;
    const before = window.minuetAuth.user;
    if ((before && before.userId) !== (user && user.userId)) setCurrentUser(user);
    else if (user) { window.minuetAuth.user = user; rememberUser(user); renderAuthUI(); }
}

async function handleCredentialResponse(response) {
    try {
        const resp = await fetch(`${originDomain}/api/auth/callback`, {
            method: "POST",
            credentials: "include",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ credential: response.credential })
        });
        if (!resp.ok) {
            console.error("Sign-in failed", resp.status, await resp.text());
            return;
        }
        setPendingSignout(false);
        closeSigninMenu();
        setCurrentUser(await resp.json());
    } catch (error) {
        console.error("Sign-in failed", error);
    }
}

// Every key holding this user's data on this device (see sync.js).
function userKeys(user, kind) {
    const suffix = `:${kind}:${user.userId}`;
    const keys = [];
    for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key.endsWith(suffix)) keys.push(key);
    }
    return keys;
}

function unsyncedKeys(user) {
    return userKeys(user, "unsynced");
}

function cachedKeys(user) {
    return userKeys(user, "cache");
}

function syncedKeys(user) {
    return userKeys(user, "synced");
}

async function signOut({ all = false } = {}) {
    await Promise.all(window.minuetAuth.docs.map(doc => doc.settle()));
    const user = window.minuetAuth.user;
    const unsynced = user ? unsyncedKeys(user) : [];
    if (unsynced.length && !confirm("Some edits haven't synced to your account and will be lost on this device. Sign out anyway?")) return;
    unsynced.forEach(key => localStorage.removeItem(key));
    if (user) {
        cachedKeys(user).forEach(key => localStorage.removeItem(key));
        syncedKeys(user).forEach(key => localStorage.removeItem(key));
    }
    if (typeof caches !== "undefined" && typeof caches.delete === "function") {
        caches.delete("html-cache").catch(() => {});
    }
    let serverSignedOut = false;
    try {
        const resp = await fetch(`${originDomain}/api/auth/session${all ? "?all=1" : ""}`, { method: "DELETE", credentials: "include" });
        serverSignedOut = !!(resp && resp.ok);
    } catch (error) {
        console.error("Sign-out request failed", error);
    }
    if (!serverSignedOut) {
        setPendingSignout(true);
        if (typeof toast === "function") {
            toast(["Signed out locally. Could not reach the server to revoke the session cookie; it will be revoked automatically once back online."]);
        }
    } else {
        setPendingSignout(false);
    }
    if (typeof google !== "undefined" && google.accounts) google.accounts.id.disableAutoSelect();
    closeSigninMenu();
    setCurrentUser(null);
}

function signOutAll() {
    if (typeof confirm === "function" && !confirm("Sign out of Minuet on all devices?")) return Promise.resolve();
    return signOut({ all: true });
}

function overallSyncStatus() {
    if (!window.minuetAuth.user) return "local";
    const statuses = window.minuetAuth.docs.map(doc => doc.status);
    if (statuses.includes("syncing")) return "syncing";
    if (statuses.includes("pending")) return "pending";
    if (statuses.includes("offline")) return "offline";
    return "synced";
}

function syncNow() {
    recheckSession();
    return Promise.all(window.minuetAuth.docs.map(doc => doc.refresh()));
}

const SYNC_STATUS_COPY = {
    synced: {
        short: "Synced",
        panel: "To-dos, notes and calendar are synced across your devices.",
    },
    syncing: {
        short: "Syncing…",
        panel: "Syncing changes…",
    },
    pending: {
        short: "Offline — waiting to sync",
        panel: "Offline — changes are saved on this device and will sync when you're back online.",
        banner: "Offline — changes are saved on this device and will sync automatically.",
    },
    offline: {
        short: "Offline",
        panel: "Offline — showing notes saved on this device.",
        banner: "Offline — showing notes saved on this device.",
    },
};

function latestSyncedAt() {
    let latest = 0;
    for (const doc of window.minuetAuth.docs) {
        if (doc && doc.lastSyncedAt && doc.lastSyncedAt > latest) latest = doc.lastSyncedAt;
    }
    return latest || null;
}

function formatAccountSyncTime(timestamp) {
    if (!timestamp) return "";
    if (typeof formatSyncTime === "function") return formatSyncTime(timestamp);
    return new Date(timestamp).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function renderSyncStatus() {
    const user = window.minuetAuth.user;
    const status = overallSyncStatus();
    const copy = SYNC_STATUS_COPY[status] || SYNC_STATUS_COPY.synced;
    const syncedAt = user ? latestSyncedAt() : null;
    const timeLabel = formatAccountSyncTime(syncedAt);
    const shortStatus = status === "synced" && timeLabel ? `Cloud synced ${timeLabel}` : copy.short;
    const toggle = document.getElementById("signin-toggle");
    if (toggle && user) {
        const dot = toggle.querySelector(".signin-status-dot");
        if (dot) dot.dataset.sync = status;
        const label = user.email || user.name || "Signed in";
        toggle.title = `Signed in as ${label} · ${shortStatus}`;
        toggle.setAttribute("aria-label", `Signed in as ${label}, ${shortStatus}. Account menu`);
    }
    const panelStatus = document.getElementById("account-sync-status");
    if (panelStatus) {
        if (status === "synced" && timeLabel) panelStatus.textContent = `Synced to cloud · ${timeLabel}`;
        else if ((status === "pending" || status === "offline") && timeLabel) panelStatus.textContent = `${copy.panel} Last cloud sync: ${timeLabel}.`;
        else panelStatus.textContent = copy.panel;
    }
    const retryBtn = document.getElementById("sync-now-button");
    if (retryBtn) {
        retryBtn.hidden = !user;
        retryBtn.disabled = status === "syncing";
    }
    const banner = document.getElementById("sync-banner");
    const bannerText = document.getElementById("sync-banner-text");
    if (banner && bannerText) {
        const showBanner = !!user && (status === "pending" || status === "offline");
        banner.hidden = !showBanner;
        if (showBanner) {
            banner.dataset.sync = status;
            bannerText.textContent = timeLabel ? `${copy.banner} (Last cloud sync: ${timeLabel})` : copy.banner;
        }
    }
}

document.addEventListener("minuet:sync", renderSyncStatus);

function renderAuthUI() {
    const user = window.minuetAuth.user;
    const toggle = document.getElementById("signin-toggle");
    const methods = document.getElementById("signin-methods");
    const account = document.getElementById("account-panel");
    if (!toggle || !methods || !account) return;

    methods.hidden = !!user;
    account.hidden = !user;
    toggle.classList.toggle("signed-in", !!user);

    if (user) {
        const label = user.email || user.name || "Signed in";
        toggle.innerHTML = "";
        const dot = document.createElement("span");
        dot.className = "signin-status-dot";
        dot.setAttribute("aria-hidden", "true");
        const text = document.createElement("span");
        text.className = "signin-label";
        text.textContent = label;
        toggle.append(dot, text, document.createTextNode(" ▾"));
        toggle.title = `Signed in as ${label}`;
        toggle.setAttribute("aria-label", `Signed in as ${label}. Account menu`);
        document.getElementById("account-name").textContent = user.name || "";
        document.getElementById("account-email").textContent = user.email || "";
    } else {
        toggle.textContent = "Sign In ▾";
        toggle.removeAttribute("title");
        toggle.removeAttribute("aria-label");
    }
    renderSyncStatus();
}

function initGoogleAuth() {
    if (googleAuthInitialized) return;
    google.accounts.id.initialize({
        client_id: GOOGLE_CLIENT_ID,
        callback: handleCredentialResponse
    });
    googleAuthInitialized = true;
}

function renderGoogleButton(container) {
    if (!container || typeof google === "undefined" || !google.accounts) return;
    initGoogleAuth();
    google.accounts.id.renderButton(container, {
        type: "standard",
        size: "medium",
        theme: "outline",
        text: "sign_in_with",
        shape: "rectangular",
        logo_alignment: "left"
    });
}

function closeSigninMenu() {
    const menu = document.getElementById("signin-menu");
    if (menu) menu.hidden = true;
}

// Toggle the navbar sign-in dropdown. Auth buttons render lazily on first open
// so the Google button isn't rendered into a hidden (zero-width) container.
function toggleSigninMenu() {
    const menu = document.getElementById("signin-menu");
    if (!menu) return;
    menu.hidden = !menu.hidden;
    if (!menu.hidden && !window.minuetAuth.user) {
        const googleContainer = document.getElementById("google-signin-button");
        if (googleContainer && googleContainer.childElementCount === 0) {
            renderGoogleButton(googleContainer);
        }
    }
}

// Close the dropdown when clicking outside of it.
document.addEventListener("click", (event) => {
    const wrapper = document.getElementById("navbar-signin");
    const menu = document.getElementById("signin-menu");
    if (!wrapper || !menu || menu.hidden) return;
    if (!wrapper.contains(event.target)) menu.hidden = true;
});

// The Google Identity library calls this once it has finished loading.
window.onGoogleLibraryLoad = () => {
    initGoogleAuth();
};

// Start with the last remembered account so cached notes can render immediately,
// while checkSession() confirms the session in the background.
window.minuetAuth.user = hasPendingSignout() ? null : knownUser();
renderAuthUI();

(() => {
    const bindClick = (id, fn) => {
        const node = document.getElementById(id);
        if (node && typeof node.addEventListener === "function") node.addEventListener("click", fn);
    };
    bindClick("signin-toggle", () => toggleSigninMenu());
    bindClick("sync-now-button", () => syncNow());
    bindClick("sync-banner-button", () => syncNow());
    bindClick("signout-button", () => signOut());
    bindClick("signout-all-button", () => signOutAll());
})();

// Resolves once the initial session check has finished; data modules wait on this.
window.minuetAuth.ready = refreshSession();

let lastSessionCheck = Date.now();
window.addEventListener("online", recheckSession);
document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible" || Date.now() - lastSessionCheck < 60 * 60 * 1000) return;
    lastSessionCheck = Date.now();
    recheckSession();
});
