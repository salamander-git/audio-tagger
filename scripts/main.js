import { WorldCoordinator } from "./core/WorldCoordinator.js";
import { AudioPlaybackManager } from "./features/AudioPlaybackManager.js";
import { TagManager } from "./core/TagManager.js";
import { TagEditorDialog } from "./ui/TagEditorDialog.js";
import { PaletteEditorDialog } from "./ui/PaletteEditorDialog.js";
import { PaletteRenderer } from "./ui/PaletteRenderer.js";
import { TagAssignmentManager } from "./features/TagAssignmentManager.js";
import { DirectoryTagRenderer } from "./ui/DirectoryTagRenderer.js";
import { TagWizard } from "./features/TagWizard.js";
import { SearchIntegration } from "./features/SearchIntegration.js";
import { SmartPlaylistInjector } from "./features/SmartPlaylistInjector.js";
import { installLocalClips } from "./ui/LocalClips.js";

import {
    MODULE_ID,
    KEYBIND_PLAY_FIRST,
    KEYBIND_PLAY_LAST,
    KEYBIND_PLAY_RANDOM,
    log,
    toElement
} from "./core/constants.js";

/* -------------------------------------------- */
/*  Module Initialization                       */
/* -------------------------------------------- */

Hooks.once("init", () => {
    log("Audio Tagger | Initializing module");

    // Register settings
    TagManager.registerSettings();

    // Initialize tag-based search integration
    SearchIntegration.init();

    // Initialize Smart Playlist feature
    SmartPlaylistInjector.init();

    // Register keybindings for audio playback
    registerKeybindings();
});

/**
 * Register keybindings for hotkey+click audio playback.
 */
function registerKeybindings() {
    game.keybindings.register(MODULE_ID, KEYBIND_PLAY_FIRST, {
        name: game.i18n.localize("AUDIO_TAGGER.Keybindings.PlayFirst"),
        hint: game.i18n.localize("AUDIO_TAGGER.Keybindings.PlayFirstHint"),
        editable: [{ key: "KeyO" }],
        restricted: false,
        reservedModifiers: [],
        onDown: () => { PaletteRenderer.setPlaybackMode("first", true); },
        onUp: () => { PaletteRenderer.setPlaybackMode("first", false); }
    });

    game.keybindings.register(MODULE_ID, KEYBIND_PLAY_LAST, {
        name: game.i18n.localize("AUDIO_TAGGER.Keybindings.PlayLast"),
        hint: game.i18n.localize("AUDIO_TAGGER.Keybindings.PlayLastHint"),
        editable: [{ key: "KeyL" }],
        restricted: false,
        reservedModifiers: [],
        onDown: () => { PaletteRenderer.setPlaybackMode("last", true); },
        onUp: () => { PaletteRenderer.setPlaybackMode("last", false); }
    });

    game.keybindings.register(MODULE_ID, KEYBIND_PLAY_RANDOM, {
        name: game.i18n.localize("AUDIO_TAGGER.Keybindings.PlayRandom"),
        hint: game.i18n.localize("AUDIO_TAGGER.Keybindings.PlayRandomHint"),
        editable: [{ key: "KeyK" }],
        restricted: false,
        reservedModifiers: [],
        onDown: () => { PaletteRenderer.setPlaybackMode("random", true); },
        onUp: () => { PaletteRenderer.setPlaybackMode("random", false); }
    });

    window.addEventListener("blur", () => PaletteRenderer.resetPlaybackMode());
    document.addEventListener("visibilitychange", () => { if (document.hidden) PaletteRenderer.resetPlaybackMode(); });
    log("Audio Tagger | Keybindings registered");
}

TagManager.cleanupAssignments = ids => TagAssignmentManager.cleanupReset(ids);

Hooks.once("ready", async () => {
    log("Audio Tagger | Module ready");

    installLocalClips();
    WorldCoordinator.init(AudioPlaybackManager);
    TagManager.applyInitialSettings();

    try {
        if (isRecoveryGM()) {
            await TagManager.initializeDefaultTags();
            for (const playlist of game.playlists) {
                for (const doc of [playlist, ...playlist.sounds]) {
                    try { await TagAssignmentManager.recoverTags(doc); }
                    catch (error) { console.error("Audio Tagger | Document recovery failed", doc.uuid, error); }
                }
            }
        }
    } catch (error) {
        console.error("Audio Tagger | Initial tag recovery failed", error);
        ui.notifications.error(game.i18n.localize("AUDIO_TAGGER.ErrorSaving"));
    } finally {
        registerAPI();
    }
});

/* -------------------------------------------- */
/*  Tag Synchronization Hooks                   */
/* -------------------------------------------- */

Hooks.on("audioTaggerTagUpdated", async (tag) => {
    try {
        if (isRecoveryGM()) await TagAssignmentManager.syncTagSnapshots(tag.uuid);
    } catch (error) {
        console.error("Audio Tagger | Tag snapshot synchronization failed", error);
        ui.notifications.error(game.i18n.localize("AUDIO_TAGGER.ErrorSaving"));
    } finally {
        TagManager.requestRender();
    }
});

Hooks.on("audioTaggerTagDeleted", async (tag) => {
    if (!isRecoveryGM()) return;

    log(`Audio Tagger | Removing tag '${tag.name}' from all documents...`);
    const documents = TagAssignmentManager.getDocumentsWithTag(tag.uuid);

    try {
        await TagAssignmentManager.cleanupDeletedTag(tag.uuid);
        if (documents.length > 0 && TagManager.areNotificationsEnabled()) {
            ui.notifications.warn(game.i18n.format("AUDIO_TAGGER.TagDeletedWarning", { count: documents.length }));
        }
    } catch (error) {
        console.error("Audio Tagger | Tag assignment cleanup failed", error);
        ui.notifications.error(game.i18n.localize("AUDIO_TAGGER.CleanupPending"));
    }

    TagManager.requestRender();
});

/* -------------------------------------------- */
/*  Playlist Directory Rendering                */
/* -------------------------------------------- */

const directories = new Map();

function renderDirectory(app, html) {
    const element = toElement(html);
    directories.set(app, element);
    PaletteRenderer.render(element, app);
    TagWizard.init(element, app);
    DirectoryTagRenderer.render(element);
    if (TagWizard.isWizardActive()) TagWizard.refresh(element, app);
}

Hooks.on("renderPlaylistDirectory", renderDirectory);
Hooks.on("closePlaylistDirectory", app => {
    directories.delete(app);
    PaletteRenderer.close(app);
    TagWizard.close(app);
});

// Refresh our additions only. Foundry retains ownership of its render lifecycle,
// playlist drag/drop, audio controls, focus and scroll positions.
Hooks.on("audioTaggerRefresh", () => {
    for (const [app, element] of directories) {
        if (!element.isConnected) continue;
        renderDirectory(app, element);
    }
});

function isRecoveryGM() {
    const gm = game.users?.activeGM;
    return game.user.isGM && (!gm || gm.id === game.user.id);
}

for (const type of ["Playlist", "PlaylistSound"]) {
    for (const event of ["create", "update", "delete"]) {
        Hooks.on(event + type, (doc, changes) => {
            if (event === "update" && !SearchIntegration.affectsDocumentSearch(changes)) return;
            TagAssignmentManager.invalidateIndex();
            SearchIntegration.invalidateDocument(doc, event === "update" ? changes : undefined);
            TagManager.requestRender();
        });
    }
}

Hooks.on("createPlaylist", async playlist => {
    if (!isRecoveryGM()) return;
    try {
        await TagAssignmentManager.recoverTags(playlist);
        for (const sound of playlist.sounds) await TagAssignmentManager.recoverTags(sound);
    } catch (error) { console.error("Audio Tagger | Playlist tag recovery failed", error); }
});
Hooks.on("createPlaylistSound", async sound => {
    if (!isRecoveryGM()) return;
    try { await TagAssignmentManager.recoverTags(sound); }
    catch (error) { console.error("Audio Tagger | Sound tag recovery failed", error); }
});

/* -------------------------------------------- */
/*  Public API                                  */
/* -------------------------------------------- */

function registerAPI() {
    const module = game.modules.get(MODULE_ID);
    if (!module) return;

    module.api = {
        getTags: () => foundry.utils.deepClone(TagManager.getSortedTags()),
        getTag: (uuid) => foundry.utils.deepClone(TagManager.getTag(uuid)),
        getPalettePlacements: () => TagManager.getPalettePlacements(),
        transferPalettePlacement: (options) => TagManager.transferPalettePlacement(options),
        removePalettePlacement: (id) => TagManager.removePalettePlacement(id),
        getTagFolders: (uuid) => TagManager.getTagFolders(uuid),
        setTagFolders: (uuid, parents, showAtRoot = false) => TagManager.setTagFolders(uuid, parents, showAtRoot),
        createTag: (tagData) => TagManager.createTag(tagData),
        updateTag: (uuid, updates) => TagManager.updateTag(uuid, updates),
        deleteTag: (uuid) => TagManager.deleteTag(uuid),
        openEditor: (tag = null, placementId = null) => TagEditorDialog.open(tag, placementId),
        openPaletteEditor: () => PaletteEditorDialog.open(),
        getColorPresets: () => TagManager.getColorPresets(),
        saveColorPresets: (presets) => TagManager.saveColorPresets(presets),
        assignTag: (doc, tagId) => TagAssignmentManager.assignTag(doc, tagId),
        unassignTag: (doc, tagId) => TagAssignmentManager.unassignTag(doc, tagId),
        getAssignedTags: (doc) => foundry.utils.deepClone(TagAssignmentManager.getAssignedTags(doc)),
        getDocumentsWithTag: (tagId) => TagAssignmentManager.getDocumentsWithTag(tagId),
        toggleWizard: () => TagWizard.toggle(),
        isWizardActive: () => TagWizard.isWizardActive()
    };

    log("Audio Tagger | Public API registered");
}
