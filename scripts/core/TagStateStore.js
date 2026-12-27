import { MODULE_ID, SETTING_TAGS, SETTING_TAG_HIERARCHY, SETTING_FOLDER_LAYOUT } from "./constants.js";
import { validTagId } from "./TagData.js";

/** Only a transaction receiver can see mutable state. Other reads use committed settings. */
export class TagStateStore {
    static _cache = null;
    static _childrenCache = null;
    static _preferenceWrites = Promise.resolve();
    static _sortCache = new Map();
    static _brightness = new Map();
    static revision = 0;
    static preferenceRevision = 0;
    static _writes = Promise.resolve();
    static _renderPending = false;
    static _batchDepth = 0;
    static _draft = null;
    static _events = [];

    // One world document is the commit boundary; legacy settings remain a backup.
    static getWorldState() {
        const state = game.settings.get(MODULE_ID, "tagState");
        if (state?.schema === 1) return state;
        return { schema: 1, version: "legacy", tags: game.settings.get(MODULE_ID, SETTING_TAGS) || {},
            tagHierarchy: game.settings.get(MODULE_ID, SETTING_TAG_HIERARCHY) || {},
            folderLayout: game.settings.get(MODULE_ID, SETTING_FOLDER_LAYOUT) || {} };
    }

    static _getWorldValue(key) { return (this._draft || this.getWorldState())[key]; }

    static async _setWorldValue(key, value) {
        if (!this._draft) throw new Error("Tag changes require a transaction");
        this._draft[key] = foundry.utils.deepClone(value);
        this._invalidateCache();
        this.requestRender();
    }

    static _emit(name, value) {
        if (this._draft) this._events.push([name, value]);
        else Hooks.callAll(name, value);
    }

    static requestRender() {
        if (this._renderPending) return;
        this._renderPending = true;
        queueMicrotask(() => {
            if (this._batchDepth) return;
            this._renderPending = false;
            Hooks.callAll("audioTaggerRefresh");
        });
    }

    static _enqueue(operation) {
        const result = this._writes.catch(() => {}).then(async () => {
            const baseline = this.getWorldState();
            const before = JSON.stringify(baseline);
            const tx = Object.assign(Object.create(this), {
                _draft: foundry.utils.deepClone(baseline), _events: [], _cache: null, _childrenCache: null,
                _brightness: new Map(), _sortCache: new Map(), _placementIndex: null, _renderPending: true
            });
            this._batchDepth++;
            try {
                const value = await operation(tx);
                if (JSON.stringify(tx._draft) !== before) {
                    if (JSON.stringify(this.getWorldState()) !== before) {
                        throw new Error(game.i18n.localize("AUDIO_TAGGER.ConcurrentChange"));
                    }
                    tx._draft.version = foundry.utils.randomID();
                    await game.settings.set(MODULE_ID, "tagState", tx._draft);
                    this._invalidateCache();
                }
                for (const [name, data] of tx._events) Hooks.callAll(name, data);
                return value;
            } finally {
                this._batchDepth--;
                this._renderPending = false;
                this.requestRender();
            }
        });
        this._writes = result;
        return result;
    }

    static async _writeTags(tags) {
        // Never persist derived cache data from older module versions.
        for (const tag of Object.values(tags)) delete tag._brightness;
        await this._setWorldValue(SETTING_TAGS, tags);
    }

    static getTags() {
        if (!this._cache) {
            try {
                this._cache = foundry.utils.deepClone(this._getWorldValue(SETTING_TAGS) || {});
                for (const [uuid, tag] of Object.entries(this._cache)) {
                    const name = typeof tag?.name === "string" && tag.name.trim() ? tag.name : tag?.text;
                    if (!validTagId(uuid) || typeof name !== "string" || !name.trim()) {
                        delete this._cache[uuid];
                        continue;
                    }
                    // Keep legacy text/bg/color fields until migration persists them.
                    tag.name = name;
                    delete tag._brightness;
                }
            } catch (e) {
                return {};
            }
        }
        return this._cache;
    }

    static _invalidateCache() {
        this._cache = null;
        this._childrenCache = null;
        this._placementIndex = null;
        this._sortCache.clear();
        this._brightness.clear();
        this.revision++;
    }

    static getTag(uuid) {
        if (!validTagId(uuid)) return null;
        return this.getTags()[uuid] || null;
    }

    static isTagDeleted(uuid) {
        return (this._draft || this.getWorldState()).deletedTags?.[uuid] === true;
    }

}
