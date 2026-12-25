function LoadPage(pageTemplate) {
    const template = document.getElementById(pageTemplate);
    const app = document.getElementById('app');
    app.replaceChildren(template.content.cloneNode(true));
}

const LoadMainPage = () => {
    LoadPage('main-page-template');
}

LoadMainPage();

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
window.isEditableElement = isEditableElement;
window.toggleShortcutsDialog = toggleShortcutsDialog;

(() => {
    const syncShortcutPlatformAttr = () => {
        if (document.documentElement && document.documentElement.dataset) {
            document.documentElement.dataset.shortcuts = isDesktopShortcutsEnabled() ? "desktop" : "off";
        }
    };
    syncShortcutPlatformAttr();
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
    document.addEventListener("keydown", event => {
        if (!isDesktopShortcutsEnabled()) return;
        if (event.isComposing || event.defaultPrevented) return;
        if (event.ctrlKey || event.metaKey || event.altKey) return;
        if (event.key === "?") {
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
        if (event.shiftKey || isEditableElement(event.target) || hasOpenDialog()) return;
        const index = Number(event.key) - 1;
        if (event.key >= "1" && event.key <= String(APP_VIEWS.length) && APP_VIEWS[index]) {
            event.preventDefault();
            location.hash = `#/${APP_VIEWS[index]}`;
        }
    });
})();
