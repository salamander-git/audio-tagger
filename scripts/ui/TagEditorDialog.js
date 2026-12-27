import { TagManager } from "../core/TagManager.js";
import { normalizeHexColor, DEFAULT_BG_COLOR, DEFAULT_TEXT_COLOR, EMOJI_CATEGORIES } from "../core/constants.js";

/**
 * TagEditorDialog - Dialog for creating and editing tags using DialogV2.
 */
export class TagEditorDialog {

    /**
     * Opens the tag editor dialog.
     * @param {object|null} tag - Existing tag to edit, or null for a new tag.
     * @returns {Promise<object|null>} The created/updated tag object or null if cancelled.
     */
    static async open(tag = null, placementId = null) {
        if (tag && !placementId) {
            const nodes = TagManager.getPalettePlacements();
            placementId = nodes[tag.uuid]?.id || Object.values(nodes).find(node => node.tagUuid === tag.uuid)?.id || null;
        }
        const isCreating = !tag;
        const presets = TagManager.getColorPresets();
        const tagData = {
            uuid: tag?.uuid,
            name: tag?.name || "",
            icon: tag?.icon || "",
            isFolder: (placementId ? TagManager.getPlacement(placementId)?.isFolder : tag?.isFolder) || false,
            placementId,
            backgroundColor: tag?.backgroundColor || DEFAULT_BG_COLOR,
            textColor: tag?.textColor || DEFAULT_TEXT_COLOR
        };

        const content = await this._buildContent(tagData, presets);

        return new Promise((resolve) => {
            let dialogInstance = null;
            let resolved = false;
            let saving = false;
            let cleanupListeners = null;
            const settle = result => {
                if (resolved) return;
                resolved = true;
                resolve(result);
            };

            const dialogConfig = {
                window: {
                    title: game.i18n.localize(isCreating ? "AUDIO_TAGGER.CreateTag" : "AUDIO_TAGGER.EditTag"),
                    icon: "fas fa-tag"
                },
                position: { width: 420 },
                form: { closeOnSubmit: false },
                content: content,
                buttons: [
                    {
                        action: "save",
                        label: game.i18n.localize("AUDIO_TAGGER.Save"),
                        icon: "fas fa-save",
                        default: true,
                        callback: async () => {
                            if (saving || resolved) return;
                            saving = true;
                            try {
                                const result = await this._handleSave(dialogInstance.element, tag, placementId);
                                if (!result) return;
                                settle(result);
                                await dialogInstance.close();
                            } finally { saving = false; }
                        }
                    },
                    {
                        action: "cancel",
                        label: game.i18n.localize("AUDIO_TAGGER.Cancel"),
                        icon: "fas fa-times",
                        callback: () => dialogInstance.close()
                    }
                ]
            };

            dialogInstance = new foundry.applications.api.DialogV2(dialogConfig);

            dialogInstance.addEventListener("close", () => {
                cleanupListeners?.();
                settle(null);
            }, { once: true });

            // Attach listeners after render
            dialogInstance.addEventListener("render", (event) => {
                const element = dialogInstance.element;
                if (element) {
                    cleanupListeners?.();
                    cleanupListeners = this._attachEventListeners(element);
                    element.querySelector("#tagName")?.focus();
                }
            });

            dialogInstance.render({ force: true });
        });
    }

    /**
     * Builds the dialog's HTML content.
     * @private
     */
    static _buildContent(tagData, presets) {
        tagData = { ...tagData, name: typeof tagData.name === "string" ? tagData.name : "",
            icon: typeof tagData.icon === "string" ? tagData.icon : "",
            backgroundColor: normalizeHexColor(tagData.backgroundColor, DEFAULT_BG_COLOR),
            textColor: normalizeHexColor(tagData.textColor, DEFAULT_TEXT_COLOR) };
        presets = presets.map(color => normalizeHexColor(color));
        const presetsHTML = presets.map(color =>
            `<button type="button" class="audio-tagger-color-preset" style="background-color: ${color}" data-color="${color}" aria-label="${color.toUpperCase()}"></button>`
        ).join("");

        const iconPickerHTML = this._buildEmojiPickerHTML(tagData.icon);

        return `
            <div class="audio-tagger-dialog-content">
                <div class="audio-tagger-form-row">
                    <label for="tagName">${game.i18n.localize("AUDIO_TAGGER.TagName")}</label>
                    <input type="text" id="tagName" name="name" value="${foundry.utils.escapeHTML(tagData.name)}" autocomplete="off" placeholder="${game.i18n.localize("AUDIO_TAGGER.EnterName")}">
                </div>
                <div class="audio-tagger-form-row">
                    <label for="tagIcon">${game.i18n.localize("AUDIO_TAGGER.TagIcon")}</label>
                    ${iconPickerHTML}
                </div>
                <div class="audio-tagger-form-row">
                    <label for="tagIsFolder">${game.i18n.localize("AUDIO_TAGGER.FolderMode")}</label>
                    <div class="at-folder-toggle">
                        <input type="checkbox" id="tagIsFolder" name="isFolder" ${tagData.isFolder ? "checked" : ""}>
                        <span class="hint">${game.i18n.localize("AUDIO_TAGGER.FolderModeHint")}</span>
                    </div>
                </div>
                <div class="audio-tagger-form-row">
                    <label>${game.i18n.localize("AUDIO_TAGGER.Preview")}</label>
                    <span class="audio-tagger-preview" id="tagPreview" style="background-color: ${tagData.backgroundColor}; color: ${tagData.textColor};">
                        <span id="iconPreview">${foundry.utils.escapeHTML(tagData.icon)}</span>
                        <span id="namePreview">${foundry.utils.escapeHTML(tagData.name || game.i18n.localize("AUDIO_TAGGER.Example"))}</span>
                    </span>
                </div>
                ${this._buildFolderChoices(tagData)}
                <div class="audio-tagger-form-row">
                    <label>
                        ${game.i18n.localize("AUDIO_TAGGER.ColorScheme")}
                        <button type="button" class="audio-tagger-preset-cog" id="presetCog" aria-label="${game.i18n.localize("AUDIO_TAGGER.ConfigurePalette")}" title="${game.i18n.localize("AUDIO_TAGGER.ConfigurePalette")}"><i class="fas fa-cog" aria-hidden="true"></i></button>
                    </label>
                    <div class="audio-tagger-palette-grid" id="colorPalette">${presetsHTML}</div>
                </div>
                ${this._renderColorPickerRow("bgPicker", "backgroundColor", tagData.backgroundColor, "AUDIO_TAGGER.BackgroundColor", "bgHex")}
                ${this._renderColorPickerRow("textPicker", "textColor", tagData.textColor, "AUDIO_TAGGER.TextColor", "textHex")}
            </div>
        `;
    }

    static _buildFolderChoices(tagData) {
        if (tagData.placementId) return "";
        const selected = tagData.uuid ? TagManager.getTagFolders(tagData.uuid) : [];
        const folders = Object.values(TagManager.getPalettePlacements()).filter(node => node.isFolder && node.tagUuid !== tagData.uuid)
            .map(node => ({ ...TagManager.getTag(node.tagUuid), uuid: node.id })).sort((a, b) => a.name.localeCompare(b.name));
        const escape = foundry.utils.escapeHTML;
        return `<fieldset class="at-folder-memberships" ${tagData.isFolder ? "hidden" : ""}>
            <legend>${game.i18n.localize("AUDIO_TAGGER.Folders")}</legend>
            <p class="hint">${game.i18n.localize("AUDIO_TAGGER.FolderMembershipHint")}</p>
            <label><input type="checkbox" name="at-root" ${!tagData.uuid || !TagManager.getTagParent(tagData.uuid) ? "checked" : ""}> ${game.i18n.localize("AUDIO_TAGGER.PaletteRoot")}</label>
            ${folders.map(folder => `<label><input type="checkbox" name="at-folder" value="${escape(folder.uuid)}" ${selected.includes(folder.uuid) ? "checked" : ""}> ${escape(folder.name)}</label>`).join("")}
        </fieldset>`;
    }

    /**
     * Build emoji picker HTML.
     * @private
     */
    static _buildEmojiPickerHTML(currentIcon) {
        currentIcon = typeof currentIcon === "string" ? currentIcon : "";
        let categoriesHTML = "";
        for (const [category, emojis] of Object.entries(EMOJI_CATEGORIES)) {
            const emojisHTML = emojis.map(item =>
                `<span class="at-emoji-option" data-emoji="${item.e}" data-keywords="${item.k}" data-category="${category.toLowerCase()}">${item.e}</span>`
            ).join("");
            categoriesHTML += `
                <div class="at-emoji-category" data-category="${category.toLowerCase()}">
                    <div class="at-emoji-category-name">${category}</div>
                    <div class="at-emoji-grid">${emojisHTML}</div>
                </div>
            `;
        }

        return `
            <div class="at-icon-picker">
                <button type="button" class="at-icon-toggle" id="iconToggle">
                    <span id="iconDisplay">${foundry.utils.escapeHTML(currentIcon || "➕")}</span>
                </button>
                <button type="button" class="at-icon-clear" id="iconClear" title="${game.i18n.localize("AUDIO_TAGGER.ClearIcon")}">
                    <i class="fas fa-times"></i>
                </button>
                <div class="at-icon-dropdown" id="iconDropdown">
                    <input type="text" class="at-icon-search" id="iconSearch" placeholder="${game.i18n.localize("AUDIO_TAGGER.SearchIcons")}" autocomplete="off">
                    <div class="at-icon-categories">
                        ${categoriesHTML}
                    </div>
                </div>
                <input type="hidden" id="tagIcon" name="icon" value="${foundry.utils.escapeHTML(currentIcon)}">
            </div>
        `;
    }

    /**
     * Helper to render a color picker row.
     * @private
     */
    static _renderColorPickerRow(id, name, value, labelKey, hexId) {
        return `
            <div class="audio-tagger-form-row">
                <label for="${id}">${game.i18n.localize(labelKey)}</label>
                <div class="audio-tagger-color-controls">
                    <input type="color" id="${id}" name="${name}" value="${value}">
                    <input type="text" id="${hexId}" value="${value.toUpperCase()}" maxlength="7" placeholder="#RRGGBB">
                </div>
            </div>
        `;
    }

    /**
     * Attaches event listeners to the dialog elements.
     * @private
     */
    static _attachEventListeners(element) {
        const nameInput = element.querySelector("#tagName");
        const iconInput = element.querySelector("#tagIcon");
        const iconDisplay = element.querySelector("#iconDisplay");
        const iconPreview = element.querySelector("#iconPreview");
        const namePreview = element.querySelector("#namePreview");
        const preview = element.querySelector("#tagPreview");
        element.querySelector("#tagIsFolder")?.addEventListener("change", event => {
            const choices = element.querySelector(".at-folder-memberships");
            if (choices) choices.hidden = event.target.checked;
        });
        const bgPicker = element.querySelector("#bgPicker");
        const textPicker = element.querySelector("#textPicker");
        const iconToggle = element.querySelector("#iconToggle");
        const iconDropdown = element.querySelector("#iconDropdown");
        const iconClear = element.querySelector("#iconClear");
        const iconSearch = element.querySelector("#iconSearch");

        let activeField = "bg";
        let focusTimeout;
        const ownerDocument = element.ownerDocument;

        const updatePreview = () => {
            if (namePreview) namePreview.textContent = nameInput.value || game.i18n.localize("AUDIO_TAGGER.Example");
            preview.style.backgroundColor = bgPicker.value;
            preview.style.color = textPicker.value;
        };

        const updateIcon = (emoji) => {
            iconInput.value = emoji;
            iconDisplay.textContent = emoji || "➕";
            if (iconPreview) iconPreview.textContent = emoji;
        };

        // Icon search filter - searches by category name and emoji keywords
        iconSearch?.addEventListener("input", (e) => {
            const query = e.target.value.toLowerCase().trim();
            const categories = iconDropdown.querySelectorAll(".at-emoji-category");

            categories.forEach(category => {
                const categoryName = category.dataset.category || "";
                const options = category.querySelectorAll(".at-emoji-option");
                let hasVisibleEmoji = false;

                if (!query) {
                    // Show all when no query
                    category.style.display = "";
                    options.forEach(opt => opt.style.display = "");
                } else if (categoryName.includes(query)) {
                    // Category name matches - show entire category
                    category.style.display = "";
                    options.forEach(opt => opt.style.display = "");
                    hasVisibleEmoji = true;
                } else {
                    // Search by emoji keywords
                    options.forEach(opt => {
                        const keywords = opt.dataset.keywords || "";
                        if (keywords.includes(query)) {
                            opt.style.display = "";
                            hasVisibleEmoji = true;
                        } else {
                            opt.style.display = "none";
                        }
                    });

                    // Show category only if it has visible emojis
                    category.style.display = hasVisibleEmoji ? "" : "none";
                }
            });
        });

        // Helper to show dropdown - moves to body for proper z-index
        const showDropdown = () => {
            const rect = iconToggle.getBoundingClientRect();

            // Move to body for proper layering
            ownerDocument.body.appendChild(iconDropdown);
            iconDropdown.classList.add("open");

            // Position below button, ensure stays in viewport
            const dropHeight = 400;
            const spaceBelow = ownerDocument.defaultView.innerHeight - rect.bottom;
            const top = spaceBelow > dropHeight ? rect.bottom + 4 : rect.top - dropHeight - 4;

            iconDropdown.style.top = `${Math.max(4, top)}px`;
            iconDropdown.style.left = `${Math.min(rect.left, ownerDocument.defaultView.innerWidth - 340)}px`;

            focusTimeout = setTimeout(() => iconSearch?.focus(), 50);
        };

        // Helper to hide dropdown - moves back to original position
        const hideDropdown = () => {
            iconDropdown.classList.remove("open");
            if (iconSearch) iconSearch.value = "";
            // Reset filter
            const categories = iconDropdown.querySelectorAll(".at-emoji-category");
            categories.forEach(cat => {
                cat.style.display = "";
                cat.querySelectorAll(".at-emoji-option").forEach(opt => opt.style.display = "");
            });
            // Move back to picker if in body
            const picker = element.querySelector(".at-icon-picker");
            if (iconDropdown.parentElement === ownerDocument.body && picker) {
                picker.appendChild(iconDropdown);
            }
        };

        // Icon picker toggle
        iconToggle?.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();

            if (iconDropdown.classList.contains("open")) {
                hideDropdown();
            } else {
                showDropdown();
            }
        });

        // Icon selection
        iconDropdown?.addEventListener("click", (e) => {
            const emoji = e.target.closest(".at-emoji-option");
            if (emoji) {
                updateIcon(emoji.dataset.emoji);
                hideDropdown();
            }
        });

        // Clear icon
        iconClear?.addEventListener("click", (e) => {
            e.preventDefault();
            updateIcon("");
        });

        // Close dropdown when clicking anywhere
        const closeOnClick = (e) => {
            if (!e.target.closest(".at-icon-dropdown") && !e.target.closest("#iconToggle")) {
                hideDropdown();
            }
        };
        ownerDocument.addEventListener("click", closeOnClick);

        element.addEventListener("input", (e) => {
            if (e.target.matches("#tagName")) updatePreview();
            if (e.target.matches("#bgPicker, #textPicker")) {
                const hexInput = e.target.id === "bgPicker" ? "#bgHex" : "#textHex";
                element.querySelector(hexInput).value = e.target.value.toUpperCase();
                updatePreview();
            }
            if (e.target.matches("#bgHex, #textHex")) {
                if (/^#[0-9A-F]{6}$/i.test(e.target.value)) {
                    const picker = e.target.id === "bgHex" ? "#bgPicker" : "#textPicker";
                    element.querySelector(picker).value = e.target.value;
                    updatePreview();
                }
            }
        });

        element.addEventListener("focusin", (e) => {
            if (e.target.closest("#bgPicker, #bgHex")) activeField = "bg";
            if (e.target.closest("#textPicker, #textHex")) activeField = "text";
        });

        element.querySelector("#colorPalette").addEventListener("click", (e) => {
            const preset = e.target.closest(".audio-tagger-color-preset");
            if (!preset) return;

            const color = preset.dataset.color;
            const picker = activeField === "bg" ? bgPicker : textPicker;
            picker.value = color;
            picker.dispatchEvent(new ownerDocument.defaultView.Event("input", { bubbles: true }));
        });

        element.querySelector("#presetCog")?.addEventListener("click", async () => {
            const { PaletteEditorDialog } = await import("./PaletteEditorDialog.js");
            const newPresets = await PaletteEditorDialog.open();
            if (newPresets) {
                const presetsHTML = newPresets.map(c => normalizeHexColor(c)).map(c => `<button type="button" class="audio-tagger-color-preset" style="background-color: ${c}" data-color="${c}" aria-label="${c.toUpperCase()}"></button>`).join("");
                element.querySelector("#colorPalette").innerHTML = presetsHTML;
            }
        });
        return () => {
            clearTimeout(focusTimeout);
            ownerDocument.removeEventListener("click", closeOnClick);
            if (iconDropdown.parentElement === ownerDocument.body) iconDropdown.remove();
        };
    }

    /**
     * Handles the save operation.
     * @private
     */
    static async _handleSave(element, existingTag, placementId = null) {
        const name = element.querySelector("#tagName").value.trim();
        if (!name) {
            ui.notifications.warn(game.i18n.localize("AUDIO_TAGGER.ErrorEmptyName"));
            return null;
        }

        const tagData = {
            name,
            icon: element.querySelector("#tagIcon")?.value || "",
            isFolder: element.querySelector("#tagIsFolder")?.checked || false,
            backgroundColor: normalizeHexColor(element.querySelector("#bgPicker").value, DEFAULT_BG_COLOR),
            textColor: normalizeHexColor(element.querySelector("#textPicker").value, DEFAULT_TEXT_COLOR)
        };

        try {
            const membership = !tagData.isFolder && element.querySelector(".at-folder-memberships") ? {
                parents: [...element.querySelectorAll('input[name="at-folder"]:checked')].map(input => input.value),
                root: element.querySelector('input[name="at-root"]').checked
            } : null;
            const result = await TagManager.savePaletteTag(tagData, existingTag?.uuid, placementId, membership);

            if (TagManager.areNotificationsEnabled()) {
                ui.notifications.info(game.i18n.localize(existingTag ? "AUDIO_TAGGER.TagUpdated" : "AUDIO_TAGGER.TagCreated"));
            }
            return result;
        } catch (error) {
            console.error("Audio Tagger | Error saving tag:", error);
            ui.notifications.error(game.i18n.localize("AUDIO_TAGGER.ErrorSaving"));
            return null;
        }
    }
}
