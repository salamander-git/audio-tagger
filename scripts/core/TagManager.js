import { MODULE_ID, SETTING_PRESETS, SETTING_COLLAPSED, SETTING_LIMIT_HEADER, SETTING_NOTIFICATIONS, SETTING_DEFAULT_TAG_ICONS, SETTING_SORT_MODE, SETTING_COMPACT_FOLDERS, DEFAULT_BG_COLOR, normalizeHexColor, log } from "./constants.js";
import { normalizeTagData, validTagId } from "./TagData.js";
import { releasePlacementChildren } from "./PaletteLayout.js";
import { TagHierarchy } from "./TagHierarchy.js";
import { registerTagSettings } from "./TagSettings.js";
import { DEFAULT_PRESETS, DEFAULT_TAGS, needsMigration, migrateTags } from "./TagDefaults.js";

/** Public facade for tag edits, settings and initialization. */
export class TagManager extends TagHierarchy {
    static DEFAULT_TAGS = DEFAULT_TAGS;
    static DEFAULT_PRESETS = DEFAULT_PRESETS;
    static _settingsRegistered = false;
    static registerSettings() { registerTagSettings(this); }

    static applyInitialSettings() {
        // Apply playlist header height limit if enabled
        const limitHeader = game.settings.get(MODULE_ID, SETTING_LIMIT_HEADER);
        if (limitHeader) {
            document.body.classList.add("audio-tagger-limit-header-height");
        }
    }

    /* -------------------------------------------- */
    /*  Dialogs                                     */
    /* -------------------------------------------- */

    static async _showResetTagsDialog() {
        const tags = TagManager.getTags();
        const content = `
            <p>${game.i18n.localize("AUDIO_TAGGER.Settings.ResetConfirmContent")}</p>
            <p class="notes">${game.i18n.format("AUDIO_TAGGER.Settings.CurrentTagsInfo", {
            current: Object.keys(tags).length,
            default: TagManager.DEFAULT_TAGS.length
        })}</p>
        `;

        const confirmed = await foundry.applications.api.DialogV2.confirm({
            window: {
                title: game.i18n.localize("AUDIO_TAGGER.Settings.ResetConfirmTitle"),
                icon: "fas fa-undo"
            },
            content,
            modal: false,
            rejectClose: false
        });

        if (confirmed) {
            await TagManager.resetToDefaults();
        }
    }

    static async _showResetPresetsDialog() {
        const content = `<p>${game.i18n.localize("AUDIO_TAGGER.Settings.ResetPresetsConfirm")}</p>`;

        const confirmed = await foundry.applications.api.DialogV2.confirm({
            window: {
                title: game.i18n.localize("AUDIO_TAGGER.Settings.ResetPresets"),
                icon: "fas fa-palette"
            },
            content,
            modal: false,
            rejectClose: false
        });

        if (confirmed) {
            await game.settings.set(MODULE_ID, SETTING_PRESETS, TagManager.DEFAULT_PRESETS);
            if (this.areNotificationsEnabled()) {
                ui.notifications.info(game.i18n.localize("AUDIO_TAGGER.Settings.PresetsReset"));
            }
        }
    }

    /**
     * Update icons on default tags based on setting.
     * Only affects tags that match default tag names.
     * @param {boolean} showIcons - Whether to show icons
     * @private
     */
    static async _updateDefaultTagsIcons(showIcons) {
        const tags = foundry.utils.deepClone(this.getTags());
        const defaultTagNames = new Set(this.DEFAULT_TAGS.map(t => t.name.toLowerCase()));
        const defaultTagMap = new Map(this.DEFAULT_TAGS.map(t => [t.name.toLowerCase(), t.icon]));

        let changed = false;

        for (const [uuid, tag] of Object.entries(tags)) {
            const nameLower = tag.name.toLowerCase();
            if (defaultTagNames.has(nameLower)) {
                const newIcon = showIcons ? (defaultTagMap.get(nameLower) || "") : "";
                if (tag.icon !== newIcon) {
                    tag.icon = newIcon;
                    changed = true;
                }
            }
        }

        if (changed) {
            await this._writeTags(tags);

            if (this.areNotificationsEnabled()) {
                const msgKey = showIcons ? "AUDIO_TAGGER.IconsEnabled" : "AUDIO_TAGGER.IconsDisabled";
                ui.notifications.info(game.i18n.localize(msgKey));
            }
        }
    }

    static _getBrightness(hex) {
        hex = normalizeHexColor(hex, DEFAULT_BG_COLOR);
        if (this._brightness.has(hex)) return this._brightness.get(hex);
        const r = parseInt(hex.substr(1, 2), 16);
        const g = parseInt(hex.substr(3, 2), 16);
        const b = parseInt(hex.substr(5, 2), 16);
        const brightness = (r * 299 + g * 587 + b * 114) / 1000;
        this._brightness.set(hex, brightness);
        return brightness;
    }

    static getSortedTags(mode = 'order') {
        // Check cache first
        const cached = this._sortCache.get(mode);
        if (cached) return cached;

        const tags = Object.values(this.getTags());
        let result;

        switch (mode) {
            case 'name-asc':
                result = tags.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
                break;
            case 'name-desc':
                result = tags.sort((a, b) => b.name.localeCompare(a.name, undefined, { sensitivity: 'base' }));
                break;
            case 'color-brightness-dark':
                // Dark to Light
                result = tags.sort((a, b) => this._getBrightness(a.backgroundColor) - this._getBrightness(b.backgroundColor));
                break;
            case 'color-brightness':
                // Light to Dark
                result = tags.sort((a, b) => this._getBrightness(b.backgroundColor) - this._getBrightness(a.backgroundColor));
                break;
            case 'order':
            default:
                result = tags.sort((a, b) => (a.order || 0) - (b.order || 0));
        }

        // Cache the result
        this._sortCache.set(mode, result);
        return result;
    }

    static saveTag(data, uuid = null, membership = null) {
        return this._enqueue(async tx => {
            const result = uuid ? await tx._updateTag(uuid, data) : await tx._createTag(data);
            if (!data.isFolder && membership) await tx._setTagFolders(result.uuid, membership.parents, membership.root);
            return result;
        });
    }


    /** Edit shared tag attributes and this placement's folder state in one commit. */
    static savePaletteTag(data, uuid = null, placementId = null, membership = null) {
        return this._enqueue(async tx => {
            const nodes = tx.getPalettePlacements();
            const existing = placementId ? nodes[placementId] : uuid ? nodes[uuid] || Object.values(nodes).find(node => node.tagUuid === uuid) : null;
            if (placementId && (!existing || existing.tagUuid !== uuid)) throw new Error("Placement no longer exists");
            const shared = { ...data };
            // isFolder in the tag record is only a legacy/default value.
            if (uuid) delete shared.isFolder;
            const result = uuid ? await tx._updateTag(uuid, shared) : await tx._createTag(shared);
            const node = existing || { id: result.uuid, tagUuid: result.uuid, parentId: "", order: Object.keys(nodes).length };
            nodes[node.id] = node;
            if (node.isFolder && !data.isFolder) releasePlacementChildren(nodes, node.id);
            node.isFolder = !!data.isFolder;
            if (membership && !placementId) tx._applyPlacementMembership(nodes, result.uuid, membership.parents, membership.root);
            await tx._setWorldValue("palettePlacements", nodes);
            return result;
        });
    }


    static createTag(tagData) {
        return this._enqueue(tx => tx._createTag(tagData));
    }

    static updateTag(uuid, updates) {
        return this._enqueue(tx => tx._updateTag(uuid, updates));
    }

    static deleteTag(uuid) {
        return this._enqueue(tx => tx._deleteTag(uuid));
    }

    static async _createTag(tagData) {
        const tags = foundry.utils.deepClone(this.getTags());
        const uuid = tagData.uuid || `Tag.${foundry.utils.randomID()}`;
        if (!validTagId(uuid) || this.isTagDeleted(uuid)) throw new TypeError("Invalid or deleted tag UUID");
        // Concurrent recovery of the same imported tag must not overwrite edits.
        if (tags[uuid]) return tags[uuid];
        const now = Date.now();

        const newTag = {
            uuid,
            ...normalizeTagData(tagData),
            order: Object.keys(tags).length,
            createdAt: now,
            updatedAt: now
        };

        tags[uuid] = newTag;
        await this._writeTags(tags);
        this._emit("audioTaggerTagCreated", newTag);
        log(`Audio Tagger | Created tag: ${newTag.name}`);
        return newTag;
    }

    static async _updateTag(uuid, updates) {
        if (!validTagId(uuid)) throw new TypeError("Invalid tag UUID");
        const tags = foundry.utils.deepClone(this.getTags());
        const tag = tags[uuid];
        if (!tag) throw new Error(`Tag with UUID ${uuid} not found`);

        if (this._getWorldValue("palettePlacements") && typeof updates.isFolder === "boolean") {
            const nodes = this.getPalettePlacements();
            const node = nodes[uuid] || Object.values(nodes).find(node => node.tagUuid === uuid);
            if (node?.isFolder && !updates.isFolder) releasePlacementChildren(nodes, node.id);
            if (node) node.isFolder = updates.isFolder;
            await this._setWorldValue("palettePlacements", nodes);
        } else if (tag.isFolder && updates.isFolder === false) await this._releaseChildren(uuid, tags);
        if (!this._getWorldValue("palettePlacements") && !tag.isFolder && updates.isFolder === true) {
            const layout = this.getFolderLayout();
            delete layout.links[uuid];
            await this._setFolderLayout(layout);
        }
        const updatedTag = { ...tag, ...normalizeTagData({ ...tag, ...updates }), uuid, updatedAt: Date.now() };
        tags[uuid] = updatedTag;
        await this._writeTags(tags);
        this._emit("audioTaggerTagUpdated", updatedTag);
        log(`Audio Tagger | Updated tag: ${updatedTag.name}`);
        return updatedTag;
    }

    static async _deleteTag(uuid) {
        if (!validTagId(uuid)) throw new TypeError("Invalid tag UUID");
        const tags = foundry.utils.deepClone(this.getTags());
        if (!tags[uuid]) return false;

        const deletedTag = tags[uuid];
        if (this._getWorldValue("palettePlacements")) {
            const nodes = this.getPalettePlacements();
            for (const node of Object.values(nodes).filter(node => node.tagUuid === uuid)) {
                releasePlacementChildren(nodes, node.id);
                delete nodes[node.id];
            }
            await this._setWorldValue("palettePlacements", nodes);
        }
        if (!this._getWorldValue("palettePlacements")) await this._releaseChildren(uuid, tags, true);
        delete tags[uuid];

        // Keep a durable tombstone so stale document snapshots cannot resurrect it.
        await this._setWorldValue("deletedTags", { ...(this._draft.deletedTags || {}), [uuid]: true });
        await this._writeTags(tags);
        this._emit("audioTaggerTagDeleted", deletedTag);
        log(`Audio Tagger | Deleted tag: ${deletedTag.name}`);
        return true;
    }


    /**
     * Reorder tags based on new order from drag-and-drop.
     * @param {string[]} uuids - Array of tag UUIDs in new order
     * @returns {Promise<void>}
     */
    static reorderTags(uuids) { return this._enqueue(tx => tx._reorderTags(uuids)); }

    static async _reorderTags(uuids) {
        const tags = foundry.utils.deepClone(this.getTags());
        let changed = false;
        uuids.forEach((uuid, index) => {
            if (tags[uuid] && tags[uuid].order !== index) {
                tags[uuid].order = index;
                tags[uuid].updatedAt = Date.now();
                changed = true;
            }
        });

        if (changed) await this._writeTags(tags);
        log("Audio Tagger | Tags reordered");
    }

    /* -------------------------------------------- */
    /*  Color Preset Operations                     */
    /* -------------------------------------------- */

    static getColorPresets() {
        const presets = game.settings.get(MODULE_ID, SETTING_PRESETS);
        // Ensure we always return an array (handle migration from Object to Array)
        if (Array.isArray(presets)) return presets.map(color => normalizeHexColor(color));
        return this.DEFAULT_PRESETS;
    }

    static async saveColorPresets(presets) {
        if (!Array.isArray(presets)) throw new TypeError("Invalid color presets");
        presets = presets.map(color => normalizeHexColor(color));
        await game.settings.set(MODULE_ID, SETTING_PRESETS, presets);
        log(`Audio Tagger | Saved ${presets.length} color presets`);
    }

    /* -------------------------------------------- */
    /*  Collapsed State                             */
    /* -------------------------------------------- */

    static isCollapsed() {
        try {
            return game.settings.get(MODULE_ID, SETTING_COLLAPSED);
        } catch (e) {
            // Setting not yet registered, return default
            return true;
        }
    }

    static async setCollapsed(collapsed) {
        await game.settings.set(MODULE_ID, SETTING_COLLAPSED, collapsed);
    }

    /* -------------------------------------------- */
    /*  Reset & Initialization                       */
    /* -------------------------------------------- */


    static async resetToDefaults() {
        const removed = await this._enqueue(async tx => {
            const ids = Object.keys(tx.getTags());
            const deleted = { ...tx._draft.deletedTags };
            for (const id of ids) deleted[id] = true;
            await tx._setWorldValue("deletedTags", deleted);
            await tx._createDefaults();
            return ids;
        });
        // The durable tombstones make interrupted cleanup retryable on next startup.
        try { await this.cleanupAssignments?.(new Set(removed)); }
        catch (error) {
            console.error("Audio Tagger | Reset cleanup incomplete", error);
            ui.notifications.error(game.i18n.localize("AUDIO_TAGGER.CleanupPending"));
            return;
        }
        if (this.areNotificationsEnabled()) ui.notifications.info(game.i18n.localize("AUDIO_TAGGER.Settings.TagsReset"));
    }

    static async initializeDefaultTags() {
        if (!this._settingsRegistered) {
            console.warn("Audio Tagger | Settings not registered, registering now...");
            this.registerSettings();
        }

        try {
            let tags = this.getTags();
            if (needsMigration(tags)) {
                log("Audio Tagger | Migrating tags...");
                await this._enqueue(tx => tx._writeTags(migrateTags(tx.getTags())));
                return;
            }

            if (Object.keys(tags).length > 0) return;

            await this._enqueue(async tx => {
                if (!Object.keys(tx.getTags()).length) await tx._createDefaults();
            });
            log(`Audio Tagger | Created ${this.DEFAULT_TAGS.length} default tags`);
        } catch (error) {
            console.error("Audio Tagger | Error during initialization:", error);
            // A transient write failure must never erase an existing world.
            ui.notifications.error(game.i18n.localize("AUDIO_TAGGER.ErrorSaving"));
        }
    }

    static async _createDefaults() {
        await this._setWorldValue("palettePlacements", null);
        const showIcons = game.settings.get(MODULE_ID, SETTING_DEFAULT_TAG_ICONS);
        const now = Date.now();
        const tags = {};
        for (const [order, data] of this.DEFAULT_TAGS.entries()) {
            const uuid = `Tag.${foundry.utils.randomID()}`;
            tags[uuid] = { ...data, uuid, icon: showIcons ? data.icon : "",
                isFolder: false, order, createdAt: now, updatedAt: now };
        }
        await this._writeTags(tags);
        await this._setTagHierarchy({});
        await this._setFolderLayout({ links: {}, order: {} });
        for (const tag of Object.values(tags)) this._emit("audioTaggerTagCreated", tag);
    }


    /**
     * Check if notifications are enabled.
     * @returns {boolean}
     */
    static areNotificationsEnabled() {
        try {
            return game.settings.get(MODULE_ID, SETTING_NOTIFICATIONS);
        } catch (e) {
            // Setting not yet registered, return default
            return true;
        }
    }


    /* -------------------------------------------- */
    /*  Sort Mode Operations                        */
    /* -------------------------------------------- */

    /**
     * Get the current sort mode.
     * @returns {string}
     */
    static getSortMode() {
        try {
            return game.settings.get(MODULE_ID, SETTING_SORT_MODE);
        } catch (e) {
            return "order";
        }
    }

    /**
     * Set the sort mode.
     * @param {string} mode - The sort mode to set
     */
    static async setSortMode(mode) {
        await game.settings.set(MODULE_ID, SETTING_SORT_MODE, mode);
    }

    static getCompactFolders() {
        return game.settings.get(MODULE_ID, SETTING_COMPACT_FOLDERS) || [];
    }

    static setFolderCompact(uuid, compact) {
        const result = this._preferenceWrites.catch(() => {}).then(async () => {
            const folders = new Set(this.getCompactFolders());
            if (compact) folders.add(uuid);
            else folders.delete(uuid);
            await game.settings.set(MODULE_ID, SETTING_COMPACT_FOLDERS, [...folders]);
        });
        this._preferenceWrites = result;
        return result;
    }


}
