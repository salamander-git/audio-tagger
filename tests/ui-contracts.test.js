import { test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true });
for (const name of ["window", "document", "HTMLElement", "Element", "Node", "Event", "MouseEvent"]) {
    globalThis[name] = name === "window" ? dom.window : dom.window[name];
}
Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
const { TagManager } = await import("../scripts/core/TagManager.js");
const { TagEditorDialog } = await import("../scripts/ui/TagEditorDialog.js");
const { PaletteEditorDialog } = await import("../scripts/ui/PaletteEditorDialog.js");
const { PaletteRenderer } = await import("../scripts/ui/PaletteRenderer.js");
const { SmartPlaylistInjector } = await import("../scripts/features/SmartPlaylistInjector.js");
const flush = () => new Promise(resolve => setImmediate(resolve));
const escapeHTML = value => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;").replaceAll('"', "&quot;");

/**
 * Models the native DialogV2 contract, checked against Foundry 14's DialogV2:
 * callback values do not cancel closing; form.closeOnSubmit controls it;
 * direct construction emits close events and does not invoke a config.close callback.
 * Disabling/re-enabling footer buttons follows native submission ordering.
 * This harness deliberately does not import or copy licensed Foundry implementation.
 */
class DialogContract extends dom.window.EventTarget {
    static instances = [];
    constructor(options) {
        super();
        DialogContract.instances.push(this);
        this.options = { ...options, form: { closeOnSubmit: true, ...options.form } };
        this.element = document.createElement("section");
        this.element.innerHTML = options.content;
        const footer = document.createElement("footer");
        for (const config of options.buttons) {
            const button = document.createElement("button");
            button.dataset.action = config.action;
            footer.append(button);
        }
        this.element.append(footer);
    }
    render() {
        document.body.append(this.element);
        queueMicrotask(() => this.dispatchEvent(new dom.window.Event("render")));
        return this;
    }
    async submit(action) {
        const disabled = [...this.element.querySelectorAll("footer button")].map(button => [button, button.disabled]);
        for (const [button] of disabled) button.disabled = true;
        const button = this.element.querySelector(`footer [data-action="${action}"]`);
        const config = this.options.buttons.find(candidate => candidate.action === action);
        const result = await config.callback?.(new dom.window.Event("submit"), button, this);
        await this.options.submit?.(result ?? config.action, this);
        for (const [button, wasDisabled] of disabled) button.disabled = wasDisabled;
        if (this.options.form.closeOnSubmit) await this.close();
    }
    async close() {
        if (this.closed) return;
        this.closed = true;
        this.element.remove();
        this.dispatchEvent(new dom.window.Event("close"));
    }
}

beforeEach(() => {
    DialogContract.instances = [];
    document.body.replaceChildren();
    globalThis.game = { user: { isGM: true }, i18n: { localize: key => key } };
    globalThis.foundry = { utils: { escapeHTML, deepClone: structuredClone }, applications: { api: { DialogV2: DialogContract } } };
    globalThis.ui = { notifications: { warn() {}, error() {}, info() {} } };
    mock.method(console, "error", () => {});
    mock.method(TagManager, "getColorPresets", () => ["#123456", "#abcdef"]);
    mock.method(TagManager, "getSortedTags", () => []);
    mock.method(TagManager, "getPalettePlacements", () => ({}));
    mock.method(TagManager, "getTagFolders", () => []);
    mock.method(TagManager, "getTagParent", () => null);
    mock.method(TagManager, "areNotificationsEnabled", () => false);
    mock.method(TagManager, "savePaletteTag", async tag => ({ ...tag, uuid: "saved-tag" }));
    mock.method(TagManager, "saveColorPresets", async presets => presets);
});
afterEach(async () => {
    for (const dialog of DialogContract.instances) await dialog.close();
    mock.restoreAll();
    document.body.replaceChildren();
});

test("invalid tag save keeps the native dialog and its draft available for correction", async () => {
    const pending = TagEditorDialog.open();
    await flush();
    const dialog = DialogContract.instances.at(-1);
    dialog.element.querySelector("#bgHex").value = "#ABCDEF";
    let settled = false;
    pending.then(() => { settled = true; });
    await dialog.submit("save");
    await flush();
    assert.equal(dialog.closed, undefined);
    assert.equal(settled, false);
    assert.equal(dialog.element.querySelector("#bgHex").value, "#ABCDEF");
    assert.ok([...dialog.element.querySelectorAll("footer button")].every(button => !button.disabled));
    dialog.element.querySelector("#tagName").value = "Corrected";
    await dialog.submit("save");
    assert.equal((await pending).name, "Corrected");
    assert.equal(dialog.closed, true);
});

for (const [name, Editor, method] of [
    ["tag", TagEditorDialog, "savePaletteTag"], ["palette", PaletteEditorDialog, "saveColorPresets"]
]) {
    test(`${name} dialog settles on native close and explicit cancellation`, async () => {
        for (const action of ["header-close", "escape-close", "cancel"]) {
            const pending = Editor.open();
            await flush();
            const dialog = DialogContract.instances.at(-1);
            // Foundry maps X and Escape to close(); no config.close callback is invoked.
            if (action === "cancel") await dialog.submit("cancel");
            else await dialog.close();
            let result = "pending";
            pending.then(value => { result = value; });
            await flush();
            assert.equal(result, null, action);
        }
    });

    test(`${name} save failure preserves the draft, restores buttons and allows retry`, async () => {
        let attempts = 0;
        TagManager[method].mock.mockImplementation(async data => {
            if (++attempts === 1) throw new Error("Simulated storage failure");
            return data;
        });
        const pending = Editor.open();
        await flush();
        const dialog = DialogContract.instances.at(-1);
        const input = dialog.element.querySelector(Editor === TagEditorDialog ? "#tagName" : ".palette-hex-input");
        const value = Editor === TagEditorDialog ? "Preserved draft" : "#FEDCBA";
        input.value = value;
        await dialog.submit("save");
        assert.equal(dialog.closed, undefined);
        assert.equal(input.value, value);
        assert.ok([...dialog.element.querySelectorAll("footer button")].every(button => !button.disabled));
        await dialog.submit("save");
        assert.ok(await pending);
        assert.equal(attempts, 2);
        assert.equal(dialog.closed, true);
    });

    test(`${name} repeated save clicks produce one storage operation`, async () => {
        let finish, writes = 0;
        const gate = new Promise(resolve => { finish = resolve; });
        TagManager[method].mock.mockImplementation(async data => { writes++; await gate; return data; });
        const pending = Editor.open();
        await flush();
        const dialog = DialogContract.instances.at(-1);
        if (Editor === TagEditorDialog) dialog.element.querySelector("#tagName").value = "One save";
        const first = dialog.submit("save");
        await dialog.submit("save");
        assert.equal(writes, 1);
        assert.equal(dialog.closed, undefined);
        finish();
        await first;
        assert.ok(await pending);
        assert.equal(dialog.closed, true);
    });
}

test("palette collapse exposes native keyboard activation and expanded state", () => {
    mock.method(TagManager, "isCollapsed", () => true);
    const changes = [];
    mock.method(TagManager, "setCollapsed", value => changes.push(value));
    const palette = new PaletteRenderer();
    const parent = document.createElement("section");
    parent.innerHTML = palette._buildPaletteHTML();
    document.body.append(parent);
    palette._elements = {
        palette: parent.firstElementChild,
        header: parent.querySelector("#at-header"), spoiler: parent.querySelector("#at-spoiler"),
        toggleIcon: parent.querySelector("#at-toggle-icon"), list: parent.querySelector("#at-list")
    };
    palette._attachListeners();
    const header = palette._elements.header;
    assert.equal(header.tagName, "BUTTON");
    assert.equal(header.type, "button");
    assert.equal(header.tabIndex, 0);
    assert.equal(header.getAttribute("aria-expanded"), "false");
    // Enter/Space activation is supplied by native button semantics in the browser.
    header.click();
    assert.equal(header.getAttribute("aria-expanded"), "true");
    assert.equal(palette._elements.spoiler.classList.contains("collapsed"), false);
    header.click();
    assert.deepEqual(changes, [false, true]);
});

test("color presets and palette settings are named native buttons", async () => {
    const pending = TagEditorDialog.open();
    await flush();
    const dialog = DialogContract.instances.at(-1);
    const preset = dialog.element.querySelector(".audio-tagger-color-preset");
    assert.equal(preset.tagName, "BUTTON");
    assert.equal(preset.type, "button");
    assert.equal(preset.getAttribute("aria-label"), "#123456");
    const cog = dialog.element.querySelector("#presetCog");
    assert.equal(cog.tagName, "BUTTON");
    assert.ok(cog.getAttribute("aria-label"));
    dialog.element.querySelector("#textHex").focus();
    preset.click();
    assert.equal(dialog.element.querySelector("#textPicker").value, "#123456");
    await dialog.close();
    assert.equal(await pending, null);
});

test("Smart Playlist preserves a quoted tag UUID as data without introducing attributes or elements", () => {
    const uuid = 'tag" data-at-injected="yes"><span data-at-marker="yes">';
    mock.method(TagManager, "getTags", () => ({ key: { uuid, name: "Benign quoted identifier", icon: "",
        backgroundColor: "#123456", textColor: "#ffffff" } }));
    const section = document.createElement("section");
    const selected = new Set();
    section.innerHTML = SmartPlaylistInjector._buildSectionHTML(selected);
    SmartPlaylistInjector._attachListeners(section, {}, {}, selected);
    assert.equal(section.querySelector("[data-at-injected], [data-at-marker]"), null);
    assert.equal(section.querySelectorAll(".at-smart-tag").length, 1);
    const button = section.querySelector(".at-smart-tag");
    assert.equal(button.dataset.uuid, uuid);
    assert.equal(button.tagName, "BUTTON");
    assert.equal(button.type, "button");
    button.click();
    assert.deepEqual([...selected], [uuid]);
    assert.equal(button.getAttribute("aria-pressed"), "true");
    button.click();
    assert.equal(selected.size, 0);
    assert.equal(button.getAttribute("aria-pressed"), "false");
});
