import { test } from "node:test";
import assert from "node:assert/strict";
import { NativeClipPlayback } from "../scripts/audio/NativeClipPlayback.js";
import { NativeClipSound } from "../scripts/audio/NativeClipSound.js";

test("only local sound rendering is wrapped; native Playlist commands remain untouched", async () => {
    const calls = [], adapters = [];
    globalThis.game = { user: { isGM: false }, playlists: [], audio: { create: () => ({ stop() {} }) } };
    class Sound {
        constructor(parent, clip) { this.parent = parent; this.clip = clip; this.playing = false; }
        getFlag() { return this.clip ? { schemaVersion: 1 } : undefined; }
        _createSound() { return { stop() {} }; }
        sync() { calls.push([this, this.playing]); }
    }
    class Playlist {
        constructor(mode) { this.mode = mode; this.sounds = [new Sound(this, false), new Sound(this, true), new Sound(this, true)]; }
        async playSound(sound) {
            if ([0, 1].includes(this.mode)) for (const doc of this.sounds) doc.playing = doc === sound;
            else sound.playing = true;
            await Promise.all(this.sounds.map(doc => doc.sync()));
        }
        async stopSound(sound) { sound.playing = false; await sound.sync(); }
    }
    const play = Playlist.prototype.playSound, sync = Sound.prototype.sync;
    const bridge = new NativeClipPlayback({ isEnabled: true, supportsClips: true }, (doc, raw) => {
        const adapter = { raw, proxy: {}, async sync() { this.active = doc.playing; }, destroy() { this.active = false; } };
        adapters.push(adapter); return adapter;
    });
    bridge.init(Sound.prototype);
    try {
        assert.equal(Playlist.prototype.playSound, play);
        for (const mode of [0, 1, 2, -1]) {
            const playlist = new Playlist(mode); const [plain, clip, second] = playlist.sounds;
            await playlist.playSound(plain); await playlist.playSound(clip);
            assert.equal(plain.playing, ![0, 1].includes(mode));
            assert.equal(bridge.adapters.get(clip).active, true);
            await playlist.playSound(second);
            assert.equal(bridge.adapters.get(clip).active, ![0, 1].includes(mode));
            await playlist.playSound(plain);
            assert.equal(bridge.adapters.get(second).active, ![0, 1].includes(mode));
            await playlist.stopSound(second); assert.equal(bridge.adapters.get(second).active, false);
        }
        const one = new Playlist(0), two = new Playlist(0);
        await one.playSound(one.sounds[1]); await two.playSound(two.sounds[1]);
        assert.equal(bridge.adapters.get(one.sounds[1]).active, true);
        assert.equal(bridge.adapters.get(two.sounds[1]).active, true);
    } finally { bridge.destroy(); }
    assert.equal(Sound.prototype.sync, sync);
    assert.ok(adapters.every(adapter => !adapter.active));
});

test("libWrapper only intercepts PlaylistSound creation/sync and unregisters both", () => {
    const entries = [], removed = [];
    globalThis.game = { playlists: [] };
    globalThis.libWrapper = { register: (...args) => entries.push(args), unregister: (...args) => removed.push(args) };
    const bridge = new NativeClipPlayback({});
    try {
        bridge.init({ sync() {}, _createSound() {} });
        assert.equal(entries.length, 2);
        assert.ok(entries.every(entry => entry[1].startsWith("CONFIG.PlaylistSound.") && entry[3] === "MIXED"));
        bridge.destroy(); assert.equal(removed.length, 2);
    } finally { delete globalThis.libWrapper; }
});

function harness() {
    const voices = [];
    class Voice {
        constructor(entry, prepared, callbacks) {
            Object.assign(this, { entry, prepared, callbacks, buffered: true, context: entry.sound.context }); voices.push(this);
        }
        async start(options) { this.options = options; this.playing = true; }
        measure() { return { positionSec: this.prepared.clip.settings.startSec + this.options.elapsedSec }; }
        async setVolume(volume) { this.volume = volume; }
        dispose() { this.disposed = true; this.playing = false; }
        finishDispose() {}
        async fadeAndDispose() { this.dispose(); }
    }
    const raw = { context: { currentTime: 42 }, buffer: { duration: 120, sampleRate: 48000 },
        async load() {}, async stop() { this.playing = false; } };
    const settings = { schemaVersion: 1, startSec: 19, endSec: 110, loopStartSec: 25,
        loopEndSec: 100, loopEnabled: false, loopFadeSec: 0, crossfadeSec: 0, fadeInSec: 0, fadeOutSec: 0 };
    const doc = { playing: true, repeat: false, volume: .5, parent: { mode: 0, sounds: [] },
        getFlag: () => settings, _onEnd() { this.ended = (this.ended ?? 0) + 1; } };
    doc.parent.sounds = [doc];
    const adapter = new NativeClipSound(doc, raw, { Voice }); doc.sound = adapter.proxy;
    globalThis.game = { user: { id: "gm", isGM: true }, users: { activeGM: { id: "gm" } } };
    return { adapter, doc, raw, settings, voices };
}

test("native clips start immediately at S, update volume without reloading and stop synchronously", async () => {
    const h = harness(); let loads = 0; h.raw.load = async () => { loads++; };
    await h.adapter.sync();
    assert.equal(h.voices[0].options.when, 42);
    assert.equal(h.doc.sound.currentTime, 19);
    assert.equal(h.doc.sound.duration, 110);
    assert.equal(h.doc.sound.playing, true);
    h.doc.volume = .8; await h.adapter.sync();
    assert.equal(loads, 1); assert.equal(h.voices[0].volume, .8);
    h.doc.playing = false; const stopped = h.adapter.sync();
    assert.equal(h.doc.sound.playing, false); assert.equal(h.voices[0].disposed, true);
    await stopped; h.adapter.destroy();
});

test("Stop during loading cancels late start; rapid stop/start keeps only the newest voice", async () => {
    const h = harness(); let release;
    h.raw.load = () => new Promise(resolve => { release = resolve; });
    const pending = h.adapter.sync();
    h.doc.playing = false; await h.adapter.sync(); release(); await pending;
    assert.equal(h.voices.length, 0);
    h.doc.playing = true; h.raw.load = async () => {}; await h.adapter.sync();
    assert.equal(h.voices.length, 1); h.adapter.destroy();
});

test("natural end advances Foundry once, only on active GM; documents remain authoritative", async () => {
    const h = harness(); await h.adapter.sync();
    h.voices[0].callbacks.onEnded(); h.voices[0].callbacks.onEnded();
    assert.equal(h.doc.ended, 1); assert.equal(h.doc.playing, true);
    h.adapter.destroy();
    const other = harness(); game.user.isGM = false; await other.adapter.sync();
    other.voices[0].callbacks.onEnded(); assert.equal(other.doc.ended, undefined); other.adapter.destroy();
});

test("native one-track queue restarts at S when Foundry force-syncs the same ended document", async () => {
    const h = harness(); await h.adapter.sync();
    h.voices[0].measure = () => ({ positionSec: 109.8 });
    h.voices[0].callbacks.onEnded(); await h.adapter.sync();
    assert.equal(h.voices.length, 2);
    assert.equal(h.voices[0].disposed, true);
    assert.equal(h.voices[1].options.elapsedSec, 0);
    h.adapter.destroy();
});

test("native sequential replacement fades the old clip but direct stop does not wait for a crossfade", async () => {
    const h = harness(); h.settings.crossfadeSec = .2; h.settings.loopEnabled = true;
    await h.adapter.sync();
    const voice = h.voices[0]; let fade;
    voice.fadeAndDispose = async (duration, options) => { fade = { duration, options }; voice.dispose(); };
    h.doc.parent.sounds.push({ playing: true }); h.doc.playing = false;
    await h.adapter.sync(); await Promise.resolve();
    assert.deepEqual(fade, { duration: 200, options: { equalPower: true } });
    assert.equal(h.doc.sound.playing, false); h.adapter.destroy();
    const independent = harness(); independent.doc.parent.mode = 2; independent.settings.crossfadeSec = 2;
    await independent.adapter.sync(); independent.doc.parent.sounds.push({ playing: true });
    independent.doc.playing = false; await independent.adapter.sync();
    assert.equal(independent.voices[0].disposed, true); assert.equal(independent.adapter.retiring.size, 0);
    independent.adapter.destroy();
});

test("v14 installs local clip rendering for both roles without a world clock, socket or sync setting", async () => {
    const { installLocalClips } = await import("../scripts/ui/LocalClips.js");
    for (const isGM of [false, true]) {
        class Sound { _createSound() {} sync() {} }
        const original = Sound.prototype.sync;
        const hooks = new Map();
        globalThis.CONFIG = { PlaylistSound: { documentClass: Sound } };
        globalThis.Hooks = { on: (name, callback) => hooks.set(name, callback) };
        globalThis.game = { release: { generation: 14 }, playlists: [], user: { isGM },
            settings: { get(scope) { assert.equal(scope, "core"); return 1; } } };
        try {
            installLocalClips();
            assert.notEqual(Sound.prototype.sync, original);
            assert.equal(hooks.has("renderPlaylistSoundConfig"), isGM);
        } finally { delete globalThis.CONFIG; delete globalThis.Hooks; }
    }
});

test("a partial wrapper installation disables the bridge and rolls back earlier registrations", t => {
    const installed = new Set();
    t.mock.method(console, "error", () => {});
    globalThis.libWrapper = {
        register(_id, path) { if (installed.size) throw Error("unavailable"); installed.add(path); },
        unregister(_id, path) { installed.delete(path); }
    };
    t.after(() => { delete globalThis.libWrapper; });
    const bridge = new NativeClipPlayback({ isEnabled: true, supportsClips: true });
    assert.equal(bridge.init({ sync() {}, _createSound() {} }), false);
    assert.equal(bridge.active, false);
    assert.equal(installed.size, 0);
});

test("v13 leaves native audio and the configuration form intact", async t => {
    const { installLocalClips } = await import("../scripts/ui/LocalClips.js");
    globalThis.game = { release: { generation: 13 }, user: { isGM: true } };
    globalThis.Hooks = { on() { assert.fail("unexpected clip hook"); } };
    t.after(() => { delete globalThis.Hooks; });
    installLocalClips();
});
