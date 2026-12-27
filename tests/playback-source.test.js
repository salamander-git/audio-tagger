import { test } from "node:test";
import assert from "node:assert/strict";
import { AudioPlaybackManager } from "../scripts/features/AudioPlaybackManager.js";

function setup() {
    let finish;
    const writes = [], contexts = { music: {}, environment: {} };
    const parent = { id: "p", channel: "music", mode: 2 };
    const sound = { id: "s", path: "track.ogg", channel: "", parent, isOwner: true,
        get context() { return contexts[this.channel || parent.channel]; },
        load() { this.sound ??= { failed: false }; return new Promise(resolve => { finish = resolve; }); } };
    parent.sounds = new Map([[sound.id, sound]]); parent.sounds[Symbol.iterator] = parent.sounds.values;
    const playlists = new Map([[parent.id, parent]]); playlists[Symbol.iterator] = playlists.values;
    playlists.documentClass = { async updateDocuments(update) { writes.push(update); } };
    globalThis.game = { playlists, settings: { get: () => false } };
    AudioPlaybackManager._playbackQueue = Promise.resolve(); AudioPlaybackManager.syncCoordinator = null;
    return { sound, parent, writes, finish: () => finish() };
}

test("native inherited-channel changes and replaced Sound instances cancel playback before shared updates", async () => {
    for (const change of ["channel", "instance"]) {
        const h = setup(), pending = AudioPlaybackManager.playSound(h.sound);
        await new Promise(resolve => setImmediate(resolve));
        if (change === "channel") h.parent.channel = "environment";
        else h.sound.sound = { failed: false };
        h.finish(); await assert.rejects(pending, /Sound unavailable/);
        assert.equal(h.writes.length, 0);
    }
});

test("an explicit native channel remains valid when only the inherited playlist channel changes", async () => {
    const h = setup(); h.sound.channel = "music";
    const pending = AudioPlaybackManager.playSound(h.sound);
    await new Promise(resolve => setImmediate(resolve));
    h.parent.channel = "environment"; h.finish(); await pending;
    assert.equal(h.writes.length, 1);
});
