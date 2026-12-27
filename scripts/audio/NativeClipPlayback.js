import { MODULE_ID } from "../core/constants.js";
import { hasSavedClip } from "./ClipTimeline.js";
import { NativeClipSound } from "./NativeClipSound.js";

/** Foundry owns playlist commands and document playing flags. Only replace the
 * local renderer of sounds with a saved clip; never replace Playlist transport.
 */
export class NativeClipPlayback {
    constructor(capabilities, createAdapter) {
        this.capabilities = capabilities;
        this.createAdapter = createAdapter ?? ((doc, raw) => new NativeClipSound(doc, raw, {
            getTransition: () => {
                if (![0, 1].includes(doc.parent?.mode)) return null;
                for (const [other, adapter] of this.adapters) {
                    if (other === doc || other.parent !== doc.parent) continue;
                    for (const voice of adapter.retiring) {
                        const progress = (voice.context.currentTime - voice.nativeFadeStart) / voice.nativeFadeDuration;
                        if (progress >= 0 && progress < 1) return { durationSec: voice.nativeFadeDuration, progress };
                    }
                }
                return null;
            }
        }));
        this.wrappers = []; this.adapters = new Map(); this.active = false;
        this.sources = new WeakSet(); this.sourceDocuments = new Set();
    }
    enabled() { return this.active && this.capabilities.isEnabled && this.capabilities.supportsClips; }
    adapter(doc) {
        let adapter = this.adapters.get(doc);
        if (adapter && doc.sound !== adapter.proxy) {
            adapter.destroy(); this.adapters.delete(doc); adapter = null;
        }
        if (!adapter) {
            if (doc.sound && !this.sources.has(doc.sound)) {
                void doc.sound.stop({ fade: 0 }); doc.sound = null;
            }
            doc.sound ||= doc._createSound();
            if (!doc.sound) return null;
            adapter = this.createAdapter(doc, doc.sound);
            this.adapters.set(doc, adapter); doc.sound = adapter.proxy;
        }
        return adapter;
    }
    init(prototype = globalThis.CONFIG?.PlaylistSound?.documentClass?.prototype) {
        if (this.active) return true;
        if (typeof prototype?._createSound !== "function" || typeof prototype.sync !== "function") return false;
        try {
            this._install(prototype);
            return true;
        } catch (error) {
            this.destroy();
            console.error("Audio Tagger | Clip integration unavailable", error);
            return false;
        }
    }
    _install(prototype) {
        const bridge = this;
        const wrap = (name, handler) => {
            const original = prototype[name];
            if (typeof original !== "function") return;
            const path = `CONFIG.PlaylistSound.documentClass.prototype.${name}`;
            if (globalThis.libWrapper?.register) {
                libWrapper.register(MODULE_ID, path, handler, "MIXED"); this.wrappers.push({ path });
            } else {
                const replacement = function (...args) { return handler.call(this, original.bind(this), ...args); };
                prototype[name] = replacement; this.wrappers.push({ prototype, name, original, replacement });
            }
        };
        wrap("_createSound", function (wrapped, ...args) {
            if (!bridge.enabled() || !hasSavedClip(this)) return wrapped(...args);
            const raw = game.audio.create({ src: this.path, context: this.context, singleton: false });
            bridge.sources.add(raw); bridge.sourceDocuments.add(this); return raw;
        });
        const handler = function (wrapped, ...args) {
            if (!bridge.enabled() || !hasSavedClip(this)) {
                const adapter = bridge.adapters.get(this);
                if (adapter) {
                    adapter.destroy(); if (this.sound === adapter.proxy) this.sound = null;
                    bridge.adapters.delete(this);
                }
                if (this.sound && bridge.sources.has(this.sound)) {
                    void this.sound.stop({ fade: 0 }); this.sound = null;
                }
                bridge.sourceDocuments.delete(this);
                return wrapped(...args);
            }
            if (!this.playing && !bridge.adapters.has(this)) return wrapped(...args);
            if (globalThis.game?.audio?.locked) {
                void game.audio.unlock.then(() => { if (bridge.active) this.sync(); });
                return;
            }
            const adapter = bridge.adapter(this);
            if (!adapter) return;
            return adapter.sync().catch(error => {
                console.error("Audio Tagger | Native clip playback", error);
                globalThis.ui?.notifications?.error(game.i18n.localize("AUDIO_TAGGER.Player.Error"));
            });
        };
        wrap("sync", handler);
        this.active = true;
        for (const playlist of game.playlists ?? []) for (const doc of playlist.sounds ?? []) {
            if (doc.playing && hasSavedClip(doc)) doc.sync();
        }
        if (globalThis.Hooks?.on) {
            const remove = doc => { this.adapters.get(doc)?.destroy(); this.adapters.delete(doc); this.sourceDocuments.delete(doc); };
            this.deleteHook = Hooks.on("deletePlaylistSound", remove);
            this.deletePlaylistHook = Hooks.on("deletePlaylist", playlist => {
                for (const doc of this.sourceDocuments) if (doc.parent === playlist) remove(doc);
            });
        }
    }
    destroy() {
        this.active = false;
        if (this.deleteHook != null) Hooks.off("deletePlaylistSound", this.deleteHook);
        if (this.deletePlaylistHook != null) Hooks.off("deletePlaylist", this.deletePlaylistHook);
        for (const entry of this.wrappers.splice(0)) {
            if (entry.path) {
                try { globalThis.libWrapper?.unregister?.(MODULE_ID, entry.path); }
                catch (error) { console.warn("Audio Tagger | Could not unregister clip wrapper", error); }
            }
            else if (entry.prototype[entry.name] === entry.replacement) entry.prototype[entry.name] = entry.original;
        }
        for (const [doc, adapter] of this.adapters) {
            adapter.destroy(); if (doc.sound === adapter.proxy) doc.sound = null;
        }
        this.adapters.clear();
        for (const doc of this.sourceDocuments) if (doc.sound && this.sources.has(doc.sound)) {
            void doc.sound.stop({ fade: 0 }); doc.sound = null;
        }
        this.sourceDocuments.clear();
    }
}
