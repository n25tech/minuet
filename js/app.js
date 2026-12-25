function LoadPage(pageTemplate) {
    const template = document.getElementById(pageTemplate);
    const app = document.getElementById('app');
    app.replaceChildren(template.content.cloneNode(true));
}

const LoadMainPage = () => {
    LoadPage('main-page-template');
}

LoadMainPage();

if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
    window.addEventListener("load", () => {
        navigator.serviceWorker.register("/sw.js")
            .catch(err => console.error("Service Worker registration failed:", err));
    });
}

/* Small DOM builder: el("button", { class: "x", onclick: fn }, "Label", childNode). */
function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
        if (value === undefined || value === null || value === false) continue;
        if (key === "class") node.className = value;
        else if (key === "dataset") Object.assign(node.dataset, value);
        else if (key === "style") Object.assign(node.style, value);
        else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
        else if (key in node) node[key] = value;
        else node.setAttribute(key, value === true ? "" : value);
    }
    node.append(...children.flat().filter(child => child !== null && child !== undefined && child !== false));
    return node;
}

/* Brief messages about something the app did on its own (e.g. moving a task, archiving a note). */
function toast(lines, { action } = {}) {
    if (!lines.length) return;
    let box = document.getElementById("toasts");
    if (!box) {
        box = el("div", { id: "toasts", class: "toasts", role: "status" });
        document.body.append(box);
    }
    const note = el("div", { class: "toast" },
        el("div", {}, lines.map(line => el("p", {}, line))),
        action ? el("button", {
            type: "button",
            class: "toast-action quiet",
            onclick: () => { note.remove(); action.onClick(); },
        }, action.label) : null,
        el("button", { type: "button", class: "icon-button", "aria-label": "Dismiss", onclick: () => note.remove() }, "×"));
    box.append(note);
    setTimeout(() => note.remove(), 12000);
}

/*
 * The app's features (Pomodoro, Notes, Calendar), settings, and help are sections of one page,
 * switched by the URL hash (#/pomodoro, #/notes, #/calendar, #/settings, #/help). All of them
 * stay in the DOM so the timer keeps running while another feature is open. A "minuet:view"
 * event announces each switch.
 */
const APP_VIEWS = ["pomodoro", "notes", "calendar", "settings", "help"];

function currentView() {
    const name = location.hash.replace(/^#\/?/, "");
    return APP_VIEWS.includes(name) ? name : APP_VIEWS[0];
}

function showView() {
    const name = currentView();
    // Lets the page's colours follow the view (the Pomodoro page has a surface of its own).
    document.documentElement.dataset.page = name;
    document.querySelectorAll("[data-view]").forEach(section => { section.hidden = section.dataset.view !== name; });
    document.querySelectorAll("[data-nav]").forEach(link => {
        if (link.dataset.nav === name) link.setAttribute("aria-current", "page");
        else link.removeAttribute("aria-current");
    });
    document.dispatchEvent(new CustomEvent("minuet:view", { detail: name }));
}

window.addEventListener("hashchange", showView);
showView();

/* Keyboard shortcuts are desktop-only (disabled on Android and touch-only devices). */
function isDesktopShortcutsEnabled() {
    if (typeof navigator !== "undefined" && /Android/i.test(navigator.userAgent || "")) return false;
    if (typeof matchMedia === "function") {
        const touchOnly = matchMedia("(hover: none) and (pointer: coarse)");
        if (touchOnly && touchOnly.matches) return false;
    }
    return true;
}

const SHORTCUT_MODE_KEY = "minuet_shortcut_mode";
let shortcutModeActive = false;
let currentVimSubmode = "normal";
let currentVimChord = "";

try {
    shortcutModeActive = isDesktopShortcutsEnabled() && localStorage.getItem(SHORTCUT_MODE_KEY) === "on";
} catch {
    shortcutModeActive = false;
}

function isShortcutModeActive() {
    return isDesktopShortcutsEnabled() && shortcutModeActive;
}

function renderShortcutModeUI() {
    const desktop = isDesktopShortcutsEnabled();
    const active = desktop && shortcutModeActive;
    if (document.documentElement && document.documentElement.dataset) {
        document.documentElement.dataset.shortcuts = desktop ? "desktop" : "off";
        document.documentElement.dataset.vim = active ? "on" : "off";
    }
    const btn = document.getElementById("shortcut-mode-toggle");
    const label = document.getElementById("shortcut-mode-label");
    if (btn) {
        btn.setAttribute("aria-pressed", String(active));
        btn.dataset.vimMode = active ? currentVimSubmode : "off";
        btn.title = active
            ? "Vim shortcut mode active — click or press Alt+Shift+V to turn off (? for help)"
            : "Activate Vim shortcut mode (Alt+Shift+V)";
    }
    if (label) {
        if (!active) label.textContent = "Vim";
        else if (currentVimChord) label.textContent = `Vim · ${currentVimChord}`;
        else label.textContent = currentVimSubmode === "insert" ? "Vim · INSERT" : "Vim · NORMAL";
    }
}

function setShortcutMode(on) {
    if (!isDesktopShortcutsEnabled()) return false;
    const next = !!on;
    if (shortcutModeActive === next) {
        renderShortcutModeUI();
        return next;
    }
    shortcutModeActive = next;
    currentVimSubmode = "normal";
    currentVimChord = "";
    try {
        localStorage.setItem(SHORTCUT_MODE_KEY, next ? "on" : "off");
    } catch { /* storage blocked */ }
    renderShortcutModeUI();
    document.dispatchEvent(new CustomEvent("minuet:shortcut-mode", { detail: { active: next } }));
    return next;
}

function toggleShortcutMode() {
    return setShortcutMode(!shortcutModeActive);
}

function setVimIndicator(mode = "normal", chord = "") {
    currentVimSubmode = mode === "insert" ? "insert" : "normal";
    currentVimChord = chord || "";
    renderShortcutModeUI();
}

/* True when a keyboard target is a text input, editor, or select where single-key shortcuts must not fire. */
function isEditableElement(target) {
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

function hasOpenDialog() {
    return typeof document.querySelector === "function" && !!document.querySelector("dialog[open]");
}

function toggleShortcutsDialog() {
    const dialog = document.getElementById("shortcuts-dialog");
    if (!dialog) return;
    if (dialog.open) dialog.close();
    else if (isDesktopShortcutsEnabled()) dialog.showModal();
}

window.isDesktopShortcutsEnabled = isDesktopShortcutsEnabled;
window.isShortcutModeActive = isShortcutModeActive;
window.setShortcutMode = setShortcutMode;
window.toggleShortcutMode = toggleShortcutMode;
window.setVimIndicator = setVimIndicator;
window.isEditableElement = isEditableElement;
window.toggleShortcutsDialog = toggleShortcutsDialog;

(() => {
    renderShortcutModeUI();
    const modeBtn = document.getElementById("shortcut-mode-toggle");
    if (modeBtn) modeBtn.addEventListener("click", () => toggleShortcutMode());
    const trigger = document.getElementById("shortcuts-help-trigger");
    if (trigger) trigger.addEventListener("click", () => toggleShortcutsDialog());
    const dialog = document.getElementById("shortcuts-dialog");
    const closeBtn = document.getElementById("shortcuts-dialog-close");
    if (closeBtn && dialog) closeBtn.addEventListener("click", () => dialog.close());
    if (dialog) {
        dialog.addEventListener("click", event => {
            if (event.target === dialog) dialog.close();
        });
    }
    const VIEW_CHORDS = { p: "pomodoro", n: "notes", c: "calendar", s: "settings", h: "help" };
    let pendingG = false;
    let pendingGTimer = null;
    const clearPendingG = () => {
        pendingG = false;
        clearTimeout(pendingGTimer);
        pendingGTimer = null;
        if (currentVimChord === "g") setVimIndicator(currentVimSubmode, "");
    };

    document.addEventListener("keydown", event => {
        if (!isDesktopShortcutsEnabled()) return;
        if (event.isComposing || event.defaultPrevented) {
            if (pendingG) clearPendingG();
            return;
        }
        // Alt+Shift+V toggles Vim shortcut mode on/off from anywhere on desktop.
        if (event.altKey && event.shiftKey && !event.ctrlKey && !event.metaKey
            && (event.code === "KeyV" || (event.key || "").toLowerCase() === "v")) {
            event.preventDefault();
            clearPendingG();
            toggleShortcutMode();
            return;
        }
        if (!isShortcutModeActive()) return;
        if (event.ctrlKey || event.metaKey || event.altKey) {
            if (pendingG) clearPendingG();
            return;
        }
        if (event.key === "?") {
            clearPendingG();
            if (dialog && dialog.open) {
                event.preventDefault();
                dialog.close();
                return;
            }
            if (!isEditableElement(event.target) && !hasOpenDialog()) {
                event.preventDefault();
                toggleShortcutsDialog();
            }
            return;
        }
        if (isEditableElement(event.target) || hasOpenDialog()) {
            if (pendingG) clearPendingG();
            return;
        }
        if (pendingG) {
            const targetView = !event.shiftKey ? VIEW_CHORDS[(event.key || "").toLowerCase()] : null;
            clearPendingG();
            if (targetView) {
                event.preventDefault();
                location.hash = `#/${targetView}`;
                return;
            }
        }
        if (event.shiftKey) return;
        if (event.key === "g") {
            pendingG = true;
            setVimIndicator("normal", "g");
            pendingGTimer = setTimeout(clearPendingG, 900);
            return;
        }
        const index = Number(event.key) - 1;
        if (event.key >= "1" && event.key <= String(APP_VIEWS.length) && APP_VIEWS[index]) {
            event.preventDefault();
            location.hash = `#/${APP_VIEWS[index]}`;
        }
    });
})();
