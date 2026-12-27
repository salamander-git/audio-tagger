import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { randomUUID } from "node:crypto";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "http://localhost" });
for (const key of ["window", "document", "HTMLElement", "Element", "Node", "CustomEvent", "Event", "MouseEvent"]) {
    globalThis[key] = key === "window" ? dom.window : dom.window[key];
}
Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);

const callbacks = new Map();
globalThis.Hooks = {
    on(name, fn) { if (!callbacks.has(name)) callbacks.set(name, []); callbacks.get(name).push(fn); },
    once(name, fn) { this.on(name, fn); },
    callAll(name, ...args) { for (const fn of callbacks.get(name) || []) fn(...args); }
};
const { TagManager } = await import("../scripts/core/TagManager.js");
const { TagEditorDialog } = await import("../scripts/ui/TagEditorDialog.js");
const { normalizeHierarchy } = await import("../scripts/core/TagLayout.js");
const { palettePlacements } = await import("../scripts/core/PaletteLayout.js");
const { PaletteRenderer } = await import("../scripts/ui/PaletteRenderer.js");
const { TagAutocomplete } = await import("../scripts/ui/TagAutocomplete.js");
const { TagWizard } = await import("../scripts/features/TagWizard.js");
const { TagAssignmentManager } = await import("../scripts/features/TagAssignmentManager.js");
const { DirectoryTagRenderer } = await import("../scripts/ui/DirectoryTagRenderer.js");
const { SearchIntegration } = await import("../scripts/features/SearchIntegration.js");
const { AudioPlaybackManager } = await import("../scripts/features/AudioPlaybackManager.js");
const { WorldCoordinator } = await import("../scripts/core/WorldCoordinator.js");
const { FoundryCompat } = await import("../scripts/core/FoundryCompat.js");
const { SmartPlaylistInjector } = await import("../scripts/features/SmartPlaylistInjector.js");
const { default: Sortable } = await import("../scripts/vendor/sortable.complete.esm.js");
await import("../scripts/main.js");

let settings, registrations, writes, docs, notifications, apps;
class Collection extends Map {
    [Symbol.iterator]() { return this.values(); }
}
function tag(uuid, extra = {}) {
    return { uuid, name: uuid, order: 0, backgroundColor: "#808080", textColor: "#ffffff", ...extra };
}
function seed(tags, hierarchy = {}) {
    settings.set("tagState", {});
    settings.set("tags", Object.fromEntries(tags.map(t => [t.uuid, t])));
    settings.set("tagHierarchy", hierarchy);
    TagManager._invalidateCache();
}
function applyPlaylistChanges(playlist, changes) {
    for (const update of changes.sounds || []) Object.assign(playlist.sounds.get(update._id), update);
    if ("playing" in changes) playlist.playing = changes.playing;
}
function makeDoc(uuid, assignments = [], parent = null) {
    const doc = {
        uuid, id: uuid.split(".").at(-1), name: uuid, parent,
        documentName: parent ? "PlaylistSound" : "Playlist",
        flags: { "assigned-tags": structuredClone(assignments) }, updates: [],
        getFlag(_module, key) { return this.flags[key]; },
        async update(changes) {
            this.updates.push(structuredClone(changes));
            for (const [key, value] of Object.entries(changes)) {
                if (key === "sounds" && !parent) { applyPlaylistChanges(this, { sounds: value }); continue; }
                if (key.startsWith("flags.audio-tagger.")) {
                    const flag = key.slice("flags.audio-tagger.".length);
                    if (flag.startsWith("-=")) delete this.flags[flag.slice(2)];
                    else this.flags[flag] = structuredClone(value);
                } else this[key] = value;
            }
            Hooks.callAll("update" + this.documentName, this, changes);
            return this;
        }
    };
    if (!parent) {
        doc.sounds = new Collection();
        doc.channel = "music";
        doc.mode = 0;
        // Foundry's Playlist.playSound behavior for sequential and simultaneous modes.
        doc.playSound = sound => doc.update({ playing: true, sounds: [0, 1].includes(doc.mode)
            ? [...doc.sounds].map(s => ({ _id: s.id, playing: s === sound, pausedTime: s === sound ? s.pausedTime : null }))
            : [{ _id: sound.id, playing: true }] });
        game.playlists.set(doc.id, doc);
    } else {
        doc.path = `audio/${doc.id}.ogg`; doc.channel = "";
        doc.pausedTime = null; parent.sounds.set(doc.id, doc);
    }
    docs.set(uuid, doc);
    return doc;
}
function directory(markup = "") {
    const element = document.createElement("section");
    element.innerHTML = `<input name="search"><div class="global-volume"></div>${markup}`;
    document.body.append(element);
    const app = { element };
    apps.push(app);
    return app;
}
function render(app) { Hooks.callAll("renderPlaylistDirectory", app, app.element); }
function playlistMarkup(playlist, sound) {
    return `<div class="playlist" data-entry-id="${playlist.id}"><header class="playlist-header">Playlist</header>
      ${sound ? `<div class="sound" data-sound-id="${sound.id}"><header>Sound</header></div>` : ""}</div>`;
}

beforeEach(async () => {
    await TagManager._writes.catch(() => {});
    await TagManager._preferenceWrites.catch(() => {});
    settings = new Map(); registrations = new Map(); writes = []; docs = new Map(); notifications = []; apps = [];
    document.body.replaceChildren();
    globalThis.ui = { notifications: {
        info: (...args) => notifications.push(args), warn: (...args) => notifications.push(args),
        error: (...args) => notifications.push(args), remove() {}
    }};
    globalThis.foundry = {
        utils: { deepClone: structuredClone, randomID: () => randomUUID(),
            escapeHTML: value => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;") },
        applications: { api: { ApplicationV2: class {} }, sidebar: { tabs: {} }, ux: {} }
    };
    globalThis.game = {
        time: { get serverTime() { return Date.now(); } },
        user: { isGM: true, id: "gm" }, users: { activeGM: { id: "gm" } },
        i18n: { localize: key => key, format: key => key },
        playlists: new Collection(),
        settings: {
            register(_module, key, config) { registrations.set(key, config); settings.set(key, structuredClone(config.default)); },
            registerMenu() {},
            get(_module, key) { return settings.get(key); },
            async set(_module, key, value) {
                writes.push({ key, value: structuredClone(value) });
                settings.set(key, structuredClone(value));
                registrations.get(key)?.onChange?.(value);
                return value;
            }
        }
    };
    globalThis.fromUuidSync = uuid => docs.get(uuid);
    // Foundry applies every source in a document batch before running hooks or
    // rendering the collection. Model that boundary, rather than separate stops.
    game.playlists.documentClass = { async updateDocuments(updates, options) {
        const playlists = updates.map(update => game.playlists.get(update._id));
        for (let i = 0; i < updates.length; i++) {
            playlists[i].updates.push(structuredClone(updates[i]));
            applyPlaylistChanges(playlists[i], updates[i]);
        }
        for (let i = 0; i < updates.length; i++) Hooks.callAll("updatePlaylist", playlists[i], updates[i], options);
        return playlists;
    }};
    TagManager._settingsRegistered = false;
    TagManager._renderPending = false;
    TagManager._invalidateCache();
    TagManager.registerSettings();
    settings.set("enableNotifications", false);
    TagAssignmentManager.invalidateIndex();
    TagAssignmentManager._documentWrites.clear();
    TagWizard.isActive = false;
    TagWizard.isSaving = false;
    TagWizard.drafts.clear();
    AudioPlaybackManager._currentSound = null;
    AudioPlaybackManager.syncCoordinator = null;
    PaletteRenderer._activePlaybackMode = null;
});
afterEach(async () => {
    await TagManager._writes.catch(() => {});
    await Promise.allSettled([...TagAssignmentManager._documentWrites.values()]);
    for (const app of apps) Hooks.callAll("closePlaylistDirectory", app);
    for (const ac of TagWizard.autocompletes.values()) ac.destroy();
    TagWizard.autocompletes.clear();
    TagWizard.roots.clear();
    TagWizard.viewStates.clear();
    await new Promise(resolve => setTimeout(resolve, 0));
});

test("wizard search reset is a separate client setting, disabled by default", () => {
    const config = registrations.get("clearWizardSearch");
    assert.equal(config.scope, "client");
    assert.equal(config.config, true);
    assert.equal(config.default, false);
});

test("new tags retain folder type; concurrent tag creation preserves both records", async () => {
    seed([]);
    await Promise.all([TagManager.createTag({ uuid: "F", name: "Folder", isFolder: true }),
        TagManager.createTag({ uuid: "A", name: "A" })]);
    assert.equal(TagManager.getTag("F").isFolder, true);
    assert.deepEqual(Object.keys(TagManager.getTags()), ["F", "A"]);
});

test("deleting a folder promotes children in order without deleting assignments", async () => {
    seed([tag("F", { isFolder: true }), tag("C", { order: 2 }), tag("A", { order: 1 })], { C: "F" });
    const doc = makeDoc("Playlist.p", [{ uuid: "C" }]);
    await TagManager.deleteTag("F");
    assert.deepEqual(TagManager.getTagHierarchy(), {});
    assert.deepEqual(TagManager.getSortedTags().map(t => t.uuid), ["C", "A"]);
    assert.deepEqual(doc.flags["assigned-tags"], [{ uuid: "C" }]);
});

test("turning a nested folder into a tag releases children to its parent", async () => {
    seed([tag("P", { isFolder: true }), tag("F", { isFolder: true }), tag("C"), tag("D")],
        { F: "P", C: "F", D: "P" });
    await TagManager.updateTag("F", { isFolder: false });
    assert.deepEqual(TagManager.getTagHierarchy(), { F: "P", C: "P", D: "P" });
    assert.deepEqual(TagManager.getTagChildren("P"), ["F", "C", "D"]);
});

test("folder conversion preserves its position even with non-contiguous sibling orders", async () => {
    seed([tag("P", { isFolder: true }), tag("F", { isFolder: true, siblingOrder: 10 }),
        tag("C", { siblingOrder: 7 }), tag("D", { siblingOrder: 0 })],
        { F: "P", C: "F", D: "P" });
    await TagManager.updateTag("F", { isFolder: false });
    assert.deepEqual(TagManager.getTagChildren("P"), ["D", "F", "C"]);
});

test("invalid parents and cycles leave all tags reachable", () => {
    const tags = { A: tag("A", { isFolder: true }), B: tag("B", { isFolder: true }), C: tag("C") };
    assert.deepEqual(normalizeHierarchy({ A: "B", B: "A", C: "missing" }, tags), {});
});

test("brightness cache follows edits and never persists computed values", async () => {
    seed([tag("A", { backgroundColor: "#ffffff", _brightness: 255 }), tag("B")]);
    assert.equal(TagManager.getSortedTags("color-brightness-dark")[0].uuid, "B");
    await TagManager.updateTag("A", { backgroundColor: "#000000" });
    assert.equal(TagManager.getSortedTags("color-brightness-dark")[0].uuid, "A");
    assert.ok(Object.values(settings.get("tagState").tags).every(t => !("_brightness" in t)));
});

test("default tags use one tag write", async () => {
    seed([]);
    await TagManager.initializeDefaultTags();
    assert.equal(writes.filter(w => w.key === "tagState").length, 1);
    assert.equal(Object.keys(TagManager.getTags()).length, 31);
});

test("sort mode changes destroy old nested Sortables and initialize replacements", async () => {
    seed([tag("F", { isFolder: true }), tag("C")], { C: "F" });
    const app = directory(); render(app);
    const view = PaletteRenderer.instances.get(app);
    const old = [...view._sortables];
    const oldChild = view._elements.list.querySelector(".at-folder-children");
    await view._cycleSortMode();
    assert.equal(view._sortables.size, 2);
    assert.ok(old.every(sortable => sortable.el === null));
    const child = view._elements.list.querySelector(".at-folder-children");
    assert.notEqual(child, oldChild);
    assert.ok(Sortable.get(child));
    assert.equal(Sortable.get(child).option("forceFallback"), true);
});

test("Foundry partial renders preserve existing Sortables; full replacement cleans them", () => {
    seed([tag("A")]);
    const app = directory(); render(app);
    const view = PaletteRenderer.instances.get(app);
    const first = [...view._sortables][0];
    render(app);
    assert.equal([...view._sortables][0], first);
    app.element.innerHTML = '<div class="global-volume"></div>';
    render(app);
    assert.equal(first.el, null);
    assert.equal(view._sortables.size, 1);
});

test("sidebar and popout retain independent palettes and refuse cross-view moves", () => {
    seed([tag("A")]);
    const a = directory(), b = directory(); render(a); render(b);
    const va = PaletteRenderer.instances.get(a), vb = PaletteRenderer.instances.get(b);
    assert.notEqual(va._elements.list, vb._elements.list);
    const sa = [...va._sortables][0], sb = [...vb._sortables][0];
    assert.equal(sb.option("group").checkPut(sb, sa, va._elements.list.firstElementChild), false);
    Hooks.callAll("closePlaylistDirectory", a);
    assert.equal(sa.el, null);
    assert.ok(sb.el.isConnected);
});

test("unchanged drag performs no world setting writes", async () => {
    seed([tag("A")]);
    const app = directory(); render(app);
    const view = PaletteRenderer.instances.get(app), sortable = [...view._sortables][0];
    const list = view._elements.list;
    sortable.option("onStart")({ item: list.firstElementChild, from: list });
    await sortable.option("onEnd")({ item: list.firstElementChild, from: list, to: list });
    assert.equal(writes.length, 0);
    assert.equal(view._dragContext, null);
    assert.equal(view._containerSizes.size, 0);
});

test("right-zone insertion excludes the dragged item from index calculation", () => {
    seed([tag("F", { isFolder: true }), tag("A"), tag("B")]);
    const app = directory(); render(app);
    const view = PaletteRenderer.instances.get(app), list = view._elements.list;
    const folder = list.querySelector('[data-uuid="F"]'), item = list.querySelector('[data-uuid="A"]');
    list.prepend(item);
    folder.getBoundingClientRect = () => ({ left: 10, right: 100, top: 10, bottom: 100 });
    view._dragContext = { fromFolder: folder, lastMousePos: { x: 150, y: 50 } };
    view._applySpatialZonePosition({ item });
    assert.deepEqual([...list.children].map(el => el.dataset.uuid), ["F", "A", "B"]);
    view._cleanupDrag();
});

test("explicit nested ordering survives serialization of hierarchy with different key order", async () => {
    seed([tag("F", { isFolder: true }), tag("A"), tag("B")], { A: "F", B: "F" });
    await TagManager.saveLayout({ hierarchy: { B: "F", A: "F" }, groups: { "": ["F"], F: ["B", "A"] } });
    settings.set("tagHierarchy", { A: "F", B: "F" });
    TagManager._invalidateCache();
    assert.deepEqual(TagManager.getTagChildren("F"), ["B", "A"]);
});

test("layout refuses a stale drag snapshot without overwriting newer tags", async () => {
    seed([tag("A")]);
    const revision = TagManager.revision;
    await TagManager.createTag({ uuid: "B", name: "B" });
    writes.length = 0;
    await assert.rejects(TagManager.saveLayout({ hierarchy: {}, groups: { "": ["A"] } }, revision));
    assert.equal(writes.length, 0);
    assert.ok(TagManager.getTag("B"));
});

test("assignment batch uses one update and preserves untouched assignment metadata", async () => {
    seed([tag("A"), tag("B"), tag("C")]);
    const existing = { uuid: "A", assignedAt: 123, snapshot: { name: "Old A" } };
    const doc = makeDoc("Playlist.p", [existing]);
    await TagAssignmentManager.applySelection(doc, ["A", "B", "C"], ["A"]);
    assert.equal(doc.updates.length, 1);
    assert.deepEqual(doc.flags["assigned-tags"][0], existing);
    assert.equal(doc.flags.search, "a b c");
});

test("assignment deltas preserve concurrent remote additions and serialize local edits", async () => {
    seed([tag("A"), tag("B"), tag("C"), tag("D")]);
    const doc = makeDoc("Playlist.p", [{ uuid: "A" }, { uuid: "C" }]);
    await Promise.all([
        TagAssignmentManager.applySelection(doc, ["B"], ["A"]),
        TagAssignmentManager.assignTag(doc, "D")
    ]);
    assert.deepEqual(doc.flags["assigned-tags"].map(a => a.uuid), ["C", "B", "D"]);
});

test("recovery and external update hooks invalidate an already-built index", async () => {
    seed([tag("A")]);
    TagAssignmentManager.rebuildIndex();
    const doc = makeDoc("Playlist.p", [{ uuid: "A" }]);
    await TagAssignmentManager.recoverTags(doc);
    assert.deepEqual(TagAssignmentManager.getDocumentsWithTag("A"), [doc]);
    await doc.update({ "flags.audio-tagger.-=assigned-tags": null });
    assert.deepEqual(TagAssignmentManager.getDocumentsWithTag("A"), []);
});

function autocomplete() {
    seed([tag("B", { name: "Battle" }), tag("F", { name: "Forest" })]);
    const doc = makeDoc("Playlist.p");
    const app = directory(playlistMarkup(doc));
    const header = app.element.querySelector("header");
    const button = document.createElement("i"); header.append(button);
    const ac = new TagAutocomplete(doc, button);
    return { ac, doc, app };
}

test("autocomplete is lazy; disabled reset preserves query after selection", () => {
    const { ac } = autocomplete();
    assert.equal(document.querySelector(".at-ac-dropdown"), null);
    ac._openDropdown();
    ac.searchInput.value = ac.searchQuery = "Ba";
    ac._renderOptions();
    ac.optionsContainer.firstElementChild.click();
    assert.equal(ac.searchInput.value, "Ba");
    assert.equal(ac.searchQuery, "Ba");
    assert.equal(ac.isOpen, true);
    ac.destroy();
});

test("enabled reset clears query, cancels debounce, restores all options and focus", async () => {
    const { ac, doc } = autocomplete();
    settings.set("clearWizardSearch", true);
    ac._openDropdown();
    ac.searchInput.value = "Ba";
    ac.searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    ac._renderOptions();
    ac.optionsContainer.firstElementChild.click();
    assert.equal(ac.searchInput.value, "");
    assert.equal(ac.searchQuery, "");
    assert.equal(ac.optionsContainer.children.length, 2);
    assert.equal(document.activeElement, ac.searchInput);
    assert.equal(ac.isOpen, true);
    assert.equal(doc.updates.length, 0);
    await new Promise(resolve => setTimeout(resolve, 170));
    assert.equal(ac.searchQuery, "");
    ac.searchInput.value = ac.searchQuery = "Ba";
    ac._toggleTag("B"); // Removal via a chip must not clear the query.
    assert.equal(ac.searchQuery, "Ba");
    ac.destroy();
    assert.equal(TagAutocomplete._outsideRegistries.has(document), false);
});

test("reopening and restoring a dropdown render the same query shown in its input", () => {
    const { ac } = autocomplete();
    ac.restoreViewState({ isOpen: true, searchQuery: "Ba", focused: false });
    assert.equal(ac.searchInput.value, "Ba");
    assert.equal(ac.optionsContainer.children.length, 1);
    ac._closeDropdown(); ac._openDropdown();
    assert.equal(ac.searchInput.value, "");
    assert.equal(ac.optionsContainer.children.length, 2);
    ac.destroy();
});

test("wizard saves drafts for rows removed by a Foundry render", async () => {
    seed([tag("A")]);
    const playlist = makeDoc("Playlist.p"), sound = makeDoc("Playlist.p.PlaylistSound.s", [], playlist);
    const app = directory(playlistMarkup(playlist, sound)); render(app);
    TagWizard.activate();
    const ac = [...TagWizard.autocompletes.values()].find(a => a.document === sound);
    ac._toggleTag("A");
    app.element.querySelector(".sound").remove();
    render(app);
    await TagWizard.deactivate();
    assert.deepEqual(sound.flags["assigned-tags"].map(a => a.uuid), ["A"]);
    assert.equal(sound.updates.length, 1);
    assert.equal(TagWizard.isActive, false);
});

test("wizard partial render does not duplicate plus buttons or lose a search", () => {
    seed([tag("A")]);
    const playlist = makeDoc("Playlist.p");
    const app = directory(playlistMarkup(playlist)); render(app);
    TagWizard.activate();
    const ac = [...TagWizard.autocompletes.values()][0];
    ac.restoreViewState({ isOpen: true, searchQuery: "A", focused: true });
    render(app); render(app);
    assert.equal(app.element.querySelectorAll(".at-header-add-btn").length, 1);
    assert.equal([...TagWizard.autocompletes.values()][0], ac);
    assert.equal(ac.searchInput.value, "A");
});

test("playlist rendering never edits a descendant sound's tag container", () => {
    seed([tag("A")]);
    const playlist = makeDoc("Playlist.p");
    const sound = makeDoc("Playlist.p.PlaylistSound.s", [{ uuid: "A" }], playlist);
    const app = directory(playlistMarkup(playlist, sound));
    DirectoryTagRenderer.render(app.element);
    const container = app.element.querySelector(".sound .audio-tagger-assigned-tags");
    DirectoryTagRenderer.render(app.element);
    assert.equal(container.isConnected, true);
    assert.equal(container.children.length, 1);
    assert.equal(app.element.querySelector(".playlist > .audio-tagger-assigned-tags"), null);
});

test("search cache retains AND/partial matching and follows renamed tags", async () => {
    seed([tag("A", { name: "Battle" })]);
    const doc = makeDoc("Playlist.p", [{ uuid: "A" }]);
    doc.name = "Forest drums";
    const clean = s => s.toLowerCase();
    assert.equal(SearchIntegration._documentMatchesAllTerms(doc, ["for", "ba"], clean), true);
    assert.equal(SearchIntegration._documentMatchesAllTerms(doc, ["ocean", "ba"], clean), false);
    await TagManager.updateTag("A", { name: "Calm" });
    assert.equal(SearchIntegration._documentMatchesAllTerms(doc, ["ba"], clean), false);
});

test("rapid playback requests launch only the latest pending sound", async () => {
    const playlist = makeDoc("Playlist.p");
    const a = makeDoc("Playlist.p.PlaylistSound.A", [], playlist), b = makeDoc("Playlist.p.PlaylistSound.B", [], playlist);
    await Promise.all([AudioPlaybackManager.playSound(a), AudioPlaybackManager.playSound(b)]);
    assert.equal(a.playing, false); assert.equal(b.playing, true);
    assert.equal(playlist.updates.length, 1);
});

test("tag assignments invalidate only the affected document's search normalization", () => {
    seed([tag("A", { name: "Battle" })]);
    const first = makeDoc("Playlist.first", [{ uuid: "A" }]), second = makeDoc("Playlist.second", [{ uuid: "A" }]);
    first.name = "First"; second.name = "Second";
    let reads = 0; const clean = value => { reads++; return value.toLowerCase(); };
    for (const doc of [first, second]) assert.equal(SearchIntegration._documentMatchesAllTerms(doc, ["battle"], clean), true);
    reads = 0;
    first.flags["assigned-tags"] = [];
    TagAssignmentManager.invalidateIndex(); SearchIntegration.invalidateDocument(first);
    assert.equal(SearchIntegration._documentMatchesAllTerms(first, ["battle"], clean), false);
    assert.equal(SearchIntegration._documentMatchesAllTerms(second, ["battle"], clean), true);
    assert.equal(reads, 1, "Unchanged documents must keep their normalized names and tag names");
});

test("tag playback replaces every active sound in one native playlist batch without an empty state", async t => {
    const first = makeDoc("Playlist.first"), second = makeDoc("Playlist.second"), idle = makeDoc("Playlist.idle");
    const a = makeDoc("Playlist.first.PlaylistSound.a", [], first);
    const b = makeDoc("Playlist.second.PlaylistSound.b", [], second);
    a.playing = b.playing = true;
    first.playing = false; second.playing = true;
    for (const playlist of [first, second, idle]) playlist.stopAll = () => { throw new Error("Must not stop in a separate operation"); };
    const target = makeDoc("Playlist.idle.PlaylistSound.target", [], idle);
    const batch = game.playlists.documentClass.updateDocuments;
    let calls = 0;
    t.mock.method(game.playlists.documentClass, "updateDocuments", async (updates, options) => {
        calls++;
        assert.equal(updates.length, 3);
        assert.equal(options, undefined);
        return batch(updates, options);
    });
    const call = Hooks.callAll, observed = [];
    t.mock.method(Hooks, "callAll", (name, ...args) => {
        if (name === "updatePlaylist") observed.push([...game.playlists].flatMap(p => [...p.sounds].filter(s => s.playing).map(s => s.uuid)));
        call(name, ...args);
    });
    assert.equal(AudioPlaybackManager._currentSound, null);
    await AudioPlaybackManager.playSound(target);
    assert.equal(calls, 1);
    assert.deepEqual(observed, [[target.uuid], [target.uuid], [target.uuid]]);
    assert.equal(a.playing, false);
    assert.equal(b.playing, false);
    assert.equal(target.playing, true);
});

test("failed native batch leaves previous audio playing without a separate stop", async () => {
    const other = makeDoc("Playlist.other"); other.playing = true;
    const playlist = makeDoc("Playlist.p");
    const previous = makeDoc("Playlist.p.PlaylistSound.previous", [], playlist); previous.playing = true;
    playlist.playing = true;
    game.playlists.documentClass.updateDocuments = async () => { throw new Error("Disconnected"); };
    const target = makeDoc("Playlist.p.PlaylistSound.target", [], playlist);
    await assert.rejects(AudioPlaybackManager.playSound(target), /Disconnected/);
    assert.equal(target.updates.length, 0);
    assert.equal(previous.playing, true); assert.equal(playlist.playing, true);
});

test("Escape cancels a drag and restores saved order without a write", () => {
    seed([tag("A"), tag("B", { order: 1 })]);
    const app = directory(); render(app);
    const view = PaletteRenderer.instances.get(app), sortable = [...view._sortables][0];
    const list = view._elements.list, item = list.firstElementChild;
    sortable.option("onStart")({ item, from: list });
    list.append(item);
    document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape" }));
    assert.deepEqual([...view._elements.list.children].map(el => el.dataset.uuid), ["A", "B"]);
    assert.equal(writes.length, 0);
    assert.equal(view._dragContext, null);
    assert.equal(view._containerSizes.size, 0);
});

test("a Foundry full render cancels an active drag without saving detached DOM", async () => {
    seed([tag("A"), tag("B", { order: 1 })]);
    const app = directory(); render(app);
    const view = PaletteRenderer.instances.get(app), sortable = [...view._sortables][0];
    const oldList = view._elements.list, item = oldList.firstElementChild;
    const end = sortable.option("onEnd");
    sortable.option("onStart")({ item, from: oldList });
    oldList.append(item);
    app.element.innerHTML = '<div class="global-volume"></div>';
    render(app);
    await end({ item, from: oldList });
    assert.equal(writes.length, 0);
    assert.deepEqual([...view._elements.list.children].map(el => el.dataset.uuid), ["A", "B"]);
});

test("Foundry can replace the DOM during an in-flight drag save", async () => {
    seed([tag("A"), tag("B", { order: 1 })]);
    const app = directory(); render(app);
    const view = PaletteRenderer.instances.get(app), sortable = [...view._sortables][0];
    const list = view._elements.list, item = list.firstElementChild;
    const originalSet = game.settings.set;
    let release, started;
    const began = new Promise(resolve => { started = resolve; });
    game.settings.set = async (...args) => {
        started();
        await new Promise(resolve => { release = resolve; });
        return originalSet(...args);
    };
    sortable.option("onStart")({ item, from: list });
    list.append(item);
    const saving = sortable.option("onEnd")({ item, from: list });
    await began;
    app.element.innerHTML = '<div class="global-volume"></div>';
    render(app);
    assert.ok(app.element.querySelector("#audio-tagger-palette"));
    release();
    await saving;
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(view._isSaving, false);
    assert.deepEqual([...view._elements.list.children].map(el => el.dataset.uuid), ["B", "A"]);
});

test("failed drag save cleans up and restores the persisted layout", async t => {
    seed([tag("A"), tag("B", { order: 1 })]);
    const app = directory(); render(app);
    const view = PaletteRenderer.instances.get(app), sortable = [...view._sortables][0];
    const list = view._elements.list, item = list.firstElementChild;
    t.mock.method(console, "error", () => {});
    game.settings.set = async () => { throw new Error("Disconnected"); };
    sortable.option("onStart")({ item, from: list });
    list.append(item);
    await sortable.option("onEnd")({ item, from: list });
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual([...view._elements.list.children].map(el => el.dataset.uuid), ["A", "B"]);
    assert.equal(view._isSaving, false);
    assert.equal(view._dragController, null);
    assert.equal(view._containerSizes.size, 0);
    assert.equal(notifications.length, 1);
});

test("failed Wizard writes retain drafts, re-enable controls and can be retried", async t => {
    seed([tag("A")]);
    const playlist = makeDoc("Playlist.p");
    const app = directory(playlistMarkup(playlist)); render(app);
    TagWizard.activate();
    [...TagWizard.autocompletes.values()][0]._toggleTag("A");
    const update = playlist.update.bind(playlist);
    playlist.update = async () => { throw new Error("Disconnected"); };
    t.mock.method(console, "error", () => {});
    await TagWizard.deactivate();
    assert.equal(TagWizard.isActive, true);
    assert.equal(TagWizard.isSaving, false);
    assert.equal(TagWizard.drafts.get(playlist.uuid).selectedUuids.has("A"), true);
    playlist.update = update;
    await TagWizard.deactivate();
    assert.equal(TagWizard.isActive, false);
    assert.deepEqual(playlist.flags["assigned-tags"].map(a => a.uuid), ["A"]);
});

test("top and bottom spatial drops choose the row neighboring the source folder", () => {
    const view = new PaletteRenderer();
    const item = (top, folder = false) => ({
        classList: { contains: () => folder },
        getBoundingClientRect: () => ({ left: 10, right: 30, top })
    });
    const folder = item(100, true);
    const items = [item(0), item(80), folder, item(160), item(200)];
    assert.equal(view._findBestHorizontalPosition(10, items, 2, "before", folder), 1);
    assert.equal(view._findBestHorizontalPosition(30, items, 3, "after", folder), 4);
});

test("search extension uses the calling directory and retains native name hits", () => {
    seed([tag("A", { name: "Battle" })]);
    const playlist = makeDoc("Playlist.p", [{ uuid: "A" }]);
    class Directory {
        _matchSearchEntries(_query, entries) { entries.add("native-hit"); }
    }
    foundry.applications.sidebar.tabs.PlaylistDirectory = Directory;
    SearchIntegration._patchSearch();
    const first = directory(), second = directory();
    first.element.querySelector("input").value = "Ocean";
    second.element.querySelector("input").value = "Ba";
    const view = new Directory();
    view.element = second.element;
    view.collection = game.playlists;
    const entries = new Set();
    view._matchSearchEntries(/ba/i, entries, new Set(), new Set(), {});
    assert.equal(entries.has("native-hit"), true);
    assert.equal(entries.has(playlist.id), true);
});

test("Smart Playlist selections belong to their own config application", () => {
    seed([tag("A"), tag("B")]);
    const first = directory('<div class="form-group slim"></div>');
    const second = directory('<div class="form-group slim"></div>');
    first.document = makeDoc("Playlist.one");
    second.document = makeDoc("Playlist.two");
    SmartPlaylistInjector._injectUI(first, first.element);
    first.element.querySelector('[data-uuid="A"]').click();
    SmartPlaylistInjector._injectUI(second, second.element);
    second.element.querySelector('[data-uuid="B"]').click();
    assert.deepEqual([...SmartPlaylistInjector._selections.get(first)], ["A"]);
    assert.deepEqual([...SmartPlaylistInjector._selections.get(second)], ["B"]);
});

test("module refresh preserves native controls, input focus and document drag events", async () => {
    seed([tag("A")]);
    const playlist = makeDoc("Playlist.p");
    const app = directory(playlistMarkup(playlist));
    const nativeButton = document.createElement("button");
    nativeButton.textContent = "Native play";
    app.element.querySelector(".playlist-header").append(nativeButton);
    let clicks = 0, drags = 0, renders = 0;
    nativeButton.addEventListener("click", () => clicks++);
    app.element.addEventListener("dragstart", () => drags++);
    app.render = () => renders++;
    render(app);
    const input = app.element.querySelector("input");
    input.focus();
    input.value = "Ba";
    await TagManager.updateTag("A", { name: "Battle" });
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(nativeButton.isConnected, true);
    assert.equal(document.activeElement, input);
    assert.equal(input.value, "Ba");
    nativeButton.click();
    nativeButton.dispatchEvent(new Event("dragstart", { bubbles: true }));
    assert.equal(clicks, 1);
    assert.equal(drags, 1);
    assert.equal(renders, 0);
});

test("repeated palette rebuilds release every replaced Sortable", () => {
    seed([tag("F", { isFolder: true }), tag("A")], { A: "F" });
    const app = directory(); render(app);
    const view = PaletteRenderer.instances.get(app), retired = [];
    for (let i = 0; i < 20; i++) {
        retired.push(...view._sortables);
        view._renderTags();
        assert.equal(view._sortables.size, 2);
    }
    assert.ok(retired.every(sortable => sortable.el === null));
    assert.equal(app.element.querySelectorAll("#audio-tagger-palette").length, 1);
});

test("hierarchy playback retains playlist inheritance and full ancestor matching", () => {
    seed([tag("F", { isFolder: true }), tag("A"), tag("B")], { A: "F" });
    const playlist = makeDoc("Playlist.p", [{ uuid: "F" }]);
    const matches = makeDoc("Playlist.p.PlaylistSound.one", [{ uuid: "A" }], playlist);
    makeDoc("Playlist.p.PlaylistSound.two", [{ uuid: "B" }], playlist);
    const other = makeDoc("Playlist.other");
    makeDoc("Playlist.other.PlaylistSound.three", [{ uuid: "A" }], other);
    assert.deepEqual(AudioPlaybackManager.getSoundsMatchingTagHierarchy("A"), [matches]);
});

test("first and last selection stop at the respective native-ordered match", async t => {
    seed([tag("A")]);
    const playlist = makeDoc("Playlist.p");
    const sounds = Array.from({ length: 100 }, (_, index) => makeDoc(`Playlist.p.PlaylistSound.s${index}`, [{ uuid: "A" }], playlist));
    const visited = [];
    const original = TagAssignmentManager.getAssignedTags.bind(TagAssignmentManager);
    t.mock.method(TagAssignmentManager, "getAssignedTags", doc => { if (doc.parent) visited.push(doc.id); return original(doc); });
    let chosen;
    t.mock.method(AudioPlaybackManager, "playSound", sound => { chosen = sound; });
    await AudioPlaybackManager.playByMode("A", "first");
    assert.equal(chosen, sounds[0]); assert.deepEqual(visited, [sounds[0].id]);
    visited.length = 0;
    await AudioPlaybackManager.playByMode("A", "last");
    assert.equal(chosen, sounds.at(-1)); assert.deepEqual(visited, [sounds.at(-1).id]);
    t.mock.method(Math, "random", () => .5);
    await AudioPlaybackManager.playByMode("A", "random");
    assert.equal(chosen, sounds[50]);
});

test("playlist-inherited playback tags avoid reading redundant sound assignments", t => {
    seed([tag("A")]);
    const playlist = makeDoc("Playlist.p", [{ uuid: "A" }]);
    const sound = makeDoc("Playlist.p.PlaylistSound.a", [], playlist);
    const original = TagAssignmentManager.getAssignedTags.bind(TagAssignmentManager);
    t.mock.method(TagAssignmentManager, "getAssignedTags", doc => {
        assert.equal(doc, playlist); return original(doc);
    });
    assert.deepEqual(AudioPlaybackManager.getSoundsMatchingTagHierarchy("A"), [sound]);
});

test("Smart Playlist inclusive/exclusive matching keeps its existing direct-tag semantics", () => {
    seed([tag("A"), tag("B")]);
    const playlist = makeDoc("Playlist.p", [{ uuid: "B" }]);
    const exact = makeDoc("Playlist.p.PlaylistSound.one", [{ uuid: "A" }], playlist);
    const both = makeDoc("Playlist.p.PlaylistSound.two", [{ uuid: "A" }, { uuid: "B" }], playlist);
    assert.deepEqual(SmartPlaylistInjector._findMatchingSounds(["A"], false), [exact, both]);
    assert.deepEqual(SmartPlaylistInjector._findMatchingSounds(["A"], true), [exact]);
});

test("shared Wizard drafts survive closing one directory view", async () => {
    seed([tag("A")]);
    const playlist = makeDoc("Playlist.p");
    const first = directory(playlistMarkup(playlist)), second = directory(playlistMarkup(playlist));
    render(first); render(second); TagWizard.activate();
    const ac = [...TagWizard.autocompletes.values()][0];
    ac._toggleTag("A");
    assert.equal(second.element.querySelectorAll(".at-pending-tag").length, 1);
    Hooks.callAll("closePlaylistDirectory", first);
    await TagWizard.deactivate();
    assert.deepEqual(playlist.flags["assigned-tags"].map(a => a.uuid), ["A"]);
    assert.equal(playlist.updates.length, 1);
});

test("one tag can appear in several folders without duplicating assignments or records", async () => {
    seed([tag("F", { isFolder: true }), tag("G", { isFolder: true }), tag("A")], { A: "F" });
    const doc = makeDoc("Playlist.p", [{ uuid: "A" }]);
    await TagManager.setTagFolders("A", ["F", "G", "G"]);
    assert.deepEqual(TagManager.getTagFolders("A"), ["F", "G"]);
    assert.equal(Object.keys(TagManager.getTags()).length, 3);
    const app = directory(); render(app);
    assert.equal(app.element.querySelectorAll('[data-uuid="A"]').length, 2);
    await TagManager.updateTag("A", { name: "Renamed" });
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.ok([...app.element.querySelectorAll('[data-uuid="A"] .at-tag-name')].every(el => el.textContent === "Renamed"));
    assert.deepEqual(doc.flags["assigned-tags"].map(assignment => assignment.uuid), ["A"]);
});

test("removing a folder appearance preserves the shared tag and promotes a surviving parent", async () => {
    seed([tag("F", { isFolder: true }), tag("G", { isFolder: true }), tag("A")], { A: "F" });
    await TagManager.setTagFolders("A", ["F", "G"]);
    await TagManager.removeTagFromFolder("A", "F");
    assert.equal(TagManager.getTagParent("A"), "G");
    assert.deepEqual(TagManager.getTagChildren("F"), []);
    assert.ok(TagManager.getTag("A"));
    await TagManager.removeTagFromFolder("A", "G");
    assert.equal(TagManager.getTagParent("A"), null);
    assert.deepEqual(TagManager.getTagFolders("A"), []);
});

test("deleting or converting folders removes aliases without losing shared tags", async () => {
    seed([tag("F", { isFolder: true }), tag("G", { isFolder: true }), tag("A")], { A: "F" });
    await TagManager.setTagFolders("A", ["F", "G"]);
    await TagManager.deleteTag("G");
    assert.deepEqual(TagManager.getTagFolders("A"), ["F"]);
    await TagManager.updateTag("F", { isFolder: false });
    assert.deepEqual(TagManager.getTagFolders("A"), []);
    assert.ok(TagManager.getTag("A"));
});

test("folder appearances have independent drag ordering and allow independent copies in the same folder", async () => {
    seed([tag("F", { isFolder: true }), tag("G", { isFolder: true }), tag("A"), tag("B")], { A: "F", B: "F" });
    await TagManager.setTagFolders("A", ["F", "G"]);
    await TagManager.setTagFolders("B", ["F", "G"]);
    const app = directory(); render(app);
    const view = PaletteRenderer.instances.get(app);
    const f = app.element.querySelector('[data-uuid="F"] > .at-folder-children');
    const g = app.element.querySelector('[data-uuid="G"] > .at-folder-children');
    g.prepend(g.lastElementChild);
    await TagManager.saveLayout(view._readLayout());
    assert.deepEqual(TagManager.getTagChildren("F"), ["A", "B"]);
    assert.deepEqual(TagManager.getTagChildren("G"), ["B", "A"]);
    const fg = view._elements.list.querySelector('[data-uuid="F"] > .at-folder-children');
    const gg = view._elements.list.querySelector('[data-uuid="G"] > .at-folder-children');
    assert.equal(Sortable.get(gg).option("group").checkPut(Sortable.get(gg), Sortable.get(fg), fg.firstElementChild), true);
});

test("compact folder preference survives rerenders and keeps its children in the saved layout", async () => {
    seed([tag("F", { isFolder: true }), tag("A")], { A: "F" });
    const app = directory(); render(app);
    const view = PaletteRenderer.instances.get(app);
    const list = view._elements.list;
    list.scrollTop = 80;
    await TagManager.setFolderCompact("F", true);
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.ok(view._elements.list.querySelector(".at-folder-compact"));
    assert.equal(view._elements.list.scrollTop, 80);
    assert.deepEqual(view._readLayout().groups.F, ["A"]);
    assert.equal(view._sortables.size, 2);
    await TagManager.setFolderCompact("F", false);
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(view._sortables.size, 2);
});

test("legacy aliases migrate without writes and only the edited placement becomes a folder", async () => {
    seed([tag("F", { isFolder: true }), tag("G", { isFolder: true }), tag("A"), tag("B")], { A: "F" });
    await TagManager.setTagFolders("A", ["F", "G"], true);
    const before = writes.length;
    const nodes = TagManager.getPalettePlacements();
    assert.equal(writes.length, before);
    const alias = Object.values(nodes).find(node => node.tagUuid === "A" && node.parentId === "G");
    await TagManager.savePaletteTag({ ...TagManager.getTag("A"), isFolder: true }, "A", alias.id);
    const result = TagManager.getPalettePlacements();
    assert.equal(Object.values(result).filter(node => node.tagUuid === "A").length, 3);
    assert.equal(result.A.isFolder, false);
    assert.equal(result[alias.id].isFolder, true);
    assert.equal(Object.values(result).find(node => node.tagUuid === "A" && node.parentId === "F").isFolder, false);
    await TagManager.transferPalettePlacement({ placementId: "B", toParent: alias.id });
    assert.equal(TagManager.getPlacement("B").parentId, alias.id);
    const app = directory(); render(app);
    assert.equal(app.element.querySelectorAll('[data-uuid="A"]').length, 3);
    assert.equal(app.element.querySelectorAll('[data-uuid="A"].at-folder').length, 1);
    assert.equal(app.element.querySelector('[data-uuid="B"]').parentElement.closest('.at-folder').dataset.placementId, alias.id);
});

test("copying folders duplicates placement trees, while rename and audio identity remain shared", async () => {
    seed([tag("F", { isFolder: true }), tag("A", { isFolder: true }), tag("B")], { A: "F", B: "A" });
    const playlist = makeDoc("Playlist.test"), sound = makeDoc("Playlist.test.Sound.one", ["B", "A", "F"].map(uuid => ({ uuid })), playlist);
    const copy = await TagManager.transferPalettePlacement({ placementId: "A", toParent: "", copy: true });
    const nodes = TagManager.getPalettePlacements();
    const childCopy = Object.values(nodes).find(node => node.parentId === copy);
    assert.equal(childCopy.tagUuid, "B");
    assert.notEqual(childCopy.id, "B");
    await TagManager.savePaletteTag({ ...TagManager.getTag("A"), name: "Renamed", isFolder: false }, "A", copy);
    assert.equal(TagManager.getPlacement("A").isFolder, true);
    assert.equal(TagManager.getPlacement("B").parentId, "A");
    assert.equal(TagManager.getPlacement(childCopy.id).parentId, "");
    assert.equal(TagManager.getTag("A").name, "Renamed");
    assert.equal(Object.keys(TagManager.getTags()).length, 3);
    assert.deepEqual(AudioPlaybackManager.getSoundsMatchingTagHierarchy("A", ["A"]), [sound]);
    assert.deepEqual(AudioPlaybackManager.getSoundsMatchingTagHierarchy("B", ["B", "A", "F"]), [sound]);
    assert.deepEqual(TagAssignmentManager.getAssignedTags(sound).map(tag => tag.uuid), ["B", "A", "F"]);
});

test("same-container copies survive reload, keep independent compact state and reject ancestor cycles", async () => {
    seed([tag("A"), tag("B")]);
    const copy = await TagManager.transferPalettePlacement({ placementId: "A", copy: true });
    await TagManager.savePaletteTag({ ...TagManager.getTag("A"), isFolder: true }, "A", copy);
    await TagManager.transferPalettePlacement({ placementId: "B", toParent: copy });
    await TagManager.savePaletteTag({ ...TagManager.getTag("B"), isFolder: true }, "B", "B");
    assert.equal(await TagManager.transferPalettePlacement({ placementId: copy, toParent: "B" }), false);
    assert.equal(await TagManager.transferPalettePlacement({ placementId: copy, toParent: copy, copy: true }), false);
    await TagManager.setFolderCompact(copy, true);
    TagManager._invalidateCache();
    const app = directory(); render(app);
    const appearances = [...app.element.querySelectorAll('[data-uuid="A"]')];
    assert.equal(appearances.length, 2);
    assert.equal(appearances.filter(node => node.classList.contains('at-folder-compact')).length, 1);
    assert.equal(app.element.querySelector('[data-placement-id="A"]').classList.contains('at-folder'), false);
    await TagManager.removePalettePlacement(copy);
    assert.equal(TagManager.getPlacement(copy), null);
    assert.equal(TagManager.getPlacement("B").parentId, "");
    assert.ok(TagManager.getTag("A"));
});

test("placement edits roll back atomically on persistence failure and reject stale drags", async t => {
    seed([tag("A")]);
    const copy = await TagManager.transferPalettePlacement({ placementId: "A", copy: true });
    const before = structuredClone(TagManager.getWorldState());
    t.mock.method(game.settings, "set", async () => { throw new Error("offline"); });
    await assert.rejects(TagManager.savePaletteTag({ name: "Changed", isFolder: true }, "A", copy));
    assert.deepEqual(TagManager.getWorldState(), before);
    assert.equal(TagManager.getPlacement(copy).isFolder, false);
    await assert.rejects(TagManager.transferPalettePlacement({ placementId: "A", copy: true }, TagManager.revision - 1));
});

test("editor passes the clicked placement, toggles only its folder mode and keeps children on conversion", async () => {
    seed([tag("A"), tag("B")]);
    const copy = await TagManager.transferPalettePlacement({ placementId: "A", copy: true });
    const element = document.createElement("div");
    element.innerHTML = TagEditorDialog._buildContent({ ...TagManager.getTag("A"), placementId: copy }, []);
    assert.equal(element.querySelector('.at-folder-memberships'), null);
    const cleanup = TagEditorDialog._attachEventListeners(element);
    element.querySelector('#tagIsFolder').checked = true;
    element.querySelector('#tagIsFolder').dispatchEvent(new Event('change'));
    await TagEditorDialog._handleSave(element, TagManager.getTag("A"), copy);
    assert.equal(TagManager.getPlacement(copy).isFolder, true);
    assert.equal(TagManager.getPlacement("A").isFolder, false);
    await TagManager.transferPalettePlacement({ placementId: "B", toParent: copy });
    element.querySelector('#tagIsFolder').checked = false;
    await TagEditorDialog._handleSave(element, TagManager.getTag("A"), copy);
    assert.equal(TagManager.getPlacement("B").parentId, "");
    cleanup();
});

test("placement clicks send tag UUID paths, never placement IDs, to audio selection", async t => {
    seed([tag("A"), tag("B")]);
    const copy = await TagManager.transferPalettePlacement({ placementId: "A", copy: true });
    await TagManager.savePaletteTag({ name: "A", isFolder: true }, "A", copy);
    await TagManager.transferPalettePlacement({ placementId: "B", toParent: copy });
    const calls = [];
    t.mock.method(AudioPlaybackManager, "playByMode", async (...args) => calls.push(args));
    const app = directory(); render(app);
    app.element.querySelector('[data-placement-id="A"] .at-tag-name').click();
    app.element.querySelector('[data-uuid="B"] .at-tag-name').click();
    assert.deepEqual(calls.map(call => [call[0], call[2]]), [["A", ["A"]], ["B", ["B", "A"]]]);
});

test("deleting a shared tag removes every placement and releases all child placements", async () => {
    seed([tag("A", { isFolder: true }), tag("B")], { B: "A" });
    const copy = await TagManager.transferPalettePlacement({ placementId: "A", copy: true });
    await TagManager.deleteTag("A");
    const nodes = Object.values(TagManager.getPalettePlacements());
    assert.equal(nodes.filter(node => node.tagUuid === "A").length, 0);
    assert.equal(nodes.filter(node => node.tagUuid === "B").length, 2);
    assert.ok(nodes.every(node => node.parentId === ""));
    assert.equal(TagManager.getPlacement(copy), null);
});

test("placement migration retains legacy sibling order and rejects invalid imported references", () => {
    seed([tag("F", { isFolder: true }), tag("A", { order: 1 }), tag("B", { order: 2 })], { B: "F", A: "F" });
    assert.deepEqual(Object.values(TagManager.getPalettePlacements()).filter(node => node.parentId === "F").sort((a, b) => a.order - b.order).map(node => node.tagUuid), ["B", "A"]);
    const nodes = palettePlacements({ palettePlacements: {
        bad: { tagUuid: "__proto__" }, wrong: { tagUuid: "missing" },
        A: { tagUuid: "A", parentId: "A", isFolder: true },
        B: { tagUuid: "B", parentId: "missing" }
    } }, TagManager.getTags());
    assert.equal(nodes.bad, undefined);
    assert.equal(nodes.wrong, undefined);
    assert.equal(nodes.A.parentId, "");
    assert.equal(nodes.B.parentId, "");
});

test("saved placement groups preserve explicit sibling order without accepting duplicate identities", async () => {
    seed([tag("F", { isFolder: true }), tag("A"), tag("B")], { A: "F", B: "F" });
    const app = directory(); render(app);
    const layout = PaletteRenderer.instances.get(app)._readLayout();
    layout.groups.F.reverse();
    await TagManager.saveLayout(layout);
    assert.deepEqual(TagManager.getTagChildren("F"), ["B", "A"]);
    layout.groups.F.push("A");
    await assert.rejects(TagManager.saveLayout(layout));
    assert.deepEqual(TagManager.getTagChildren("F"), ["B", "A"]);
});

test("playback matching uses the clicked folder path for a shared tag", async () => {
    seed([tag("F", { isFolder: true }), tag("G", { isFolder: true }), tag("A")], { A: "F" });
    await TagManager.setTagFolders("A", ["F", "G"]);
    const pf = makeDoc("Playlist.f", [{ uuid: "F" }]), pg = makeDoc("Playlist.g", [{ uuid: "G" }]);
    const sf = makeDoc("Playlist.f.PlaylistSound.a", [{ uuid: "A" }], pf);
    const sg = makeDoc("Playlist.g.PlaylistSound.a", [{ uuid: "A" }], pg);
    assert.deepEqual(AudioPlaybackManager.getSoundsMatchingTagHierarchy("A", ["A", "G"]), [sg]);
    assert.deepEqual(AudioPlaybackManager.getSoundsMatchingTagHierarchy("A"), [sf]);
});

test("folder membership editor escapes names and lists the existing shared placements", async () => {
    seed([tag("F", { isFolder: true, name: '<img src=x onerror="alert(1)">' }), tag("G", { isFolder: true }), tag("A")], { A: "F" });
    await TagManager.setTagFolders("A", ["F", "G"]);
    const element = document.createElement("div");
    element.innerHTML = TagEditorDialog._buildFolderChoices(TagManager.getTag("A"));
    assert.equal(element.querySelector("img"), null);
    assert.equal(element.querySelectorAll('input[name="at-folder"]:checked').length, 2);
});

test("rapid compact switches retain both folder preferences", async () => {
    seed([tag("F", { isFolder: true }), tag("G", { isFolder: true })]);
    await Promise.all([TagManager.setFolderCompact("F", true), TagManager.setFolderCompact("G", true)]);
    assert.deepEqual(TagManager.getCompactFolders(), ["F", "G"]);
});

test("dragging one appearance preserves other folders and its audio assignments", async () => {
    seed([tag("F", { isFolder: true }), tag("G", { isFolder: true }), tag("H", { isFolder: true }), tag("A")], { A: "F" });
    await TagManager.setTagFolders("A", ["F", "G"]);
    const doc = makeDoc("Playlist.p", [{ uuid: "A" }]);
    const app = directory(); render(app);
    const view = PaletteRenderer.instances.get(app);
    const item = app.element.querySelector('[data-uuid="G"] > .at-folder-children > [data-uuid="A"]');
    app.element.querySelector('[data-uuid="H"] > .at-folder-children').append(item);
    await TagManager.saveLayout(view._readLayout());
    assert.deepEqual(TagManager.getTagFolders("A"), ["F", "H"]);
    assert.deepEqual(doc.flags["assigned-tags"].map(value => value.uuid), ["A"]);
});

test("default click plays random from the clicked branch; Alt takes priority over playback modes", async t => {
    seed([tag("F", { isFolder: true }), tag("A")], { A: "F" });
    const app = directory(); render(app);
    const calls = [];
    t.mock.method(AudioPlaybackManager, "playByMode", async (...args) => calls.push(args));
    const item = app.element.querySelector('[data-uuid="A"] .at-tag-name');
    item.click();
    assert.deepEqual(calls, [["A", "random", ["A", "F"]]]);
    for (const mode of ["first", "last", "random"]) {
        PaletteRenderer._activePlaybackMode = mode;
        item.click();
        assert.equal(calls.at(-1)[1], mode);
    }
    item.dispatchEvent(new MouseEvent("click", { bubbles: true, altKey: true }));
    item.dispatchEvent(new MouseEvent("click", { bubbles: true, altKey: true }));
    assert.equal(calls.length, 4);
    assert.equal(app.element.querySelectorAll(".at-audio-filter").length, 1);
    assert.equal(app.element.querySelector('input[name="search"]').value, "");
});

test("Ctrl release mode copies only the dragged appearance and suppresses the resulting click", async t => {
    seed([tag("F", { isFolder: true }), tag("G", { isFolder: true }), tag("A")], { A: "F" });
    const app = directory(); render(app);
    const view = PaletteRenderer.instances.get(app);
    const from = app.element.querySelector('[data-uuid="F"] > .at-folder-children');
    const to = app.element.querySelector('[data-uuid="G"] > .at-folder-children');
    const item = from.firstElementChild, sortable = Sortable.get(from);
    const calls = [];
    t.mock.method(AudioPlaybackManager, "playByMode", async () => calls.push(1));
    sortable.option("onStart")({ item, from, originalEvent: { ctrlKey: false } });
    document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Control" }));
    assert.equal(view._dragContext.ctrlKey, true);
    assert.match(document.querySelector(".at-drag-badge").textContent, /DragCopy/);
    to.append(item);
    await sortable.option("onEnd")({ item, from, to, originalEvent: { ctrlKey: true } });
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual(TagManager.getTagFolders("A"), ["F", "G"]);
    assert.equal(app.element.querySelectorAll('[data-uuid="A"]').length, 2);
    app.element.querySelector('[data-uuid="A"] .at-tag-name').click();
    assert.equal(calls.length, 0);
    assert.equal(document.querySelector(".at-drag-badge"), null);
});

test("releasing Ctrl before drop moves instead of copying", async () => {
    seed([tag("F", { isFolder: true }), tag("G", { isFolder: true }), tag("A")], { A: "F" });
    const app = directory(); render(app);
    const from = app.element.querySelector('[data-uuid="F"] > .at-folder-children');
    const to = app.element.querySelector('[data-uuid="G"] > .at-folder-children');
    const item = from.firstElementChild, sortable = Sortable.get(from);
    sortable.option("onStart")({ item, from, originalEvent: { ctrlKey: true } });
    document.dispatchEvent(new dom.window.KeyboardEvent("keyup", { key: "Control" }));
    to.append(item);
    await sortable.option("onEnd")({ item, from, to, originalEvent: { ctrlKey: false } });
    assert.deepEqual(TagManager.getTagFolders("A"), ["G"]);
});

test("placement transfers support root copies, duplicates, stale revisions and folder restrictions", async () => {
    seed([tag("F", { isFolder: true }), tag("G", { isFolder: true }), tag("A")], { A: "F", G: "F" });
    await TagManager.transferTagPlacement({ uuid: "A", fromParent: "F", toParent: "", copy: true });
    assert.equal(TagManager.getTagParent("A"), null);
    assert.deepEqual(TagManager.getTagFolders("A"), ["F"]);
    writes.length = 0;
    assert.equal(await TagManager.transferTagPlacement({ uuid: "A", fromParent: "", toParent: "F", copy: true }), false);
    assert.equal(writes.length, 0);
    assert.equal(await TagManager.transferTagPlacement({ uuid: "F", toParent: "G" }), false);
    assert.equal(await TagManager.transferTagPlacement({ uuid: "F", toParent: "", copy: true }), false);
    await assert.rejects(TagManager.transferTagPlacement({ uuid: "A", toParent: "G", copy: true }, TagManager.revision - 1));
    assert.equal(writes.length, 0);
});

test("drop on a compact folder header appends without changing its compact preference", async t => {
    seed([tag("F", { isFolder: true }), tag("A"), tag("B")], { B: "F" });
    await TagManager.setFolderCompact("F", true);
    const app = directory(); render(app);
    const view = PaletteRenderer.instances.get(app), list = view._elements.list;
    const item = list.querySelector(':scope > [data-uuid="A"]');
    const header = list.querySelector('[data-uuid="F"] > .at-item-content');
    const sortable = Sortable.get(list);
    Object.defineProperty(document, "elementsFromPoint", { configurable: true, value: () => [header] });
    t.after(() => delete document.elementsFromPoint);
    sortable.option("onStart")({ item, from: list, originalEvent: { clientX: 10, clientY: 20 } });
    assert.equal(view._dragContext.dropFolder.dataset.uuid, "F");
    await sortable.option("onEnd")({ item, from: list, to: list, originalEvent: { clientX: 10, clientY: 20 } });
    assert.deepEqual(TagManager.getTagChildren("F"), ["B", "A"]);
    assert.deepEqual(TagManager.getCompactFolders(), ["F"]);
});

test("palette search retains ancestors, finds shared tags, restores compactness and blocks dragging", async () => {
    seed([tag("F", { isFolder: true, name: "Music" }), tag("G", { isFolder: true, name: "Combat" }),
        tag("A", { name: "Battle Theme" }), tag("B", { name: "Rain" })], { G: "F", A: "G" });
    await TagManager.setFolderCompact("F", true);
    const app = directory(); render(app);
    const view = PaletteRenderer.instances.get(app), input = app.element.querySelector(".at-palette-query");
    input.value = "bAtTlE"; input.dispatchEvent(new Event("input", { bubbles: true }));
    assert.equal(app.element.querySelector('[data-uuid="F"]').hidden, false);
    assert.equal(app.element.querySelector('[data-uuid="G"]').hidden, false);
    assert.equal(app.element.querySelector('[data-uuid="A"]').hidden, false);
    assert.equal(app.element.querySelector('[data-uuid="B"]').hidden, true);
    assert.equal(app.element.querySelectorAll(".at-folder-compact").length, 0);
    assert.ok([...view._sortables].every(sortable => sortable.option("disabled")));
    input.value = "no such tag"; input.dispatchEvent(new Event("input", { bubbles: true }));
    assert.ok(app.element.querySelector(".at-palette-empty"));
    app.element.querySelector(".at-clear-palette-query").click();
    assert.ok(app.element.querySelector('[data-uuid="F"].at-folder-compact'));
    assert.deepEqual(TagManager.getCompactFolders(), ["F"]);
});

test("text chips combine with manual audio search and are isolated across directory windows", async () => {
    seed([tag("A", { name: "Battle" }), tag("B", { name: "Rain" })]);
    const first = directory(), second = directory(); render(first); render(second);
    const view = PaletteRenderer.instances.get(first);
    first.element.querySelector('input[name="search"]').value = "Theme";
    const click = () => first.element.querySelector('[data-uuid="A"] .at-tag-name')
        .dispatchEvent(new MouseEvent("click", { bubbles: true, altKey: true }));
    click();
    assert.equal(SearchIntegration.queryFor(first), "Theme Battle");
    assert.equal(SearchIntegration.queryFor(second), "");
    view._paletteQuery = "Battle";
    await TagManager.updateTag("A", { name: "Combat" });
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.match(first.element.querySelector(".at-audio-filter").textContent, /Combat/);
    assert.equal(first.element.querySelector(".at-palette-query").value, "Battle");
    first.element.querySelector(".at-clear-audio-filters").click();
    assert.equal(SearchIntegration.queryFor(first), "Theme");
    assert.equal(first.element.querySelector('input[name="search"]').value, "Theme");
});

test("chip queries reach native filtering even with empty input and cannot retain unrelated native hits", () => {
    seed([tag("A", { name: "Battle" })]);
    const playlist = makeDoc("Playlist.p", [{ uuid: "A" }]);
    const match = makeDoc("Playlist.p.PlaylistSound.a", [], playlist); match.name = "Epic Theme";
    const miss = makeDoc("Playlist.p.PlaylistSound.b", [], playlist); miss.name = "Rain";
    let received;
    class Directory {
        _matchSearchEntries(_query, entries, _folders, _expanded, options) {
            entries.add("unrelated"); options.soundIds = new Set(["wrong"]);
        }
        _onSearchFilter(_event, query, rgx) {
            const entries = new Set(), options = {};
            this._matchSearchEntries(rgx, entries, new Set(), new Set(), options);
            received = { query, entries, options };
        }
    }
    foundry.applications.sidebar.tabs.PlaylistDirectory = Directory;
    SearchIntegration._patchSearch();
    const app = new Directory(); app.element = document.createElement("div");
    app.element.innerHTML = '<input name="search">'; app.collection = game.playlists;
    SearchIntegration.setFilters(app, ["A"]);
    app._onSearchFilter(null, "", /(?:)/, app.element);
    assert.equal(received.query, "battle");
    assert.deepEqual([...received.entries], [playlist.id]);
    app.element.querySelector("input").value = "epic";
    app._onSearchFilter(null, "epic", /epic/, app.element);
    assert.deepEqual([...received.options.soundIds], [match.id]);
    assert.equal(received.options.soundIds.has(miss.id), false);
    assert.equal(received.entries.has("unrelated"), false);
});

test("deleted tags remove their chips and reapply empty native search", async () => {
    seed([tag("A", { name: "Battle" })]);
    const app = directory(); render(app);
    app.element.querySelector('[data-uuid="A"] .at-tag-name')
        .dispatchEvent(new MouseEvent("click", { bubbles: true, altKey: true }));
    let refreshes = 0;
    app.element.querySelector('input[name="search"]').addEventListener("input", () => refreshes++);
    await TagManager.deleteTag("A");
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(app.element.querySelector(".at-audio-filters"), null);
    assert.equal(SearchIntegration.queryFor(app), "");
    assert.ok(refreshes > 0);
});

test("full directory DOM replacement restores palette query and text chips", () => {
    seed([tag("A", { name: "Battle" })]);
    const app = directory(); render(app);
    app.element.querySelector('[data-uuid="A"] .at-tag-name')
        .dispatchEvent(new MouseEvent("click", { bubbles: true, altKey: true }));
    const input = app.element.querySelector(".at-palette-query");
    input.value = "batt"; input.dispatchEvent(new Event("input", { bubbles: true }));
    app.element.innerHTML = '<input name="search"><div class="global-volume"></div>';
    render(app);
    assert.equal(app.element.querySelector(".at-palette-query").value, "batt");
    assert.equal(app.element.querySelectorAll(".at-audio-filter").length, 1);
    assert.equal(SearchIntegration.queryFor(app), "Battle");
});

test("confirmation remains mandatory when notifications are disabled", async () => {
    seed([tag("A")]);
    makeDoc("Playlist.p", [{ uuid: "A" }]);
    let confirmed = 0;
    foundry.applications.api.DialogV2 = { confirm: async () => { confirmed++; return false; } };
    const app = directory(); render(app);
    await PaletteRenderer.instances.get(app)._handleDelete(TagManager.getTag("A"));
    assert.equal(confirmed, 1);
    assert.ok(TagManager.getTag("A"));
});

test("palette updates preserve its search focus and use the top playing anchor", async () => {
    seed([tag("A")]);
    const app = directory('<div class="currently-playing location-top"></div>'); render(app);
    const input = app.element.querySelector(".at-palette-query");
    input.value = "A"; input.dispatchEvent(new Event("input", { bubbles: true })); input.focus();
    await TagManager.updateTag("A", { name: "AB" }); render(app);
    assert.equal(document.activeElement, app.element.querySelector(".at-palette-query"));
    assert.equal(document.activeElement.value, "A");
    assert.equal(app.element.querySelector(".currently-playing").nextElementSibling.id, "audio-tagger-palette");
    assert.equal(app.element.querySelector("#at-sort-btn").title, "AUDIO_TAGGER.SortByOrder");
});

test("failed atomic placement commit preserves every old appearance and legacy backup", async () => {
    seed([tag("F", { isFolder: true }), tag("G", { isFolder: true }), tag("H", { isFolder: true }), tag("A")], { A: "F" });
    await TagManager.setTagFolders("A", ["F", "G"]);
    const before = structuredClone(TagManager.getWorldState());
    const setter = game.settings.set;
    game.settings.set = async (module, key, value) => {
        if (key === "tagState") throw new Error("Connection lost");
        return setter(module, key, value);
    };
    await assert.rejects(TagManager.transferTagPlacement({ uuid: "A", fromParent: "F", toParent: "H" }));
    assert.deepEqual(TagManager.getWorldState(), before);
    assert.deepEqual(TagManager.getTagFolders("A"), ["F", "G"]);
    assert.deepEqual(settings.get("tagHierarchy"), { A: "F" });
});

test("editor changes and folder memberships commit together without publishing failed edits", async t => {
    seed([tag("F", { isFolder: true }), tag("A")]);
    let updates = 0;
    const call = Hooks.callAll;
    t.mock.method(Hooks, "callAll", (name, ...args) => { if (name === "audioTaggerTagUpdated") updates++; call(name, ...args); });
    game.settings.set = async () => { throw new Error("Connection lost"); };
    await assert.rejects(TagManager.saveTag({ name: "Renamed", isFolder: false }, "A", { parents: ["F"], root: false }));
    assert.equal(TagManager.getTag("A").name, "A");
    assert.deepEqual(TagManager.getTagFolders("A"), []);
    assert.equal(updates, 0);
});

test("failed preloading leaves existing audio playing", async () => {
    const playlist = makeDoc("Playlist.p"), old = makeDoc("Playlist.p.PlaylistSound.old", [], playlist);
    old.playing = true;
    let stops = 0; playlist.stopAll = async () => { stops++; old.playing = false; };
    const target = makeDoc("Playlist.p.PlaylistSound.target", [], playlist);
    target.load = async () => { throw new Error("Missing audio file"); };
    await assert.rejects(AudioPlaybackManager.playSound(target));
    assert.equal(old.playing, true);
    assert.equal(stops, 0);
});

test("native tag playback uses the document loader and detects fulfilled native failures before stopping audio", async () => {
    const playlist = makeDoc("Playlist.p"), old = makeDoc("Playlist.p.PlaylistSound.old", [], playlist);
    const target = makeDoc("Playlist.p.PlaylistSound.target", [], playlist); target.path = "target.ogg";
    old.playing = true;
    let loads = 0, broadcasts = 0;
    game.audio = { preload: () => { broadcasts++; throw Error("Unnecessary preload broadcast"); } };
    target.load = async () => { loads++; target.sound = { failed: true }; };
    await assert.rejects(AudioPlaybackManager.playSound(target), /loading failed/);
    assert.equal(old.playing, true); assert.equal(playlist.updates.length, 0);
    target.load = async () => { loads++; target.sound = { failed: false }; };
    await AudioPlaybackManager.playSound(target);
    assert.equal(loads, 2); assert.equal(broadcasts, 0); assert.equal(target.playing, true);
});

test("source or permission changes during native preload preserve healthy music", async () => {
    for (const change of [sound => { sound.path = "changed.ogg"; }, sound => { sound.channel = "interface"; }, sound => { sound.isOwner = false; }]) {
        const playlist = makeDoc(`Playlist.p${docs.size}`), old = makeDoc(`${playlist.uuid}.PlaylistSound.old`, [], playlist);
        const target = makeDoc(`${playlist.uuid}.PlaylistSound.target`, [], playlist); target.path = "original.ogg";
        old.playing = true; target.load = async () => { change(target); };
        await assert.rejects(AudioPlaybackManager.playSound(target), /Sound unavailable/);
        assert.equal(old.playing, true); assert.equal(playlist.updates.length, 0);
    }
});

test("legacy TIMELINE tag playback uses the native playlist and ends only local preview", async () => {
    const playlist = makeDoc("Playlist.p");
    const sound = makeDoc("Playlist.p.PlaylistSound.timeline", [], playlist);
    sound.getFlag = (_module, key) => key === "syncPolicy" ? "TIMELINE" : undefined;
    let stops = 0;
    AudioPlaybackManager.endLocalPreview = () => { stops++; };
    try {
        await AudioPlaybackManager.playSound(sound);
        assert.equal(playlist.updates.length, 1);
        assert.equal(stops, 1);
    } finally { AudioPlaybackManager.endLocalPreview = null; }
});

test("a newer playback request supersedes an in-flight preload", { timeout: 1000 }, async () => {
    let release;
    const loaded = new Promise(resolve => { release = resolve; });
    const playlist = makeDoc("Playlist.p");
    const a = makeDoc("Playlist.p.PlaylistSound.A", [], playlist), b = makeDoc("Playlist.p.PlaylistSound.B", [], playlist);
    a.load = () => loaded;
    const first = AudioPlaybackManager.playSound(a);
    await new Promise(resolve => setTimeout(resolve, 0));
    const last = AudioPlaybackManager.playSound(b);
    await Promise.all([first, last]); release();
    assert.equal(a.playing, false); assert.equal(b.playing, true);
    assert.equal(playlist.updates.length, 1);
});

test("overlapping playback modifiers restore the remaining held key", () => {
    PaletteRenderer.resetPlaybackMode();
    PaletteRenderer.setPlaybackMode("first", true); PaletteRenderer.setPlaybackMode("last", true);
    PaletteRenderer.setPlaybackMode("first", false);
    assert.equal(PaletteRenderer._activePlaybackMode, "last");
    PaletteRenderer.resetPlaybackMode();
    assert.equal(PaletteRenderer._activePlaybackMode, null);
});

test("keyboard activation launches a tag and Wizard cancellation discards drafts", async t => {
    seed([tag("A")]); const playlist = makeDoc("Playlist.p");
    const app = directory(playlistMarkup(playlist)); render(app);
    const calls = []; t.mock.method(AudioPlaybackManager, "playByMode", (...args) => calls.push(args));
    app.element.querySelector(".at-tag-name").dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    assert.equal(calls.length, 1);
    TagWizard.activate(); [...TagWizard.autocompletes.values()][0]._toggleTag("A");
    assert.equal(app.element.querySelector(".at-wizard-cancel").hidden, false);
    TagWizard.cancel();
    assert.equal(TagWizard.drafts.size, 0); assert.equal(playlist.updates.length, 0);
    assert.equal(app.element.querySelector(".at-wizard-cancel").hidden, true);
});

test("compatibility wrapper composes with existing methods and missing APIs fail safely", () => {
    const owner = { method(value) { return value + 1; } };
    assert.equal(FoundryCompat.wrap(owner, "method", original => function(value) { return original.call(this, value) * 2; }), true);
    assert.equal(owner.method(2), 6);
    assert.equal(FoundryCompat.wrap(owner, "absent", () => {}), false);
});

test("search extension restores native results after an incompatible document", async t => {
    class Directory { _matchSearchEntries(_query, entries) { entries.add("native"); } }
    foundry.applications.sidebar.tabs.PlaylistDirectory = Directory; SearchIntegration._patchSearch();
    const app = new Directory(); app.collection = [null]; app.element = directory().element;
    app.element.querySelector('input[name="search"]').value = "x";
    t.mock.method(console, "error", () => {});
    const entries = new Set(); app._matchSearchEntries("x", entries, new Set(), new Set(), {});
    assert.deepEqual([...entries], ["native"]);
});

test("authority accepts GM User requests, rejects stale state, and ignores player payloads", async () => {
    seed([tag("A")]);
    WorldCoordinator._seen.clear(); WorldCoordinator._methods.clear();
    WorldCoordinator._methods.set("updateTag", { original: TagManager.updateTag.bind(TagManager), structural: true });
    const user = (id, isGM) => ({ id, isGM, flags: {}, getFlag(_module, key) { return this.flags[key]; },
        async setFlag(_module, key, value) { this.flags[key] = structuredClone(value); } });
    const gm = user("other-gm", true), player = user("player", false);
    const command = id => ({ id, method: "updateTag", args: ["A", { name: id }], target: "gm", at: Date.now(), version: "legacy" });
    player.flags.command = command("forged"); WorldCoordinator._onUser(player);
    assert.equal(WorldCoordinator._seen.has("forged"), false);
    gm.flags.command = command("first"); WorldCoordinator._onUser(gm);
    await WorldCoordinator._authorityQueue;
    assert.equal(TagManager.getTag("A").name, "first");
    assert.equal(gm.flags.commandResult.result.name, "first");
    gm.flags.command = command("stale"); WorldCoordinator._onUser(gm);
    await WorldCoordinator._authorityQueue;
    assert.equal(gm.flags.commandResult.error, "AUDIO_TAGGER.ConcurrentChange");
    assert.equal(TagManager.getTag("A").name, "first");
});

test("secondary GM sends an authenticated document request and resolves its reply", async () => {
    WorldCoordinator._queue = Promise.resolve();
    let command;
    game.time = { serverTime: 123456 };
    game.user.setFlag = async (_module, key, value) => { assert.equal(key, "command"); command = value; };
    game.users.activeGM = { id: "authority" };
    const owner = { createTag() { throw new Error("Must execute on authority"); } };
    WorldCoordinator._wrap(owner, "createTag", "createTag");
    const result = owner.createTag({ name: "New" });
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(command.at, 123456);
    assert.equal(command.target, "authority"); assert.equal(command.method, "createTag");
    assert.deepEqual(command.args, [{ name: "New" }]);
    game.user.getFlag = () => ({ id: command.id, result: { uuid: "created" } });
    WorldCoordinator._onUser(game.user);
    assert.deepEqual(await result, { uuid: "created" });
    assert.equal(WorldCoordinator._pending.size, 0);
});

test("Wizard tag picker supports arrow keys, Enter and Escape", () => {
    seed([tag("A"), tag("B")]); const playlist = makeDoc("Playlist.p");
    const app = directory(playlistMarkup(playlist)); render(app); TagWizard.activate();
    const ac = [...TagWizard.autocompletes.values()][0]; ac._openDropdown();
    assert.equal(ac.button.tagName, "BUTTON");
    ac.searchInput.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    assert.equal(ac.optionsContainer.querySelector(".keyboard-active").dataset.uuid, "B");
    ac.searchInput.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    assert.equal(ac.selectedUuids.has("B"), true);
    ac.searchInput.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    assert.equal(ac.isOpen, false); assert.equal(document.activeElement, ac.button);
    TagWizard.cancel();
});

test("the tag picker follows directory scrolling and releases viewport listeners when closed", () => {
    seed([tag("A")]); const playlist = makeDoc("Playlist.p");
    const app = directory(playlistMarkup(playlist)); render(app); TagWizard.activate();
    const ac = [...TagWizard.autocompletes.values()][0];
    let top = 100;
    ac.button.getBoundingClientRect = () => ({ left: 300, right: 324, top, bottom: top + 24 });
    ac._openDropdown();
    assert.equal(ac.dropdown.style.top, "128px");
    top = 60; app.element.dispatchEvent(new dom.window.Event("scroll"));
    assert.equal(ac.dropdown.style.top, "88px"); assert.equal(ac.isOpen, true);
    top = 30; ac.optionsContainer.dispatchEvent(new dom.window.Event("scroll"));
    assert.equal(ac.dropdown.style.top, "88px", "Scrolling options must not reposition the popup");
    dom.window.dispatchEvent(new dom.window.Event("resize"));
    assert.equal(ac.dropdown.style.top, "58px");
    ac._closeDropdown(); top = 10;
    dom.window.dispatchEvent(new dom.window.Event("resize"));
    assert.equal(ac.dropdown.style.top, "58px");
    assert.equal(TagAutocomplete._outsideRegistries.has(document), false);
    TagWizard.cancel();
});

test("compatibility adapter registers an optional libWrapper wrapper", t => {
    let registration;
    const previous = globalThis.libWrapper;
    globalThis.libWrapper = { register: (...args) => { registration = args; } };
    t.after(() => { if (previous === undefined) delete globalThis.libWrapper; else globalThis.libWrapper = previous; });
    const owner = { _onSearchFilter(value) { return value + 1; } };
    FoundryCompat.wrap(owner, "_onSearchFilter", original => function(value) { return original.call(this, value) * 2; });
    assert.equal(registration[0], "audio-tagger");
    assert.equal(registration[1], "foundry.applications.sidebar.tabs.PlaylistDirectory.prototype._onSearchFilter");
    assert.equal(registration[3], "WRAPPER");
    assert.equal(registration[2].call(owner, owner._onSearchFilter, 2), 6);
});

test("compatibility wrappers register only once even when libWrapper leaves the owner unchanged", t => {
    let registrations = 0;
    const previous = globalThis.libWrapper;
    globalThis.libWrapper = { register() { registrations++; } };
    t.after(() => { if (previous === undefined) delete globalThis.libWrapper; else globalThis.libWrapper = previous; });
    const owner = { method() { return 1; } };
    const wrapper = original => function() { return original.call(this) + 1; };
    assert.equal(FoundryCompat.wrap(owner, "method", wrapper), true);
    assert.equal(FoundryCompat.wrap(owner, "method", wrapper), true);
    assert.equal(registrations, 1);
});

test("an unavailable native search extension degrades without aborting module setup", t => {
    const previous = globalThis.foundry, available = SearchIntegration.available;
    t.after(() => { globalThis.foundry = previous; SearchIntegration.available = available; });
    globalThis.foundry = {};
    t.mock.method(console, "warn", () => {});
    assert.doesNotThrow(() => SearchIntegration._patchSearch());
    assert.equal(SearchIntegration.available, false);
    assert.equal(FoundryCompat.cleanQuery("  BATTLE  "), "battle");
});

test("Smart Playlist copies persisted schema fields and flags without identity or live playback state", () => {
    const source = { _id: "original", _stats: { createdTime: 100 }, sort: 100, playing: true, pausedTime: 12,
        name: "Native", path: "native.ogg", channel: "environment", repeat: true, fade: 1500,
        flags: { "audio-tagger": { "assigned-tags": [{ uuid: "A" }] }, other: { enabled: true } },
        futureSchemaField: "preserved" };
    const data = FoundryCompat.playlistSoundData({ toObject: () => structuredClone(source) });
    for (const key of ["_id", "_stats", "sort", "playing", "pausedTime"]) assert.equal(key in data, false);
    assert.equal(data.channel, "environment"); assert.equal(data.futureSchemaField, "preserved");
    assert.deepEqual(data.flags, source.flags); data.flags.other.enabled = false;
    assert.equal(source.flags.other.enabled, true); assert.equal(source.playing, true);
});

test("mouse folder toggles never transfer pointer focus to the tag name", async t => {
    seed([tag("F", { isFolder: true }), tag("A")], { A: "F" });
    const app = directory(); render(app);
    for (const compact of [true, false]) {
        const button = app.element.querySelector('.at-folder > .at-item-content > .at-folder-toggle-button');
        button.focus();
        const matches = button.matches;
        // JSDOM has no pointer/keyboard modality; model a mouse-origin focus.
        t.mock.method(button, "matches", function(selector) {
            return selector === ":focus-visible" ? false : matches.call(this, selector);
        });
        button.click();
        await TagManager._preferenceWrites; render(app);
        assert.equal(TagManager.getCompactFolders().includes("F"), compact);
        assert.equal(document.activeElement, button);
        assert.equal(document.activeElement.matches(":focus-visible"), false);
    }
});

test("keyboard focus stays on the folder toggle after a palette rebuild", async () => {
    seed([tag("F", { isFolder: true }), tag("A")], { A: "F" });
    const app = directory(); render(app);
    app.element.querySelector('.at-folder-toggle-button').focus();
    await TagManager.setFolderCompact("F", true); render(app);
    assert.equal(document.activeElement, app.element.querySelector('.at-folder-toggle-button'));
});

test("palette search visibility is a client preference and hiding clears only its own query", async () => {
    seed([tag("A"), tag("B")]);
    const config = registrations.get("showPaletteSearch");
    assert.equal(config.scope, "client"); assert.equal(config.default, true);
    const app = directory(); render(app); const view = PaletteRenderer.instances.get(app);
    view._audioFilters.add("A"); view._renderAudioFilters();
    const input = app.element.querySelector('.at-palette-query');
    input.value = "A"; input.dispatchEvent(new Event("input", { bubbles: true }));
    assert.equal(app.element.querySelector('[data-uuid="B"]').hidden, true);
    await game.settings.set("audio-tagger", "showPaletteSearch", false); render(app);
    assert.equal(app.element.querySelector('.at-palette-search').hidden, true);
    assert.equal(view._paletteQuery, "");
    assert.equal(app.element.querySelector('[data-uuid="B"]').hidden, false);
    assert.ok([...view._sortables].every(sortable => !sortable.option("disabled")));
    assert.deepEqual(SearchIntegration.filterNames(app), ["A"]);
    await game.settings.set("audio-tagger", "showPaletteSearch", true); render(app);
    assert.equal(app.element.querySelector('.at-palette-search').hidden, false);
});

test("native header replacement retains visible audio chips and manually typed text", () => {
    seed([tag("A")]); const app = directory();
    app.element.innerHTML = '<header class="directory-header"><search><input name="search"></search></header><div class="global-volume"></div><ol class="directory-list"></ol>';
    render(app); const view = PaletteRenderer.instances.get(app);
    view._audioFilters.add("A"); view._renderAudioFilters();
    const palette = view._elements.palette, chip = app.element.querySelector('.at-audio-filter');
    const input = app.element.querySelector('input[name="search"]');
    input.value = "drums"; input.dispatchEvent(new Event("input", { bubbles: true }));
    assert.equal(app.element.querySelector('.directory-header').contains(chip), false);
    const header = document.createElement('header'); header.className = 'directory-header';
    header.innerHTML = '<search><input name="search"></search>';
    app.element.querySelector('.directory-header').replaceWith(header); render(app);
    assert.equal(view._elements.palette, palette);
    assert.equal(app.element.querySelector('.at-audio-filter'), chip);
    assert.equal(app.element.querySelector('input[name="search"]').value, "drums");
    assert.equal(SearchIntegration.queryFor(app), "drums A");
    app.element.querySelector('.at-audio-filters').remove(); render(app);
    assert.equal(app.element.querySelector('.at-audio-filter').textContent, "A ×");
    app.element.querySelector('.at-clear-audio-filters').click();
    assert.deepEqual(SearchIntegration.filterNames(app), []);
    assert.equal(SearchIntegration.queryFor(app), "drums");
});

test("unchanged playback renders retain palette and chip nodes without reapplying search", () => {
    seed([tag("A")]); const app = directory(); render(app);
    const view = PaletteRenderer.instances.get(app); view._audioFilters.add("A"); view._renderAudioFilters();
    const palette = view._elements.palette, list = view._elements.list, chip = app.element.querySelector('.at-audio-filter');
    let searches = 0; app.element.querySelector('input[name="search"]').addEventListener("input", () => searches++);
    for (let i = 0; i < 5; i++) render(app);
    assert.equal(view._elements.palette, palette); assert.equal(view._elements.list, list);
    assert.equal(app.element.querySelector('.at-audio-filter'), chip); assert.equal(searches, 0);
});

test("palette queries and compact toggles update existing tag DOM and Sortables", async () => {
    seed([tag("F", { isFolder: true }), tag("A")], { A: "F" });
    const app = directory(); render(app); const view = PaletteRenderer.instances.get(app);
    const folder = app.element.querySelector('[data-uuid="F"]'), child = app.element.querySelector('[data-uuid="A"]');
    const sortables = [...view._sortables]; const input = app.element.querySelector('.at-palette-query');
    await TagManager.setFolderCompact("F", true); render(app);
    assert.equal(app.element.querySelector('[data-uuid="F"]'), folder);
    assert.equal(folder.classList.contains('at-folder-compact'), true);
    for (const query of ["missing", "missing-again", "A", ""]) {
        input.value = query; input.dispatchEvent(new Event("input", { bubbles: true }));
        assert.equal(app.element.querySelector('[data-uuid="A"]'), child);
        assert.deepEqual([...view._sortables], sortables);
    }
    assert.equal(app.element.querySelector('.at-palette-empty'), null);
    assert.equal(folder.classList.contains('at-folder-compact'), true);
});

test("currently-playing tag labels survive unrelated directory updates", () => {
    seed([tag("A")]); const app = directory(); const row = document.createElement('div');
    row.innerHTML = '<div class="sound-playback"></div>'; app.element.append(row);
    DirectoryTagRenderer._renderTagsSimple(row, [{ uuid: "A" }], '.sound-playback');
    const container = row.querySelector('.audio-tagger-assigned-tags'), chip = container.firstChild;
    DirectoryTagRenderer._renderTagsSimple(row, [{ uuid: "A" }], '.sound-playback');
    assert.equal(row.querySelector('.audio-tagger-assigned-tags'), container); assert.equal(container.firstChild, chip);
});

test("restoring a native directory reapplies active search before the debounce expires", () => {
    seed([tag("A")]); const app = directory(); render(app);
    const view = PaletteRenderer.instances.get(app); let applied = 0;
    app._onSearchFilter = (_event, query, rgx, html) => {
        applied++; assert.equal(html, app.element); assert.equal(rgx.test(query), true);
    };
    view._audioFilters.add("A"); view._renderAudioFilters();
    assert.equal(applied, 1);
    render(app); assert.equal(applied, 1);
});

test("native DOM clones must regain functional audio filter buttons", () => {
    seed([tag("A")]); const app = directory(); render(app);
    const view = PaletteRenderer.instances.get(app); view._audioFilters.add("A"); view._renderAudioFilters();
    const bar = app.element.querySelector('.at-audio-filters'); bar.replaceWith(bar.cloneNode(true));
    render(app); app.element.querySelector('.at-clear-audio-filters').click();
    assert.deepEqual(SearchIntegration.filterNames(app), []);
    assert.equal(app.element.querySelector('.at-audio-filters'), null);
});

test("imported icon and color metadata cannot inject editor markup", () => {
    seed([]);
    const icon = '<img src=x onerror="alert(1)" data-injected="yes">';
    const box = document.createElement("div");
    box.innerHTML = TagEditorDialog._buildContent(tag("A", {
        icon, backgroundColor: '\"><span data-injected="yes">', textColor: "red;position:fixed"
    }), ['\"><span data-injected="yes">']);
    assert.equal(box.querySelector('[data-injected]'), null);
    assert.equal(box.querySelector("#iconPreview").textContent, icon);
    assert.equal(box.querySelector("#iconDisplay").textContent, icon);
    assert.equal(box.querySelector("#tagIcon").value, icon);
    assert.match(box.querySelector(".audio-tagger-color-preset").dataset.color, /^#[0-9A-Fa-f]{6}$/);
});

test("tag storage validates names, IDs, icons and colors without publishing invalid edits", async () => {
    seed([tag("A")]);
    for (const data of [{}, { name: {} }, { name: " " }, { name: "A", uuid: "__proto__" }]) {
        await assert.rejects(TagManager.createTag(data), TypeError);
    }
    await assert.rejects(TagManager.updateTag("A", { name: null }), TypeError);
    assert.equal(TagManager.getTag("A").name, "A");
    const created = await TagManager.createTag({ name: " Valid ", icon: {}, backgroundColor: "invalid" });
    assert.equal(created.name, "Valid"); assert.equal(created.icon, "");
    assert.match(created.backgroundColor, /^#[0-9A-Fa-f]{6}$/);
});

test("recovery skips malformed entries and still recovers valid tags from the same document", async t => {
    seed([tag("A")]);
    t.mock.method(console, "warn", () => {});
    const doc = makeDoc("Playlist.import", [null, { uuid: "__proto__" },
        { uuid: "bad", snapshot: { icon: "x" } },
        { uuid: "B", snapshot: { name: "B", icon: "🎵", backgroundColor: "invalid" } }]);
    await TagAssignmentManager.recoverTags(doc);
    assert.deepEqual(TagAssignmentManager.getAssignedTags(doc).map(a => a.uuid), ["B"]);
    assert.equal(TagManager.getTag("bad"), null); assert.equal(TagManager.getTag("B").name, "B");
    doc.flags["assigned-tags"] = { broken: true };
    assert.deepEqual(TagAssignmentManager.getAssignedTags(doc), []);
    await TagAssignmentManager.recoverTags(doc);
    assert.equal(doc.flags["assigned-tags"], undefined);
});

test("failed deletion cleanup continues for other documents and cannot resurrect a deleted tag", async t => {
    seed([tag("A")]);
    const assignment = { uuid: "A", snapshot: { name: "A", icon: "🎵" } };
    const failed = makeDoc("Playlist.failed", [assignment]), other = makeDoc("Playlist.other", [assignment]);
    const update = failed.update.bind(failed);
    failed.update = async () => { throw new Error("Disconnected"); };
    t.mock.method(console, "error", () => {});
    await TagManager.deleteTag("A");
    await Promise.allSettled([...TagAssignmentManager._documentWrites.values()]);
    assert.equal(TagManager.isTagDeleted("A"), true);
    assert.deepEqual(TagAssignmentManager.getAssignedTags(other), []);
    assert.equal(TagAssignmentManager.getAssignedTags(failed).length, 1);
    failed.update = update;
    await TagAssignmentManager.recoverTags(failed);
    assert.equal(TagManager.getTag("A"), null);
    assert.deepEqual(TagAssignmentManager.getAssignedTags(failed), []);
    await assert.rejects(TagManager.createTag({ uuid: "A", name: "A" }));
});

test("folder projection cache preserves ordering and updates after a move", async t => {
    seed([tag("F", { isFolder: true }), tag("G", { isFolder: true }), tag("A"), tag("B")], { A: "F", B: "F" });
    let normalizations = 0;
    const layout = TagManager.getFolderLayout.bind(TagManager);
    t.mock.method(TagManager, "getFolderLayout", () => { normalizations++; return layout(); });
    assert.deepEqual(TagManager.getTagChildren("F"), ["A", "B"]);
    TagManager.getTagChildren("F").reverse();
    assert.deepEqual(TagManager.getTagChildren("F"), ["A", "B"]);
    assert.deepEqual(TagManager.getTagChildren("G"), []);
    assert.equal(normalizations, 1);
    await TagManager.setTagParent("B", "G");
    assert.deepEqual(TagManager.getTagChildren("F"), ["A"]);
    assert.deepEqual(TagManager.getTagChildren("G"), ["B"]);
});

test("compact preference writes do not invalidate world data or search caches", async () => {
    seed([tag("F", { isFolder: true })]);
    const revision = TagManager.revision, tags = TagManager.getTags();
    await TagManager.setFolderCompact("F", true);
    assert.equal(TagManager.revision, revision);
    assert.equal(TagManager.getTags(), tags);
    assert.equal(writes.some(write => write.key === "tagState"), false);
});

function requestUser(id) {
    return { id, isGM: true, flags: {}, getFlag(_module, key) { return this.flags[key]; },
        async setFlag(_module, key, value) { this.flags[key] = structuredClone(value); } };
}

test("two remote GM assignment deltas are merged on the authority without losing either tag", async t => {
    seed([tag("A"), tag("B")]); const doc = makeDoc("Playlist.concurrent");
    const original = TagAssignmentManager.applySelection;
    t.after(() => { TagAssignmentManager.applySelection = original; });
    WorldCoordinator._coordinateAssignments();
    for (const [id, uuid] of [["gm-one", "A"], ["gm-two", "B"]]) {
        const user = requestUser(id);
        user.flags.command = { id: randomUUID(), method: "applySelection", args: [doc.uuid, [uuid], [], {}],
            target: "gm", at: Date.now() };
        WorldCoordinator._onUser(user);
    }
    await WorldCoordinator._authorityQueue;
    assert.deepEqual(TagAssignmentManager.getAssignedTags(doc).map(a => a.uuid), ["A", "B"]);
});

test("secondary assignment requests transport UUIDs and preserve the document return value", async t => {
    seed([tag("A")]); const doc = makeDoc("Playlist.remote");
    const original = TagAssignmentManager.applySelection;
    t.after(() => { TagAssignmentManager.applySelection = original; });
    WorldCoordinator._coordinateAssignments(); game.users.activeGM = { id: "authority" };
    let request;
    t.mock.method(WorldCoordinator, "_request", async (...args) => { request = args; });
    assert.equal(await TagAssignmentManager.applySelection(doc, new Set(["A"]), new Set()), doc);
    assert.deepEqual(request, ["applySelection", [doc.uuid, ["A"], [], {}], "authority", false]);
});

test("a remote playback preload does not block edits or the next playback intent", async () => {
    seed([tag("A")]);
    let release;
    const loading = new Promise(resolve => { release = resolve; });
    let calls = 0;
    WorldCoordinator._methods.set("playByMode", { structural: false, original: async () => {
        if (++calls === 1) await loading;
    }});
    WorldCoordinator._methods.set("updateTag", { structural: true, original: TagManager.updateTag.bind(TagManager) });
    const user = requestUser("remote");
    const command = (method, args) => ({ id: randomUUID(), method, args, target: "gm", at: Date.now(), version: "legacy" });
    user.flags.playbackCommand = command("playByMode", ["A", "random"]);
    WorldCoordinator._onUser(user);
    const first = WorldCoordinator._playbackExecution;
    user.flags.command = command("updateTag", ["A", { name: "Edited" }]);
    user.flags.playbackCommand = command("playByMode", ["A", "last"]);
    WorldCoordinator._onUser(user);
    await WorldCoordinator._authorityQueue;
    await WorldCoordinator._playbackExecution;
    assert.equal(TagManager.getTag("A").name, "Edited"); assert.equal(calls, 2);
    release(); await first;
});

test("secondary playback submissions do not wait for the preceding playback result", async () => {
    WorldCoordinator._playbackSubmissions = Promise.resolve();
    const commands = [];
    game.user.setFlag = async (_module, key, command) => { assert.equal(key, "playbackCommand"); commands.push(command); };
    const first = WorldCoordinator._request("playByMode", ["A", "random"], "authority", false);
    await new Promise(resolve => setTimeout(resolve, 0));
    const next = WorldCoordinator._request("playByMode", ["B", "random"], "authority", false);
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(commands.length, 2);
    for (const command of commands) {
        game.user.getFlag = (_module, key) => key === "playbackCommandResult" ? { id: command.id, result: null } : undefined;
        WorldCoordinator._onUser(game.user);
    }
    await Promise.all([first, next]); assert.equal(WorldCoordinator._pending.size, 0);
});

test("authority snapshots queued commands and returns a cached reply on duplicate delivery", async () => {
    const user = requestUser("retry-gm");
    let executions = 0;
    WorldCoordinator._methods.set("auditCommand", { structural: false, original: async value => {
        executions++; return value;
    }});
    user.flags.command = { id: randomUUID(), method: "auditCommand", args: ["original"], target: "gm", at: Date.now() };
    const saved = structuredClone(user.flags.command);
    WorldCoordinator._onUser(user);
    user.flags.command.args[0] = "mutated";
    await WorldCoordinator._authorityQueue;
    assert.equal(user.flags.commandResult.result, "original");
    user.flags.command = saved; user.flags.commandResult = undefined;
    WorldCoordinator._onUser(user);
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(executions, 1); assert.equal(user.flags.commandResult.result, "original");
});

test("bulk document work is bounded and continues after a failed document", async () => {
    let active = 0, peak = 0; const attempted = [];
    await assert.rejects(TagAssignmentManager._visitDocuments(Array.from({ length: 20 }, (_, i) => i), async index => {
        active++; peak = Math.max(peak, active); attempted.push(index);
        await new Promise(resolve => setTimeout(resolve, 0)); active--;
        if (index === 0) throw new Error("Failed document");
    }), AggregateError);
    assert.equal(peak, 4); assert.equal(attempted.length, 20);
});

test("legacy text/bg/color tags still migrate through validated storage", async () => {
    settings.set("tags", [{ text: "Legacy", bg: "#123456", color: "#abcdef", icon: "🎵" }]);
    TagManager._invalidateCache();
    await TagManager.initializeDefaultTags();
    const tags = Object.values(TagManager.getTags());
    assert.equal(tags.length, 1); assert.equal(tags[0].name, "Legacy");
    assert.equal(tags[0].backgroundColor, "#123456"); assert.equal(tags[0].textColor, "#ABCDEF");
    assert.match(tags[0].uuid, /^Tag\./); assert.equal(tags[0].text, undefined);
});

test("snapshot synchronization attempts other documents and recovery repairs a previously failed rename", async t => {
    seed([tag("A")]);
    const assignment = { uuid: "A", snapshot: { name: "Old" } };
    const first = makeDoc("Playlist.first", [assignment]), second = makeDoc("Playlist.second", [assignment]);
    const update = first.update.bind(first);
    first.update = async () => { throw new Error("Offline"); };
    t.mock.method(console, "error", () => {});
    await TagManager.updateTag("A", { name: "Renamed" });
    await Promise.allSettled([...TagAssignmentManager._documentWrites.values()]);
    assert.equal(TagAssignmentManager.getAssignedTags(second)[0].snapshot.name, "Renamed");
    assert.equal(TagAssignmentManager.getAssignedTags(first)[0].snapshot.name, "Old");
    first.update = update;
    await TagAssignmentManager.recoverTags(first);
    assert.equal(TagAssignmentManager.getAssignedTags(first)[0].snapshot.name, "Renamed");
});

test("switching within a playlist stops its old sound and starts its replacement in the same update", async () => {
    const playlist = makeDoc("Playlist.p");
    const old = makeDoc("Playlist.p.PlaylistSound.old", [], playlist), target = makeDoc("Playlist.p.PlaylistSound.next", [], playlist);
    old.playing = playlist.playing = true; target.pausedTime = 25;
    await AudioPlaybackManager.playSound(target);
    assert.equal(old.playing, false); assert.equal(target.playing, true); assert.equal(target.pausedTime, null);
    assert.equal(playlist.updates.length, 1);
    assert.deepEqual(playlist.updates[0].sounds, [
        { _id: old.id, playing: false, pausedTime: null }, { _id: target.id, playing: true, pausedTime: null }
    ]);
});

test("selecting a paused tag sound starts it from zero without a separate stop", async () => {
    const playlist = makeDoc("Playlist.p"), target = makeDoc("Playlist.p.PlaylistSound.same", [], playlist);
    target.playing = playlist.playing = true; target.pausedTime = 12;
    await AudioPlaybackManager.playSound(target);
    assert.deepEqual(playlist.updates[0].sounds, [{ _id: target.id, playing: true, pausedTime: null }]);
    assert.equal(playlist.updates.length, 1); assert.equal(target.playing, true);
});

test("native sound buttons preserve other playback and never enter exclusive tag playback", async t => {
    const first = makeDoc("Playlist.first"), second = makeDoc("Playlist.second");
    const old = makeDoc("Playlist.first.PlaylistSound.old", [], first), target = makeDoc("Playlist.second.PlaylistSound.next", [], second);
    old.playing = first.playing = true;
    t.mock.method(AudioPlaybackManager, "playSound", () => { throw new Error("Native controls must not enter tag playback"); });
    t.mock.method(game.playlists.documentClass, "updateDocuments", () => { throw new Error("Native controls must not enter exclusive batch"); });
    const app = directory(playlistMarkup(second, target));
    const button = document.createElement("button"); button.dataset.action = "soundPlay";
    button.addEventListener("click", () => { void second.playSound(target); });
    app.element.querySelector(".sound").append(button); render(app); button.click();
    await Promise.resolve();
    assert.equal(old.playing, true); assert.equal(first.playing, true); assert.equal(target.playing, true);
    assert.equal(first.updates.length, 0);
});

test("playback-only playlist batches retain tag indexes and search caches; nested tag edits invalidate them", async () => {
    const playlist = makeDoc("Playlist.p"), target = makeDoc("Playlist.p.PlaylistSound.next", [], playlist);
    const revision = TagAssignmentManager.revision;
    await AudioPlaybackManager.playSound(target);
    assert.equal(TagAssignmentManager.revision, revision);
    Hooks.callAll("updatePlaylist", playlist, { sounds: [{ _id: target.id, name: "Renamed" }] });
    assert.equal(TagAssignmentManager.revision, revision + 1);
    Hooks.callAll("updatePlaylist", playlist, { sounds: [{ _id: target.id, "flags.audio-tagger.assigned-tags": [] }] });
    assert.equal(TagAssignmentManager.revision, revision + 2);
});

test("only tag/name updates invalidate search across flat, nested and embedded flag formats", () => {
    const playlist = makeDoc("Playlist.p"), target = makeDoc("Playlist.p.PlaylistSound.s", [], playlist);
    const before = TagAssignmentManager.revision;
    for (const changes of [
        { "flags.audio-tagger.playbackClip": { startSec: 2 } },
        { flags: { "audio-tagger": { syncPolicy: "TIMELINE", playbackClip: {} } } },
        { flags: { other: { value: 1 } } },
        { sounds: [{ _id: target.id, "flags.audio-tagger.playbackClip": {} }] },
        { "sounds.s.playing": true }, { "sounds.s.flags.other.value": 1 }
    ]) Hooks.callAll("updatePlaylist", playlist, changes);
    assert.equal(TagAssignmentManager.revision, before);
    for (const changes of [
        { "flags.audio-tagger.assigned-tags": [] },
        { flags: { "audio-tagger": { "-=assigned-tags": null } } },
        { flags: { "audio-tagger.assigned-tags": [] } },
        { "flags.-=audio-tagger": null },
        { "sounds.s.flags.audio-tagger.assigned-tags": [] },
        { sounds: [{ _id: target.id, name: "New name" }] }
    ]) Hooks.callAll("updatePlaylist", playlist, changes);
    assert.equal(TagAssignmentManager.revision, before + 6);
});

test("flag removal uses native v14 operators and retains v13 compatibility", () => {
    assert.deepEqual(FoundryCompat.unsetFlagUpdate("assigned-tags"), { "flags.audio-tagger.-=assigned-tags": null });
    class ForcedDeletion {}
    foundry.data = { operators: { ForcedDeletion } };
    const update = FoundryCompat.unsetFlagUpdate("assigned-tags");
    assert.ok(update["flags.audio-tagger.assigned-tags"] instanceof ForcedDeletion);
    assert.equal("flags.audio-tagger.-=assigned-tags" in update, false);
});

test("native deletion or replacement of the whole module flag scope invalidates tag indexes", () => {
    class DataFieldOperator {}
    class ForcedDeletion extends DataFieldOperator {}
    foundry.data = { operators: { DataFieldOperator, ForcedDeletion } };
    const playlist = makeDoc("Playlist.p"), before = TagAssignmentManager.revision;
    Hooks.callAll("updatePlaylist", playlist, { flags: new ForcedDeletion() });
    Hooks.callAll("updatePlaylist", playlist, { "flags.audio-tagger": new ForcedDeletion() });
    assert.equal(TagAssignmentManager.revision, before + 2);
});

test("a sound removed during preload cannot stop any remaining playback", async () => {
    const playlist = makeDoc("Playlist.p");
    const old = makeDoc("Playlist.p.PlaylistSound.old", [], playlist), target = makeDoc("Playlist.p.PlaylistSound.next", [], playlist);
    old.playing = playlist.playing = true;
    target.load = async () => { playlist.sounds.delete(target.id); };
    await assert.rejects(AudioPlaybackManager.playSound(target), /Sound unavailable/);
    assert.equal(old.playing, true); assert.equal(playlist.updates.length, 0);
});

test("sequential and shuffled tag selections use native playSound and clear earlier paused rows", async t => {
    for (const mode of [0, 1]) {
        const playlist = makeDoc("Playlist.native" + mode); playlist.mode = mode;
        const old = makeDoc(playlist.uuid + ".PlaylistSound.old", [], playlist);
        const paused = makeDoc(playlist.uuid + ".PlaylistSound.paused", [], playlist);
        const target = makeDoc(playlist.uuid + ".PlaylistSound.target", [], playlist);
        old.playing = playlist.playing = true; old.pausedTime = 15; paused.pausedTime = 20;
        let nativeCalls = 0;
        const native = playlist.playSound;
        t.mock.method(playlist, "playSound", sound => { nativeCalls++; return native(sound); });
        t.mock.method(game.playlists.documentClass, "updateDocuments", () => { throw new Error("Use the native sequential entry point"); });
        await AudioPlaybackManager.playSound(target);
        assert.equal(nativeCalls, 1); assert.equal(target.playing, true);
        assert.equal(old.playing, false); assert.equal(old.pausedTime, null);
        assert.equal(paused.playing, false); assert.equal(paused.pausedTime, null);
        target.playing = false; playlist.playing = false;
    }
});

test("exclusive cross-playlist switching clears paused offsets for every sound in affected playlists", async t => {
    const first = makeDoc("Playlist.first"), second = makeDoc("Playlist.second"); second.mode = 2;
    const old = makeDoc("Playlist.first.PlaylistSound.old", [], first);
    const paused = makeDoc("Playlist.first.PlaylistSound.paused", [], first);
    const target = makeDoc("Playlist.second.PlaylistSound.target", [], second);
    const sibling = makeDoc("Playlist.second.PlaylistSound.sibling", [], second);
    old.playing = first.playing = true; old.pausedTime = 15; paused.pausedTime = 30; sibling.pausedTime = 40;
    t.mock.method(second, "playSound", () => { throw new Error("Native simultaneous play would preserve unwanted sounds"); });
    await AudioPlaybackManager.playSound(target);
    for (const sound of [old, paused, sibling]) {
        assert.equal(sound.playing, false); assert.equal(sound.pausedTime, null);
    }
    assert.equal(target.playing, true); assert.equal(target.pausedTime, null);
    assert.equal(first.updates.length, 1); assert.equal(second.updates.length, 1);
});

test("native simultaneous controls keep sounds in the same playlist and in other playlists", async () => {
    const first = makeDoc("Playlist.first"), second = makeDoc("Playlist.second"); second.mode = 2;
    const outside = makeDoc("Playlist.first.PlaylistSound.outside", [], first);
    const inside = makeDoc("Playlist.second.PlaylistSound.inside", [], second);
    const target = makeDoc("Playlist.second.PlaylistSound.target", [], second);
    outside.playing = first.playing = inside.playing = second.playing = true;
    await second.playSound(target);
    assert.equal(outside.playing, true); assert.equal(inside.playing, true); assert.equal(target.playing, true);
    assert.equal(first.updates.length, 0);
});

test("tag launch of a saved clip remains exclusive and uses native document playback", async t => {
    const first = makeDoc("Playlist.tagOld"), second = makeDoc("Playlist.tagNext"); second.mode = 2;
    const old = makeDoc("Playlist.tagOld.PlaylistSound.old", [], first);
    const target = makeDoc("Playlist.tagNext.PlaylistSound.target", [], second);
    old.playing = first.playing = true;
    const getFlag = target.getFlag.bind(target);
    t.mock.method(target, "getFlag", (scope, key) => key === "playbackClip" ? { schemaVersion: 1 } : getFlag(scope, key));
    const previous = AudioPlaybackManager.syncCoordinator;
    AudioPlaybackManager.syncCoordinator = { isEnabled: true, supportsClips: true,
        state: { status: "stopped" }, endPreview: async () => {},
        playNative() { throw Error("Tag selection must not replace Foundry transport"); } };
    try {
        await AudioPlaybackManager.playSound(target);
        assert.equal(target.playing, true); assert.equal(old.playing, false);
    } finally { AudioPlaybackManager.syncCoordinator = previous; }
});

test("reselecting an unpaused playing sound delegates to native behavior without forced sync or batch", async t => {
    const playlist = makeDoc("Playlist.p"), target = makeDoc("Playlist.p.PlaylistSound.same", [], playlist);
    target.playing = playlist.playing = true; target.sound = { currentTime: 42 };
    const update = playlist.update.bind(playlist);
    t.mock.method(playlist, "update", (changes, options) => { assert.equal(options, undefined); return update(changes); });
    t.mock.method(game.playlists.documentClass, "updateDocuments", () => { throw new Error("No forced batch for unchanged native playback"); });
    await AudioPlaybackManager.playSound(target);
    assert.equal(target.sound.currentTime, 42); assert.equal(target.playing, true);
});

test("changing audio chips calls the native search callback once without synthetic input events", () => {
    seed([tag("A")]); const app = directory('<ol class="directory-list"></ol>'); render(app);
    let callbacks = 0, inputs = 0;
    app.element.querySelector('input[name="search"]').addEventListener("input", () => inputs++);
    app._onSearchFilter = (event, query, _rgx, html) => {
        callbacks++; assert.equal(event, null); assert.equal(query, "");
        assert.equal(html, app.element.querySelector('.directory-list'));
    };
    const view = PaletteRenderer.instances.get(app);
    view._audioFilters.add("A"); view._renderAudioFilters();
    assert.equal(callbacks, 1); assert.equal(inputs, 0);
});

test("native part synchronization filters tag results before inserting the replacement directory", () => {
    seed([tag("A", { name: "Battle" })]);
    const playlist = makeDoc("Playlist.p");
    const hit = makeDoc("Playlist.p.PlaylistSound.hit", [{ uuid: "A" }], playlist);
    const miss = makeDoc("Playlist.p.PlaylistSound.miss", [], playlist);
    class Directory {
        calls = []; nativeSyncs = 0;
        _preSyncPartState() { this.nativeSyncs++; }
        _matchSearchEntries() {}
        _onSearchFilter(_event, query, rgx, html) {
            this.calls.push({ html, attached: html.isConnected });
            const entries = new Set(), options = {};
            this._matchSearchEntries(rgx, entries, new Set(), new Set(), options);
            // This is the directory's own visibility handler, not module DOM code.
            for (const row of html.querySelectorAll('.sound')) row.style.display = !query || options.soundIds?.has(row.dataset.soundId) ? 'flex' : 'none';
        }
    }
    foundry.applications.sidebar.tabs.PlaylistDirectory = Directory;
    SearchIntegration._patchSearch();
    const app = new Directory(); app.collection = game.playlists;
    app.element = document.createElement('section');
    app.element.innerHTML = '<input name="search"><div class="global-volume"></div><ol class="directory-list"></ol>';
    document.body.append(app.element); apps.push(app); render(app);
    const view = PaletteRenderer.instances.get(app); view._audioFilters.add("A"); view._renderAudioFilters();
    app.calls.length = 0;
    let inputs = 0; app.element.querySelector('input[name="search"]').addEventListener('input', () => inputs++);
    const old = app.element.querySelector('.directory-list'), next = document.createElement('ol'); next.className = 'directory-list';
    next.innerHTML = `<li class="sound" data-sound-id="${hit.id}"></li><li class="sound" data-sound-id="${miss.id}"></li>`;
    app._preSyncPartState('directory', next, old, {});
    assert.equal(app.nativeSyncs, 1);
    assert.equal(app.calls.length, 1); assert.equal(app.calls[0].html, next); assert.equal(app.calls[0].attached, false);
    assert.equal(next.children[0].style.display, 'flex'); assert.equal(next.children[1].style.display, 'none');
    old.replaceWith(next); render(app);
    assert.equal(app.calls.length, 1); assert.equal(inputs, 0);
    assert.equal(SearchIntegration.isSearchApplied(app, next), true);
    // Recreating chip markup does not invalidate an already-filtered native list.
    app.element.querySelector('.at-audio-filters').remove(); render(app);
    assert.equal(app.calls.length, 1);
    assert.equal(app.element.querySelectorAll('.at-audio-filter').length, 1);
});

test("part synchronization leaves ordinary native text search untouched without chips", () => {
    class Directory {
        _preSyncPartState() { this.synced = true; }
        _matchSearchEntries() {}
        _onSearchFilter() { throw new Error('Native SearchFilter owns ordinary text search'); }
    }
    foundry.applications.sidebar.tabs.PlaylistDirectory = Directory; SearchIntegration._patchSearch();
    const app = new Directory(); app.element = document.createElement('section'); app.element.innerHTML = '<input name="search" value="Theme">';
    const next = document.createElement('ol'); next.className = 'directory-list';
    app._preSyncPartState('directory', next, document.createElement('ol'), {});
    assert.equal(app.synced, true);
});

test("native search fallback emits one input only when the callback is unavailable or fails", t => {
    const app = directory('<ol class="directory-list"></ol>');
    const input = app.element.querySelector('input[name="search"]'); let inputs = 0;
    input.addEventListener('input', () => inputs++);
    FoundryCompat.refreshAudioSearch(app, input, app.element);
    assert.equal(inputs, 1);
    app._onSearchFilter = () => { throw new Error('Incompatible native callback'); };
    t.mock.method(console, 'warn', () => {});
    FoundryCompat.refreshAudioSearch(app, input, app.element);
    assert.equal(inputs, 2);
});

test("wizard submits only changed documents, including same-size tag replacements", async t => {
    seed([tag("A"), tag("B")]);
    const write = t.mock.method(TagAssignmentManager, "applySelection", async () => {});
    const docs = Array.from({ length: 1000 }, (_, i) => makeDoc("Playlist.w" + i, [{ uuid: "A" }]));
    for (const doc of docs) TagWizard._getDraft(doc);
    TagWizard.isActive = true;
    await TagWizard.deactivate();
    assert.equal(write.mock.callCount(), 0);
    for (const doc of docs) TagWizard._getDraft(doc);
    TagWizard.drafts.get(docs[500].uuid).selectedUuids = new Set(["B"]);
    TagWizard.isActive = true;
    await TagWizard.deactivate();
    assert.deepEqual(write.mock.calls.map(call => call.arguments[0].uuid), [docs[500].uuid]);
});

test("GM commands use server time and acknowledge expiration on arrival and after queueing", async () => {
    game.time = { serverTime: 100000 };
    let calls = 0, release;
    WorldCoordinator._methods.set("clockTest", { original: () => ++calls });
    const user = { id: "secondary", isGM: true, flags: {}, getFlag(_module, key) { return this.flags[key]; },
        async setFlag(_module, key, value) { this.flags[key] = value; } };
    const send = at => {
        user.flags.command = { id: randomUUID(), at, method: "clockTest", args: [], target: "gm" };
        WorldCoordinator._onUser(user);
    };
    send(game.time.serverTime);
    await WorldCoordinator._authorityQueue;
    assert.equal(user.flags.commandResult.result, 1);
    WorldCoordinator._authorityQueue = new Promise(resolve => { release = resolve; });
    try {
        for (const at of [84000, 106000]) {
            send(at);
            assert.equal(user.flags.commandResult.id, user.flags.command.id);
            assert.equal(user.flags.commandResult.error, "AUDIO_TAGGER.CoordinatorTimeout");
        }
        send(game.time.serverTime);
        game.time.serverTime += 20000;
    } finally { release(); }
    await WorldCoordinator._authorityQueue;
    assert.equal(user.flags.commandResult.id, user.flags.command.id);
    assert.equal(user.flags.commandResult.error, "AUDIO_TAGGER.CoordinatorTimeout");
    assert.equal(calls, 1);
});

test("smart population keeps different clips of the same file and is idempotent", async () => {
    const track = profile => ({ path: "ambient.ogg", flags: { playbackClip: profile },
        getFlag(_module, key) { return key === "assigned-tags" ? [{ uuid: "A" }] : this.flags[key]; } });
    const range = { schemaVersion: 1, endSec: 12 };
    const source = [track(), track(range), track({ ...range, startSec: 0 }), track({ ...range, startSec: 5 })];
    const target = { sounds: [track(range)], async createEmbeddedDocuments(_type, data) {
        const added = data.map(d => track(d.flags.playbackClip));
        this.sounds.push(...added);
        return added;
    } };
    game.playlists = [{ sounds: source }, target];
    await SmartPlaylistInjector._populatePlaylist(target, false, new Set(["A"]));
    assert.deepEqual(target.sounds.map(s => s.flags.playbackClip), [range, undefined, { ...range, startSec: 5 }]);
    await SmartPlaylistInjector._populatePlaylist(target, false, new Set(["A"]));
    assert.equal(target.sounds.length, 3);
});

test("delete confirmation resolves a copied parent placement to its folder name", async () => {
    seed([tag("F", { isFolder: true, name: "Copied folder" }), tag("A")]);
    const parent = await TagManager.transferPalettePlacement({ placementId: "F", copy: true });
    await TagManager.transferPalettePlacement({ placementId: "A", toParent: parent });
    let names;
    game.i18n.format = (key, data) => {
        if (key === "AUDIO_TAGGER.DeletePlacements") names = data.names;
        return key;
    };
    foundry.applications.api.DialogV2 = { confirm: async () => false };
    const app = directory(); render(app);
    await PaletteRenderer.instances.get(app)._handleDelete(TagManager.getTag("A"));
    assert.equal(names, "Copied folder");
});

test("failed deletion keeps tentative tombstones and changes invisible to recovery", async t => {
    seed([tag("A")]);
    const doc = makeDoc("Playlist.transaction", [{ uuid: "A", snapshot: TagAssignmentManager._snapshot(TagManager.getTag("A")) }]);
    let fail, signal;
    const writing = new Promise(resolve => { signal = resolve; });
    t.mock.method(game.settings, "set", () => new Promise((_, reject) => { fail = reject; signal(); }));
    const deleting = TagManager.deleteTag("A");
    await writing;
    const visible = TagManager.getTag("A");
    await TagAssignmentManager.recoverTags(doc);
    fail(new Error("storage failure"));
    await assert.rejects(deleting, /storage failure/);
    assert.equal(visible?.uuid, "A");
    assert.equal(TagAssignmentManager.getAssignedTags(doc)[0]?.uuid, "A");
    assert.equal(doc.updates.length, 0);
});

test("explicit reset clears assignments only after commit and rejects old imported snapshots", async t => {
    seed([tag("custom")]);
    const pl = makeDoc("Playlist.reset", [{ uuid: "custom", snapshot: { name: "Custom" } }]);
    const sound = makeDoc("Playlist.reset.PlaylistSound.a", [{ uuid: "custom" }], pl);
    const set = t.mock.method(game.settings, "set", async () => { throw Error("offline"); });
    await assert.rejects(TagManager.resetToDefaults(), /offline/);
    assert.equal(pl.updates.length + sound.updates.length, 0);
    set.mock.restore();
    await TagManager.resetToDefaults();
    assert.equal(Object.keys(TagManager.getTags()).length, TagManager.DEFAULT_TAGS.length);
    assert.equal(TagAssignmentManager.getAssignedTags(pl).length + TagAssignmentManager.getAssignedTags(sound).length, 0);
    pl.flags["assigned-tags"] = [{ uuid: "custom", snapshot: { name: "Custom" } }];
    await TagAssignmentManager.recoverTags(pl);
    assert.equal(TagManager.getTag("custom"), null);
    assert.equal(TagAssignmentManager.getAssignedTags(pl).length, 0);
});

test("a hung User flag write releases both GM queues on timeout", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const flush = () => new Promise(resolve => setImmediate(resolve));
    game.user.setFlag = () => new Promise(() => {});
    for (const method of ["applySelection", "playByMode"]) {
        const request = WorldCoordinator._request(method, [], "authority", false);
        const expired = assert.rejects(request, /CoordinatorTimeout/);
        await flush();
        t.mock.timers.tick(45001);
        await expired;
        assert.equal(WorldCoordinator._pending.size, 0);
        const next = WorldCoordinator._request(method, [], "authority", false);
        await flush();
        const [id] = WorldCoordinator._pending.keys();
        assert.ok(id);
        game.user.getFlag = () => ({ id, result: 123 });
        WorldCoordinator._onUser(game.user);
        assert.equal(await next, 123);
    }
    t.mock.timers.reset();
});

test("playlist updates preserve the cached names of untouched sounds", () => {
    seed([tag("A")]);
    const playlist = makeDoc("Playlist.s");
    const a = makeDoc("Playlist.s.PlaylistSound.a", [], playlist);
    const b = makeDoc("Playlist.s.PlaylistSound.b", [], playlist);
    let reads = 0;
    const clean = text => { reads++; return text.toLowerCase(); };
    const query = () => [a,b].map(doc => SearchIntegration._documentMatchesAllTerms(doc, ["new"], clean));
    query();
    reads = 0;
    Hooks.callAll("updatePlaylist", playlist, {name:"changed"});
    query();
    assert.equal(reads, 0);
    a.name = "new";
    Hooks.callAll("updatePlaylist", playlist, {sounds:[{_id:a.id,name:"new"},{_id:b.id,volume:.5}]});
    assert.deepEqual(query(), [true,false]);
    assert.equal(reads, 1);
});

test("interrupted reset cleanup retries on recovery without recreating old tags", async t => {
    seed([tag("old")]);
    const pl = makeDoc("Playlist.interrupted", [{uuid:"old",snapshot:{name:"Old"}}]);
    t.mock.method(console, "error", () => {});
    const write = t.mock.method(pl, "update", async () => { throw Error("offline"); });
    await TagManager.resetToDefaults();
    assert.ok(TagManager.isTagDeleted("old"));
    assert.equal(TagAssignmentManager.getAssignedTags(pl).length, 1);
    write.mock.restore();
    await TagAssignmentManager.recoverTags(pl);
    assert.equal(TagAssignmentManager.getAssignedTags(pl).length, 0);
    assert.equal(TagManager.getTag("old"), null);
});
