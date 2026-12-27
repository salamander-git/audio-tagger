import { NativeClipPlayback } from "../audio/NativeClipPlayback.js";
import { ClipPreviewController } from "../audio/ClipPreviewController.js";
import { ClipSettingsEditor } from "./ClipSettingsEditor.js";
import { AudioPlaybackManager } from "../features/AudioPlaybackManager.js";
import { toElement } from "../core/constants.js";

/** Foundry distributes playlist document updates. Each client renders its own sound. */
export function installLocalClips() {
    const generation = Number(game.release?.generation ?? String(game.version).split(".")[0]);
    if (!(generation >= 14)) return;
    const capabilities = { isEnabled: true, supportsClips: true };
    const playback = new NativeClipPlayback(capabilities);
    if (!playback.init()) return;
    if (!game.user?.isGM) return;

    const preview = new ClipPreviewController();
    const editors = new Map();
    const local = {
        ...capabilities,
        preview: (...args) => preview.preview(...args),
        endPreview: options => preview.endPreview(options),
        ownsPreview: owner => preview.ownsPreview(owner),
        updatePreview: (...args) => preview.updatePreview(...args),
        waveformSource: uuid => preview.waveformSource(uuid),
        releaseEditorPreparation: uuid => preview.clearEditorPreparation(uuid),
        playbackStatus: () => ({ player: preview.status() }),
        async clipSettings(uuid, settings) {
            const result = await preview.prepare({ soundUuid: uuid, editorMetadata: true, clipSettings: settings });
            if (!result.ready || !result.clip) throw new Error(result.error || "Clip duration unavailable");
            return result.clip;
        }
    };
    AudioPlaybackManager.endLocalPreview = () => preview.endPreview();
    Hooks.on("deletePlaylistSound", doc => void preview.invalidateSource(doc.uuid));
    Hooks.on("updatePlaylistSound", (doc, change) => {
        if ("path" in change || "channel" in change) void preview.invalidateSource(doc.uuid);
    });
    Hooks.on("deletePlaylist", playlist => {
        for (const doc of playlist.sounds) void preview.invalidateSource(doc.uuid);
    });
    Hooks.on("updatePlaylist", (playlist, changes) => {
        if ("channel" in changes) for (const doc of playlist.sounds) {
            if (!doc.channel) void preview.invalidateSource(doc.uuid);
        }
    });
    Hooks.on("renderPlaylistSoundConfig", (app, html) => {
        let editor = editors.get(app);
        if (!editor) {
            editor = new ClipSettingsEditor(local, app);
            editors.set(app, editor);
            app.setPosition?.({ width: Math.max(620, app.position?.width ?? 480) });
        }
        editor.mount(toElement(html));
    });
    Hooks.on("closePlaylistSoundConfig", app => {
        editors.get(app)?.destroy();
        editors.delete(app);
    });
}
