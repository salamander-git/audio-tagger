import { MODULE_ID, SETTING_TAGS, SETTING_PRESETS, SETTING_COLLAPSED, SETTING_LIMIT_HEADER,
    SETTING_NOTIFICATIONS, SETTING_DEFAULT_TAG_ICONS, SETTING_SORT_MODE, SETTING_TAG_HIERARCHY,
    SETTING_FOLDER_LAYOUT, SETTING_COMPACT_FOLDERS, SETTING_CLEAR_WIZARD_SEARCH, SETTING_SHOW_PALETTE_SEARCH, log } from "./constants.js";

export function registerTagSettings(manager) {
    if (manager._settingsRegistered) return;

    log("Audio Tagger | Registering settings...");

    game.settings.register(MODULE_ID, "tagState", {
        scope: "world", config: false, type: Object, default: {},
        onChange: () => { manager._invalidateCache(); manager.requestRender(); }
    });

    // Hidden storage settings
    game.settings.register(MODULE_ID, SETTING_TAGS, {
        scope: "world",
        config: false,
        type: Object,
        default: {},
        onChange: () => {
            manager._invalidateCache();
            // Trigger re-render to update tag display
            manager.requestRender();
        }
    });

    game.settings.register(MODULE_ID, SETTING_PRESETS, {
        scope: "world",
        config: false,
        type: Array,
        default: manager.DEFAULT_PRESETS,
        onChange: () => {
            manager._invalidateCache();
        }
    });

    game.settings.register(MODULE_ID, SETTING_COLLAPSED, {
        scope: "client",
        config: false,
        type: Boolean,
        default: true
    });

    // Sort mode persistence (per client)
    game.settings.register(MODULE_ID, SETTING_SORT_MODE, {
        scope: "client",
        config: false,
        type: String,
        default: "order"
    });

    // Tag hierarchy storage (folder structure)
    game.settings.register(MODULE_ID, SETTING_TAG_HIERARCHY, {
        scope: "world",
        config: false,
        type: Object,
        default: {},
        onChange: () => {
            manager._invalidateCache();
            manager.requestRender();
        }
    });

    // Shared appearances/order and per-client compact folder preferences.
    game.settings.register(MODULE_ID, SETTING_FOLDER_LAYOUT, {
        scope: "world", config: false, type: Object, default: {},
        onChange: () => { manager._invalidateCache(); manager.requestRender(); }
    });
    game.settings.register(MODULE_ID, SETTING_COMPACT_FOLDERS, {
        scope: "client", config: false, type: Array, default: [],
        onChange: () => { manager.preferenceRevision++; manager.requestRender(); }
    });

    // Limit playlist header height setting
    game.settings.register(MODULE_ID, SETTING_LIMIT_HEADER, {
        name: game.i18n.localize("AUDIO_TAGGER.Settings.LimitHeaderHeight"),
        hint: game.i18n.localize("AUDIO_TAGGER.Settings.LimitHeaderHeightHint"),
        scope: "client",
        config: true,
        type: Boolean,
        default: false,
        onChange: (value) => {
            document.body.classList.toggle("audio-tagger-limit-header-height", value);
        }
    });

    // Optional Wizard behavior, kept separate from notification settings.
    game.settings.register(MODULE_ID, SETTING_SHOW_PALETTE_SEARCH, {
        name: "AUDIO_TAGGER.Settings.ShowPaletteSearch",
        hint: "AUDIO_TAGGER.Settings.ShowPaletteSearchHint",
        scope: "client", config: true, type: Boolean, default: true,
        onChange: () => manager.requestRender()
    });

    // Optional Wizard behavior, kept separate from notification settings.
    game.settings.register(MODULE_ID, SETTING_CLEAR_WIZARD_SEARCH, {
        name: "AUDIO_TAGGER.Settings.ClearWizardSearch",
        hint: "AUDIO_TAGGER.Settings.ClearWizardSearchHint",
        scope: "client",
        config: true,
        type: Boolean,
        default: false
    });

    // Enable/disable notifications setting
    game.settings.register(MODULE_ID, SETTING_NOTIFICATIONS, {
        name: game.i18n.localize("AUDIO_TAGGER.Settings.EnableNotifications"),
        hint: game.i18n.localize("AUDIO_TAGGER.Settings.EnableNotificationsHint"),
        scope: "client",
        config: true,
        type: Boolean,
        default: true
    });

    // Toggle default tag icons setting
    game.settings.register(MODULE_ID, SETTING_DEFAULT_TAG_ICONS, {
        name: game.i18n.localize("AUDIO_TAGGER.Settings.DefaultTagIcons"),
        hint: game.i18n.localize("AUDIO_TAGGER.Settings.DefaultTagIconsHint"),
        scope: "world",
        config: true,
        type: Boolean,
        default: true,
        onChange: (showIcons) => {
            if (game.user.isGM && (!game.users?.activeGM || game.users.activeGM.id === game.user.id)) {
                manager._enqueue(tx => tx._updateDefaultTagsIcons(showIcons)).catch(console.error);
            }
        }
    });

    // Reset settings - visible in Module Settings
    game.settings.registerMenu(MODULE_ID, "resetTags", {
        name: game.i18n.localize("AUDIO_TAGGER.Settings.ResetTags"),
        label: game.i18n.localize("AUDIO_TAGGER.Settings.ResetTagsBtn"),
        hint: game.i18n.localize("AUDIO_TAGGER.Settings.ResetTagsHint"),
        icon: "fas fa-undo",
        type: class extends foundry.applications.api.ApplicationV2 {
            static DEFAULT_OPTIONS = { window: { title: "" } };
            async _renderHTML() { return ""; }
            async render() { await manager._showResetTagsDialog(); }
        },
        restricted: true
    });

    game.settings.registerMenu(MODULE_ID, "resetPresets", {
        name: game.i18n.localize("AUDIO_TAGGER.Settings.ResetPresets"),
        label: game.i18n.localize("AUDIO_TAGGER.Settings.ResetPresetsBtn"),
        hint: game.i18n.localize("AUDIO_TAGGER.Settings.ResetPresetsHint"),
        icon: "fas fa-palette",
        type: class extends foundry.applications.api.ApplicationV2 {
            static DEFAULT_OPTIONS = { window: { title: "" } };
            async _renderHTML() { return ""; }
            async render() { await manager._showResetPresetsDialog(); }
        },
        restricted: true
    });

    manager._settingsRegistered = true;
    log("Audio Tagger | Settings registered successfully");
}
