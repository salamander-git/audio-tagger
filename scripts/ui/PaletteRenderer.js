import { TagManager } from "../core/TagManager.js";
import { TagEditorDialog } from "./TagEditorDialog.js";
import { TagAssignmentManager } from "../features/TagAssignmentManager.js";
import { TagWizard } from "../features/TagWizard.js";
import { AudioPlaybackManager } from "../features/AudioPlaybackManager.js";
import { SearchIntegration } from "../features/SearchIntegration.js";
import { PaletteDrag } from "./PaletteDrag.js";
import { AudioSearchChips } from "./AudioSearchChips.js";
import { toElement, MODULE_ID, SETTING_SHOW_PALETTE_SEARCH } from "../core/constants.js";
import { FoundryCompat } from "../core/FoundryCompat.js";

/**
 * Handles rendering and interaction for the Tag Palette UI.
 * Each directory application owns its DOM, Sortables and drag lifecycle.
 */
export class PaletteRenderer extends PaletteDrag {
    static instances = new Map();

    static render(html, app = html) {
        let view = this.instances.get(app);
        if (!view) {
            view = new PaletteRenderer();
            this.instances.set(app, view);
        }
        view._app = app;
        view._render(html);
    }

    static close(app) {
        const view = this.instances.get(app);
        view?.destroy();
        this.instances.delete(app);
    }

    // View state persists across Foundry's partial renders.
    _currentSortMode = null; // Will be loaded from settings
    _elements = null;
    _containerSizes = new Map(); // For anti-shift mechanism
    static _activePlaybackMode = null; // Set by keybindings: "first", "last", "random"
    static _heldModes = new Set();
    static setPlaybackMode(mode, held) {
        this._heldModes.delete(mode);
        if (held) this._heldModes.add(mode);
        this._activePlaybackMode = [...this._heldModes].at(-1) || null;
    }
    static resetPlaybackMode() { this._heldModes.clear(); this._activePlaybackMode = null; }
    _renderedRevision = -1;
    _paletteQuery = "";

    _paletteStructure = null;
    _chips = new AudioSearchChips();
    get _audioFilters() { return this._chips.filters; }
    _renderAudioFilters() { this._chips.render(this._app, this._elements.html); }

    /**
     * Render the palette into the Playlist Directory.
     * Called from renderPlaylistDirectory hook.
     * @param {HTMLElement} html - The playlist directory element
     */
    _render(html) {
        // Only GMs can see the palette
        if (!game.user.isGM) return;

        const element = toElement(html);
        const anchor = FoundryCompat.paletteAnchor(element);
        const current = element.querySelector("#audio-tagger-palette");
        if (current && anchor && anchor.nextElementSibling !== current) anchor.after(current);
        element.classList.add("audio-tagger-directory");
        // Foundry owns the directory DOM. Never cancel its renders. If it
        // replaced the palette, cancel our drag and initialize the new DOM.
        if ((this._isSaving || this._dragContext) && this._elements?.palette?.isConnected
            && element.contains(this._elements.palette)) {
            this._renderAudioFilters();
            this._pendingRender = element;
            return;
        }
        if (this._elements?.palette?.isConnected && element.contains(this._elements.palette)
            && this._renderedRevision === TagManager.revision
            && this._currentSortMode === TagManager.getSortMode()) {
            if (this._renderedPreferenceRevision !== TagManager.preferenceRevision) {
                this._compactFolders = new Set(TagManager.getCompactFolders());
                this._applyPaletteFilter();
                this._renderedPreferenceRevision = TagManager.preferenceRevision;
            }
            this._syncPaletteSearch();
            this._renderAudioFilters();
            return;
        }
        const structure = TagManager.paletteSignature();
        if (this._renderedRevision >= 0 && current && current === this._elements?.palette && structure === this._paletteStructure) {
            this._compactFolders = new Set(TagManager.getCompactFolders());
            this._applyPaletteFilter();
            this._syncPaletteSearch();
            this._renderAudioFilters();
            this._renderedRevision = TagManager.revision;
            return;
        }
        this._destroySortables();

        // Remove existing palette to prevent duplication
        const existing = element.querySelector("#audio-tagger-palette");
        const placementPath = node => {
            const path = [];
            for (let item = node?.closest(".audio-tagger-item"); item; item = item.parentElement?.closest(".audio-tagger-item")) path.push(item.dataset.placementId);
            return JSON.stringify(path);
        };
        const active = element.ownerDocument.activeElement;
        const focus = existing?.contains(active) ? {
            selector: active.matches(".at-palette-query") ? ".at-palette-query" : null,
            uuid: active.closest(".audio-tagger-item")?.dataset.uuid,
            path: placementPath(active),
            action: active.dataset.action,
            toggle: active.matches(".at-folder-toggle-button"),
            keyboard: active.matches(":focus-visible"),
            start: active.selectionStart, end: active.selectionEnd
        } : null;
        const scrollTop = this._elements?.list?.scrollTop || 0;
        if (existing) existing.remove();

        const globalVolume = anchor;
        if (!globalVolume) {
            console.warn("Audio Tagger | Could not find insertion point in Playlist Directory");
            return;
        }

        const paletteHTML = this._buildPaletteHTML();
        globalVolume.insertAdjacentHTML("afterend", paletteHTML);

        // Cache elements
        this._elements = {
            html: element,
            palette: element.querySelector("#audio-tagger-palette"),
            list: element.querySelector("#at-list"),
            counter: element.querySelector("#at-count"),
            spoiler: element.querySelector("#at-spoiler"),
            header: element.querySelector("#at-header"),
            toggleIcon: element.querySelector("#at-toggle-icon"),
            addBtn: element.querySelector("#at-add-btn"),
            wizardBtn: element.querySelector("#at-wizard-btn"),
            sortBtn: element.querySelector("#at-sort-btn"),
            refreshBtn: element.querySelector("#at-rest-btn")
        };

        // Sort mode is shared by this client's directory views.
        this._currentSortMode = TagManager.getSortMode();

        this._renderTags(true);
        this._elements.list.scrollTop = scrollTop;
        this._attachListeners();
        this._renderAudioFilters();
        this._updateSortIcon(); // Sync icon with current mode
        this._renderedRevision = TagManager.revision;
        this._paletteStructure = structure;
        this._syncPaletteSearch();
        // Mouse clicks must not become keyboard focus when their old DOM is
        // replaced: that would keep the hover controls visible indefinitely.
        if (focus && (focus.selector || focus.keyboard)) {
            const target = focus.selector ? this._elements.palette.querySelector(focus.selector)
                : [...this._elements.list.querySelectorAll(".audio-tagger-item")].find(el => el.dataset.uuid === focus.uuid && placementPath(el) === focus.path)
                    ?.querySelector(focus.action ? `[data-action="${focus.action}"]`
                        : focus.toggle ? ".at-folder-toggle-button" : ".at-tag-name");
            target?.focus({ preventScroll: true });
            if (focus.start != null && target?.setSelectionRange) {
                try { target.setSelectionRange(focus.start, focus.end); } catch { /* search inputs vary by browser */ }
            }
        }


    }

    /**
     * Update the sort button icon to reflect current mode.
     * @private
     */
    _updateSortIcon() {
        const icons = {
            "order": "fa-grip-vertical",
            "name-asc": "fa-sort-alpha-down",
            "name-desc": "fa-sort-alpha-up",
            "color-brightness-dark": "fa-moon",
            "color-brightness": "fa-sun"
        };
        const { sortBtn } = this._elements;
        if (sortBtn) {
            sortBtn.querySelector("i").className = `fas ${icons[this._currentSortMode] || "fa-sort-alpha-down"}`;
            const names = { order: "SortByOrder", "name-asc": "SortByNameAsc", "name-desc": "SortByNameDesc",
                "color-brightness-dark": "SortByBrightnessDark", "color-brightness": "SortByBrightnessLight" };
            sortBtn.title = game.i18n.localize(`AUDIO_TAGGER.${names[this._currentSortMode] || "SortByOrder"}`);
        }
    }

    destroy() {
        this._destroySortables();
        this._chips.destroy();
        this._elements?.palette?.remove();
        this._elements = null;
        this._pendingRender = null;
    }

    /**
     * Build the palette HTML structure.
     * @returns {string}
     * @private
     */
    _buildPaletteHTML() {
        const isCollapsed = TagManager.isCollapsed();
        const tags = TagManager.getSortedTags();

        return `
            <div class="audio-tagger-container" id="audio-tagger-palette">
                <button type="button" class="audio-tagger-header" id="at-header" aria-expanded="${!isCollapsed}">
                    <span>${game.i18n.localize("AUDIO_TAGGER.Title")}</span>
                    <i class="fas fa-chevron-up audio-tagger-toggle-icon ${isCollapsed ? 'collapsed' : ''}" id="at-toggle-icon"></i>
                </button>
                
                <section class="audio-tagger-spoiler ${isCollapsed ? 'collapsed' : ''}" id="at-spoiler">
                    <div class="at-palette-search">
                        <input type="search" class="at-palette-query" value="${foundry.utils.escapeHTML(this._paletteQuery)}" aria-label="${game.i18n.localize("AUDIO_TAGGER.FindPaletteTag")}" placeholder="${game.i18n.localize("AUDIO_TAGGER.FindPaletteTag")}">
                        <button type="button" class="at-clear-palette-query" title="${game.i18n.localize("AUDIO_TAGGER.ClearPaletteSearch")}"><i class="fas fa-times"></i></button>
                    </div>
                    <div class="audio-tagger-list" id="at-list" tabindex="0" role="region" aria-label="${game.i18n.localize("AUDIO_TAGGER.Title")}"></div>
                    <div class="at-palette-search-hint" ${this._paletteQuery.trim() ? "" : "hidden"}>${game.i18n.localize("AUDIO_TAGGER.FilteredDragHint")}</div>
                    ${game.user.isGM ? `
                    <div class="audio-tagger-add-wrapper">
                        <button class="audio-tagger-add-button at-rest-button" id="at-rest-btn" title="${game.i18n.localize("AUDIO_TAGGER.RefreshTags")}">
                            <i class="fas fa-sync"></i>
                        </button>
                        <button class="audio-tagger-add-button" id="at-wizard-btn" title="${game.i18n.localize("AUDIO_TAGGER.TagWizard")}">
                            <i class="fas fa-wand-magic-sparkles"></i>
                            <span class="at-wizard-label">${game.i18n.localize("AUDIO_TAGGER.TagWizard")}</span>
                        </button>
                        <button type="button" class="audio-tagger-add-button at-wizard-cancel" hidden title="${game.i18n.localize("AUDIO_TAGGER.CancelWizard")}"><i class="fas fa-undo"></i></button>
                        <button class="audio-tagger-add-button" id="at-add-btn" title="${game.i18n.localize("AUDIO_TAGGER.AddTag")}">
                            <i class="fas fa-plus"></i>
                            ${game.i18n.localize("AUDIO_TAGGER.CreateTag")}
                        </button>
                        <button class="audio-tagger-add-button at-sort-button" id="at-sort-btn" title="${game.i18n.localize("AUDIO_TAGGER.SortTags")}">
                            <i class="fas fa-sort-alpha-down"></i>
                        </button>
                    </div>
                    ` : ''}
                    <footer class="audio-tagger-counter">
                        ${game.i18n.localize("AUDIO_TAGGER.TagCount")}: <span id="at-count">${tags.length}</span>
                    </footer>
                </section>
            </div>
        `;
    }

    /**
     * Render tags into the list based on the current sort mode.
     * Supports hierarchical folder structure.
     * @private
     */
    _renderTags(force = false) {
        if (!this._elements) return;
        if (!force && (this._isSaving || this._dragContext)) {
            this._pendingRender = this._elements.html;
            this._renderedRevision = -1;
            return;
        }
        const { list, counter } = this._elements;
        if (!list) return;

        const allTags = TagManager.getSortedTags(this._currentSortMode);
        const nodes = TagManager.getPalettePlacements();
        this._placementCounts = new Map();
        for (const node of Object.values(nodes)) this._placementCounts.set(node.tagUuid, (this._placementCounts.get(node.tagUuid) || 0) + 1);
        const hierarchy = Object.fromEntries(Object.values(nodes).map(node => [node.id, node.parentId]));
        const tagsMap = new Map(allTags.map(t => [t.uuid, t]));
        const ranks = new Map(allTags.map((value, index) => [value.uuid, index]));
        this._destroySortables();
        this._childrenByParent = new Map();
        for (const node of Object.values(nodes)) {
            const tag = { ...tagsMap.get(node.tagUuid), isFolder: node.isFolder, placementId: node.id, placementOrder: node.order };
            if (!this._childrenByParent.has(node.parentId)) this._childrenByParent.set(node.parentId, []);
            this._childrenByParent.get(node.parentId).push(tag);
        }
        for (const children of this._childrenByParent.values()) children.sort((a, b) => this._currentSortMode === "order"
            ? a.placementOrder - b.placementOrder : ranks.get(a.uuid) - ranks.get(b.uuid));
        const rootTags = this._childrenByParent.get("") || [];
        this._compactFolders = new Set(TagManager.getCompactFolders());
        this._renderedPreferenceRevision = TagManager.preferenceRevision;
        const scrollTop = list.scrollTop;
        list.innerHTML = "";
        const fragment = this._elements.html.ownerDocument.createDocumentFragment();
        const isGM = game.user.isGM;

        for (const tag of rootTags) {
            const tagEl = this._createTagElement(tag, hierarchy, isGM);
            fragment.appendChild(tagEl);
        }

        list.appendChild(fragment);
        this._applyPaletteFilter();
        list.scrollTop = scrollTop;
        if (counter) counter.textContent = allTags.length;
        this._initSortable();
        this._paletteStructure = TagManager.paletteSignature();
    }

    _applyPaletteFilter() {
        const query = this._paletteQuery.trim().toLocaleLowerCase();
        const visit = (item, inheritedMatch = false) => {
            const ownMatch = item.dataset.tagName.toLocaleLowerCase().includes(query);
            const children = item.querySelector(":scope > .at-folder-children");
            let childMatch = false;
            for (const child of children?.children || []) childMatch = visit(child, inheritedMatch || ownMatch) || childMatch;
            const visible = !query || inheritedMatch || ownMatch || childMatch;
            item.hidden = !visible;
            if (children) {
                const compact = !query && this._compactFolders.has(item.dataset.placementId);
                item.classList.toggle("at-folder-compact", compact);
                item.querySelector(":scope > .at-item-content > .at-folder-toggle-button")?.setAttribute("aria-expanded", String(!compact));
            }
            return visible;
        };
        const list = this._elements.list;
        let any = false;
        for (const item of list.children) if (item.classList.contains("audio-tagger-item")) any = visit(item) || any;
        const existing = list.querySelector(":scope > .at-palette-empty");
        if (any) existing?.remove();
        else if (!existing) {
            const empty = list.ownerDocument.createElement("p");
            empty.className = "at-palette-empty";
            empty.textContent = game.i18n.localize("AUDIO_TAGGER.PaletteNoResults");
            list.append(empty);
        }
        for (const sortable of this._sortables) sortable.option("disabled", !!query);
    }

    _syncPaletteSearch() {
        const visible = game.settings.get(MODULE_ID, SETTING_SHOW_PALETTE_SEARCH) !== false;
        const search = this._elements.palette.querySelector(".at-palette-search");
        if (search.hidden !== !visible) search.hidden = !visible;
        if (!visible && this._paletteQuery) {
            this._paletteQuery = "";
            this._elements.palette.querySelector(".at-palette-query").value = "";
            this._elements.palette.querySelector(".at-palette-search-hint").hidden = true;
            this._applyPaletteFilter();
        }
    }

    /**
     * Create a tag element, including nested children if it's a folder.
     * @param {Object} tag - The tag data
     * @param {Object} hierarchy - The hierarchy map
     * @param {boolean} isGM - Whether user is GM
     * @returns {HTMLElement}
     * @private
     */
    _createTagElement(tag, hierarchy, isGM) {
        const tagEl = this._elements.html.ownerDocument.createElement("div");
        tagEl.className = "audio-tagger-item";
        tagEl.dataset.uuid = tag.uuid;
        tagEl.dataset.placementId = tag.placementId;
        tagEl.dataset.tagName = tag.name;
        tagEl.title = game.i18n.localize("AUDIO_TAGGER.TagGestureHint");

        if (tag.isFolder) {
            tagEl.classList.add("at-folder");
            tagEl.classList.toggle("at-folder-compact", this._compactFolders.has(tag.placementId));
        }

        tagEl.style.backgroundColor = tag.backgroundColor;
        tagEl.style.color = tag.textColor;

        // Build content wrapper
        const contentEl = this._elements.html.ownerDocument.createElement("div");
        contentEl.className = "at-item-content";
        contentEl.innerHTML = `
            ${tag.isFolder ? `<button type="button" class="at-folder-toggle-button" aria-expanded="${!this._compactFolders.has(tag.placementId)}" title="${game.i18n.localize("AUDIO_TAGGER.ToggleFolderView")}"><i class="fas ${this._compactFolders.has(tag.placementId) ? "fa-chevron-right" : "fa-chevron-down"}"></i></button><span class="at-folder-icon"><i class="fas fa-folder"></i></span>` : ""}
            ${tag.icon ? `<span class="at-tag-icon">${foundry.utils.escapeHTML(tag.icon)}</span>` : ""}
            <span class="at-tag-name" role="button" tabindex="0">${foundry.utils.escapeHTML(tag.name)}</span>
            ${tag.isFolder ? `<span class="at-folder-count">${(this._childrenByParent.get(tag.placementId) || []).length}</span>` : ""}
            ${isGM ? `
            <button type="button" class="audio-tagger-btn edit-btn" data-action="editTag" title="${game.i18n.localize("AUDIO_TAGGER.EditTag")}">
                <i class="fas fa-pencil"></i>
            </button>
            <button type="button" class="audio-tagger-btn delete-btn" data-action="deleteTag" title="${game.i18n.localize(hierarchy[tag.placementId] || this._placementCounts.get(tag.uuid) > 1 ? "AUDIO_TAGGER.RemovePlacement" : "AUDIO_TAGGER.DeleteTag")}">
                <i class="fas fa-times"></i>
            </button>
            ` : ""}
        `;
        tagEl.appendChild(contentEl);

        // If it's a folder, create children container and populate
        if (tag.isFolder) {
            const childrenContainer = this._elements.html.ownerDocument.createElement("div");
            childrenContainer.className = "at-folder-children";

            // Find children of this folder
            const children = this._childrenByParent.get(tag.placementId) || [];
            childrenContainer.title = children.map(child => child.name).join(", ");

            for (const childTag of children) {
                const childEl = this._createTagElement(childTag, hierarchy, isGM);
                childrenContainer.appendChild(childEl);
            }

            tagEl.appendChild(childrenContainer);
        }

        return tagEl;
    }

    /**
     * Cycle through sort modes and re-render tags.
     * @private
     */
    async _cycleSortMode() {
        const modes = ["order", "name-asc", "name-desc", "color-brightness-dark", "color-brightness"];
        const currentIndex = modes.indexOf(this._currentSortMode);
        this._currentSortMode = modes[(currentIndex + 1) % modes.length];

        // Save sort mode to settings
        await TagManager.setSortMode(this._currentSortMode);
        TagManager.requestRender();

        this._updateSortIcon();
        this._renderTags();

        const modeNames = {
            "order": "AUDIO_TAGGER.SortByOrder",
            "name-asc": "AUDIO_TAGGER.SortByNameAsc",
            "name-desc": "AUDIO_TAGGER.SortByNameDesc",
            "color-brightness-dark": "AUDIO_TAGGER.SortByBrightnessDark",
            "color-brightness": "AUDIO_TAGGER.SortByBrightnessLight"
        };
        if (TagManager.areNotificationsEnabled()) {
            ui.notifications.info(game.i18n.localize(modeNames[this._currentSortMode]));
        }
    }

    /**
     * Attach event listeners to the palette UI.
     * @private
     */
    _attachListeners() {
        const { header, spoiler, toggleIcon, wizardBtn, addBtn, refreshBtn, sortBtn, list } = this._elements;
        const queryInput = this._elements.palette.querySelector(".at-palette-query");
        this._elements.palette.querySelector(".at-wizard-cancel")?.addEventListener("click", event => {
            event.stopPropagation(); TagWizard.cancel();
        });
        list.addEventListener("keydown", event => {
            if (event.target.matches(".at-tag-name") && ["Enter", " "].includes(event.key)) {
                event.preventDefault(); event.stopPropagation();
                event.target.dispatchEvent(new event.target.ownerDocument.defaultView.MouseEvent("click", {
                    bubbles: true, altKey: event.altKey
                }));
            }
        });
        const updateQuery = () => {
            this._paletteQuery = queryInput.value;
            this._elements.palette.querySelector(".at-palette-search-hint").hidden = !this._paletteQuery.trim();
            this._applyPaletteFilter();
        };
        queryInput.addEventListener("input", updateQuery);
        queryInput.addEventListener("keydown", event => event.stopPropagation());
        this._elements.palette.querySelector(".at-clear-palette-query").addEventListener("click", () => {
            queryInput.value = ""; updateQuery(); queryInput.focus();
        });

        header.addEventListener("click", () => {
            const isCollapsed = spoiler.classList.toggle("collapsed");
            toggleIcon.classList.toggle("collapsed");
            header.setAttribute("aria-expanded", String(!isCollapsed));
            TagManager.setCollapsed(isCollapsed);
        });

        // GM-only buttons
        if (game.user.isGM) {
            wizardBtn?.addEventListener("click", (e) => {
                e.stopPropagation();
                TagWizard.toggle();
            });

            addBtn?.addEventListener("click", async (e) => {
                e.stopPropagation();
                await TagEditorDialog.open();
            });

            refreshBtn?.addEventListener("click", async (e) => {
                e.stopPropagation();
                if (refreshBtn.disabled) return;
                refreshBtn.disabled = true;
                refreshBtn.querySelector("i").classList.add("fa-spin");

                try {
                    // Batch recover
                    for (const playlist of game.playlists) {
                        await TagAssignmentManager.recoverTags(playlist);
                        for (const sound of playlist.sounds) {
                            await TagAssignmentManager.recoverTags(sound);
                        }
                    }

                    TagManager.requestRender();
                    if (TagManager.areNotificationsEnabled()) {
                        ui.notifications.info(game.i18n.localize("AUDIO_TAGGER.TagsRefreshed"));
                    }
                } catch (error) {
                    console.error("Audio Tagger | Tag recovery failed", error);
                    ui.notifications.error(game.i18n.localize("AUDIO_TAGGER.ErrorSaving"));
                } finally {
                    refreshBtn.disabled = false;
                    refreshBtn.querySelector("i").classList.remove("fa-spin");
                }
            });

            sortBtn?.addEventListener("click", (e) => {
                e.stopPropagation();
                this._cycleSortMode();
            });
        }

        list.addEventListener("click", async (e) => {
            if (Date.now() < this._suppressClickUntil) { e.preventDefault(); e.stopPropagation(); return; }
            const item = e.target.closest(".audio-tagger-item");
            if (!item) return;

            const tag = TagManager.getTag(item.dataset.uuid);
            if (!tag) return;

            if (e.target.closest(".at-folder-toggle-button")) {
                e.stopPropagation();
                if (this._paletteQuery.trim()) return;
                await TagManager.setFolderCompact(item.dataset.placementId, !item.classList.contains("at-folder-compact"));
                return;
            }

            // GM-only: edit and delete buttons
            if (game.user.isGM) {
                const editBtn = e.target.closest(".edit-btn");
                const deleteBtn = e.target.closest(".delete-btn");

                if (editBtn) {
                    e.stopPropagation();
                    await TagEditorDialog.open(tag, item.dataset.placementId);
                    return;
                } else if (deleteBtn) {
                    e.stopPropagation();
                    const parent = item.parentElement.closest(".at-folder");
                    if (parent || this._placementCounts.get(tag.uuid) > 1) await TagManager.removePalettePlacement(item.dataset.placementId);
                    else await this._handleDelete(tag);
                    return;
                }
            }

            // Click on tag itself
            e.stopPropagation();

            if (e.altKey) {
                if (SearchIntegration.available === false) {
                    ui.notifications.warn(game.i18n.localize("AUDIO_TAGGER.SearchUnavailable"));
                    return;
                }
                this._audioFilters.add(tag.uuid);
                this._renderAudioFilters();
                return;
            }

            // Explicit modes override the default random playback.
            {
                // Trigger audio playback with the active mode
                try {
                    const path = [];
                    for (let node = item; node; node = node.parentElement?.closest(".audio-tagger-item")) path.push(node.dataset.uuid);
                    await AudioPlaybackManager.playByMode(tag.uuid, PaletteRenderer._activePlaybackMode || "random", path);
                } catch (error) {
                    console.error("Audio Tagger | Playback failed", error);
                    ui.notifications.error(game.i18n.localize("AUDIO_TAGGER.ErrorPlayback"));
                }
                return;
            }

        });
    }

    /**
     * Handle the tag deletion confirmation and process.
     * @param {object} tag - The tag to delete
     * @private
     */
    async _handleDelete(tag) {
        const documents = TagAssignmentManager.getDocumentsWithTag(tag.uuid);
        let content = `<p>${game.i18n.format("AUDIO_TAGGER.DeleteConfirmContent", {
            name: foundry.utils.escapeHTML(tag.name)
        })}</p>`;
        const nodes = TagManager.getPalettePlacements();
        const parents = new Set(Object.values(nodes).filter(node => node.tagUuid === tag.uuid).map(node => node.parentId));
        const placements = [...parents].map(id => id ? TagManager.getTag(nodes[id]?.tagUuid)?.name
            : game.i18n.localize("AUDIO_TAGGER.PaletteRoot")).filter(Boolean);
        content += `<p>${game.i18n.format("AUDIO_TAGGER.DeletePlacements", {
            names: foundry.utils.escapeHTML(placements.join(", "))
        })}</p>`;

        if (documents.length > 0) {
            // Count playlists and sounds separately for clarity
            const playlists = documents.filter(d => d.documentName === "Playlist").length;
            const sounds = documents.filter(d => d.documentName === "PlaylistSound").length;

            content += `
                <div class="audio-tagger-alert warning">
                    <i class="fas fa-exclamation-triangle"></i>
                    <div>
                        <strong>${game.i18n.localize("AUDIO_TAGGER.TagInUseWarning")}</strong>
                        <p>${game.i18n.format("AUDIO_TAGGER.TagInUseDetails", { playlists, sounds })}</p>
                    </div>
                </div>
            `;
        }

        const confirmed = await foundry.applications.api.DialogV2.confirm({
            window: {
                title: game.i18n.localize("AUDIO_TAGGER.DeleteConfirmTitle"),
                icon: "fas fa-trash"
            },
            content,
            modal: false,
            classes: ["audio-tagger-dialog"]
        });

        if (confirmed) {
            await TagManager.deleteTag(tag.uuid);
            if (TagManager.areNotificationsEnabled()) {
                ui.notifications.info(game.i18n.localize("AUDIO_TAGGER.TagDeleted"));
            }
        }
    }
}
