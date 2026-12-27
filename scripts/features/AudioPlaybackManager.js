import { TagManager } from "../core/TagManager.js";
import { TagAssignmentManager } from "./TagAssignmentManager.js";
import { soundSource, matchesSoundSource } from "../audio/SoundSource.js";

/**
 * Manages audio playback through tag-based selection.
 * Handles finding sounds by tag hierarchy and playback control.
 */
export class AudioPlaybackManager {
    // Most recent tag selection; native playback remains owned by Foundry.
    static _currentSound = null;
    static _playbackQueue = Promise.resolve();
    static _requestId = 0;
    static _cancelPreload = null;
    static endLocalPreview = null;

    /**
     * Get all ancestor tag UUIDs for a given tag (including itself).
     * Walks up the hierarchy chain.
     * @param {string} tagUuid - Starting tag UUID
     * @returns {string[]} Array of tag UUIDs from child to root
     */
    static getTagHierarchyChain(tagUuid) {
        const chain = [tagUuid];
        const hierarchy = TagManager.getTagHierarchy();

        let currentUuid = tagUuid;
        const seen = new Set(chain);

        while (currentUuid) {
            const parentUuid = hierarchy[currentUuid];
            if (!parentUuid || seen.has(parentUuid)) break;
            seen.add(parentUuid);
            chain.push(parentUuid);
            currentUuid = parentUuid;
        }
        return chain;
    }

    /**
     * Find all sounds matching a tag hierarchy.
     * @param {string} tagUuid - The clicked tag UUID
     * @returns {PlaylistSound[]} Array of matching sounds
     */
    static getSoundsMatchingTagHierarchy(tagUuid, path = null) {
        return [...this._matchingSounds(tagUuid, path)];
    }

    /** Keep native collection order, but allow first/last selection without a result array. */
    static *_matchingSounds(tagUuid, path = null, reverse = false) {
        const requiredTags = path || this.getTagHierarchyChain(tagUuid);

        // Reverse a snapshot only for last-match queries. Native collections stay untouched.
        const ordered = collection => reverse ? Array.from(collection).reverse() : collection;
        for (const playlist of ordered(game.playlists)) {
            const inherited = new Set(TagAssignmentManager.getAssignedTags(playlist).map(a => a.uuid));
            const remaining = requiredTags.filter(uuid => !inherited.has(uuid));
            for (const sound of ordered(playlist.sounds)) {
                if (!remaining.length) { yield sound; continue; }
                if (remaining.length === 1) {
                    if (TagAssignmentManager.getAssignedTags(sound).some(a => a.uuid === remaining[0])) yield sound;
                    continue;
                }
                const assigned = new Set(TagAssignmentManager.getAssignedTags(sound).map(a => a.uuid));
                if (remaining.every(uuid => assigned.has(uuid))) {
                    yield sound;
                }
            }
        }

    }

    /**
     * Play a sound based on selection mode.
     * @param {string} tagUuid - The clicked tag UUID
     * @param {'first'|'last'|'random'} mode - Selection mode
     */
    static async playByMode(tagUuid, mode = 'first', path = null) {
        let targetSound;
        if (mode === "last") {
            targetSound = this._matchingSounds(tagUuid, path, true).next().value;
        } else if (mode === "random") {
            const sounds = this.getSoundsMatchingTagHierarchy(tagUuid, path);
            targetSound = sounds.length ? sounds[Math.floor(Math.random() * sounds.length)] : undefined;
        } else targetSound = this._matchingSounds(tagUuid, path).next().value;

        if (!targetSound) {
            if (TagManager.areNotificationsEnabled()) {
                ui.notifications.warn(game.i18n.localize("AUDIO_TAGGER.NoMatchingSoundsToPlay"));
            }
            return;
        }

        await this.playSound(targetSound);
    }

    /**
     * Play a specific sound, stopping any currently playing sound first.
     * @param {PlaylistSound} sound - The sound to play
     */
    static playSound(sound) {
        const id = ++this._requestId;
        this._cancelPreload?.();
        const result = this._playbackQueue.catch(() => {}).then(() => {
            if (id !== this._requestId) return;
            return this._playSound(sound, id);
        });
        this._playbackQueue = result;
        return result;
    }

    static async _playSound(sound, requestId) {
        if (!sound || sound.isOwner === false) throw new Error("Sound unavailable or permission denied");
        // Use the document's public loader: native playback reuses this Sound and its channel.
        // Other clients load through Foundry's normal playlist synchronization.
        const source = soundSource(sound);
        let timer, cancel, loaded, nativeSound;
        try {
            const load = typeof sound.load === "function" ? sound.load() : sound.path && game.audio?.preload?.(sound.path);
            nativeSound = sound.sound;
            if (load) loaded = await Promise.race([load, new Promise(resolve => {
                cancel = resolve; this._cancelPreload = resolve;
            }), new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error("Audio preload timed out")), 15000);
            })]);
        } finally {
            clearTimeout(timer);
            if (this._cancelPreload === cancel) this._cancelPreload = null;
        }
        if (requestId !== this._requestId) return;
        // Foundry Sound.load can resolve after failure; a fulfilled Promise is not readiness.
        if (sound.sound?.failed || loaded?.failed) throw new Error("Native audio loading failed");
        const parent = sound.parent;
        if (!parent || game.playlists.get(parent.id)?.sounds.get(sound.id) !== sound || sound.isOwner === false
            || !matchesSoundSource(sound, source) || sound.sound !== nativeSound) {
            throw new Error("Sound unavailable");
        }
        await this.endLocalPreview?.();
        if (requestId !== this._requestId) return;
        const others = [...game.playlists].filter(playlist => playlist !== parent
            && (playlist.playing || [...playlist.sounds].some(s => s.playing)));
        const modes = globalThis.CONST?.PLAYLIST_MODES;
        const sequential = [modes?.SEQUENTIAL ?? 0, modes?.SHUFFLE ?? 1].includes(parent.mode);
        if (!others.length && sequential && !sound.pausedTime && typeof parent.playSound === "function") {
            // Use exactly the same entry point as Foundry's native sound button.
            // It clears prior paused offsets as well as their playing flags.
            await parent.playSound(sound);
        } else {
            const playlistClass = game.playlists.documentClass;
            if (typeof playlistClass?.updateDocuments !== "function") throw new Error("Playlist batch updates unsupported");
            // Across playlists (or in simultaneous/soundboard mode), apply the
            // same complete sounds state used by native sequential playNext.
            // Currently Playing includes paused sounds, so playing:false alone
            // leaves a second visible row when an old track has a paused offset.
            const updates = [...others, parent].map(playlist => ({
                _id: playlist.id,
                playing: playlist === parent,
                sounds: [...playlist.sounds].map(s => ({ _id: s.id, playing: s === sound, pausedTime: null }))
            }));
            // Keep native diff/render defaults. A repeated selection must not
            // force unchanged documents and UI parts through another update.
            await playlistClass.updateDocuments(updates);
        }
        this._currentSound = sound;

        // Show notification
        if (TagManager.areNotificationsEnabled()) {
            ui.notifications.info(game.i18n.format("AUDIO_TAGGER.PlayingSound", {
                name: sound.name
            }));
        }
    }
}
