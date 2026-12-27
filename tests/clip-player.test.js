import { test } from "node:test";
import assert from "node:assert/strict";
import { ClipPreviewController } from "../scripts/audio/ClipPreviewController.js";
import { normalizeClipSettings, PCM_BUDGET_BYTES } from "../scripts/audio/ClipTimeline.js";

const uuid = id => `Playlist.p.PlaylistSound.${id}`;
const flush = async () => { for (let i = 0; i < 12; i++) await new Promise(resolve => setImmediate(resolve)); };
const deferred = () => { let resolve; const promise = new Promise(r => resolve = r); return { promise, resolve }; };
class PCM {
    constructor(channels, length, rate) { Object.assign(this, { numberOfChannels: channels, length, sampleRate: rate, duration: length / rate }); this.data = Array.from({ length: channels }, () => new Float32Array(Math.min(length, 10000)).fill(.1)); }
    getChannelData(index) { return this.data[index]; }
}
class Param {
    value = 1; events = [];
    setValueAtTime(value, when) { this.events.push({ type: "set", value, when }); this.value = value; }
    linearRampToValueAtTime(value, when) { this.events.push({ type: "linear", value, when }); }
    setValueCurveAtTime(curve, when, duration) { this.events.push({ type: "curve", curve: [...curve], when, duration }); }
    cancelScheduledValues(when) { this.events.push({ type: "cancel", when }); }
    cancelAndHoldAtTime(when) { this.events.push({ type: "hold", when }); }
}
class Node {
    gain = new Param();
    connect(destination) { this.connected = destination; }
    disconnect() { this.connected = null; }
    start(when, offset) { assert.equal(this.started, undefined); this.started = { when, offset }; }
    stop(when) { this.stopAt = when; }
}
class Context extends EventTarget {
    currentTime = 0; state = "running"; nodes = []; gainNode = new Node(); destination = new Node();
    createGain() { return new Node(); }
    createBuffer(...args) { return new PCM(...args); }
    createBufferSource() { const node = new Node(); this.nodes.push(node); return node; }
    advance(seconds) {
        this.currentTime += seconds;
        for (const node of [...this.nodes]) if (!node.ended && node.stopAt !== undefined && node.stopAt <= this.currentTime) {
            node.ended = true; node.onended?.();
        }
    }
}
class Media extends EventTarget { duration = 24; currentTime = 0; paused = false; ended = false; seeking = false; readyState = 4; networkState = 1; playbackRate = 1; }
class Sound extends EventTarget {
    constructor(doc, h) { super(); this.doc = doc; this.h = h; this.context = h.context; this.effects = []; this.gate = deferred(); this.src = doc.path; this.loadCalls = 0; this.playCalls = []; }
    async load() {
        this.loadCalls++;
        if (!this.h.autoLoad) await this.gate.promise;
        if (this.doc.uuid.includes("stream")) this.element = new Media();
        else this.buffer = this.doc.uuid.includes("huge") ? new PCM(2, PCM_BUDGET_BYTES, 10) : this.h.original;
    }
    get duration() { return this.buffer?.duration ?? this.element?.duration; }
    get isBuffer() { return !!this.buffer && !!this.sourceNode; }
    async play(options) {
        if (this.element && this.playCalls.length) throw new Error("Media element rebound");
        this.playCalls.push(options); this.playing = true; this.startTime = this.context.currentTime - options.offset;
        if (this.element) this.element.currentTime = options.offset;
        if (this.h.playGate) { const gate = this.h.playGate; this.h.playGate = null; await gate.promise; }
    }
    async stop() { this.playing = false; this.stopped = true; }
    async fade(volume) { this.volume = volume; }
    unscheduleAll() {}
}
function harness(t) {
    const h = { now: 1000, context: new Context(), original: new PCM(2, 240, 10), sounds: [], autoLoad: true, ended: [], docs: new Map() };
    h.doc = id => {
        if (!h.docs.has(id)) h.docs.set(id, { uuid: uuid(id), path: `audio/${id}.wav`, volume: .4, channel: "music", context: h.context,
            getFlag() { return undefined; } });
        return h.docs.get(id);
    };
    h.player = new ClipPreviewController({ resolveSound: async reference => h.doc(reference.split(".").at(-1)),
        createSound: doc => { const sound = new Sound(doc, h); h.sounds.push(sound); return sound; },
        audioUnlocked: () => true });
    h.advance = seconds => { h.now += seconds * 1000; h.context.advance(seconds); };
    t.after(async () => { await h.player.destroy(); await flush(); });
    return h;
}

test("retained editor metadata reloads after source path, inherited channel or context changes", async t => {
    for (const change of ["path", "channel", "context"]) {
        const h = harness(t), doc = h.doc("a");
        doc.channel = ""; doc.parent = { channel: "music" };
        assert.equal((await h.player.prepare({ soundUuid: uuid("a"), editorMetadata: true })).ready, true);
        const previous = h.player._prepared;
        if (change === "path") doc.path = "replacement.wav";
        else if (change === "channel") doc.parent.channel = "environment";
        else doc.context = h.context = new Context();
        assert.equal(h.player.waveformSource(doc.uuid), null);
        const result = await h.player.prepare({ soundUuid: uuid("a"), clipSettings: {} });
        assert.equal(result.ready, true); assert.equal(h.sounds.length, 2);
        assert.equal(previous.released, true); assert.notEqual(h.player._prepared, previous);
        assert.equal(h.player._prepared.source.path, doc.path);
        assert.equal(h.player._prepared.source.channel, doc.parent.channel);
        assert.equal(h.player._prepared.source.context, doc.context);
    }
});

test("invalidating an idle editor source releases its PCM and the next request loads fresh audio", async t => {
    const h = harness(t);
    await h.player.prepare({ soundUuid: uuid("a"), editorMetadata: true });
    assert.ok(h.player.diagnostics().sourcePcmBytes > 0);
    await h.player.invalidateSource(uuid("a")); await flush();
    assert.equal(h.player.diagnostics().managedSounds, 0); assert.equal(h.player.diagnostics().pcmBytes, 0);
    h.doc("a").path = "fresh.wav";
    const result = await h.player.prepare({ soundUuid: uuid("a"), editorMetadata: true });
    assert.equal(result.ready, true); assert.equal(h.sounds.at(-1).src, "fresh.wav");
});

test("a source change during A–B buffer construction cannot publish a prepared clip", async t => {
    const h = harness(t), createBuffer = h.context.createBuffer.bind(h.context);
    h.context.createBuffer = (...args) => {
        h.doc("a").path = "changed-during-build.wav";
        return createBuffer(...args);
    };
    const result = await h.player.prepare({ soundUuid: uuid("a"), editorMetadata: true,
        clipSettings: { loopStartSec: 2, loopEndSec: 10, loopEnabled: true, loopFadeSec: 1 } });
    assert.equal(result.ready, false); assert.match(result.error, /cancelled|source changed/i);
    await flush();
    assert.equal(h.player.diagnostics().pcmBytes, 0); assert.equal(h.player.diagnostics().managedSounds, 0);
});

test("preview seeking retains the native Sound, respects trim, and restores the target envelope", async t => {
    for (const id of ["a", "stream-a"]) {
        const h = harness(t), owner = Symbol();
        const settings = normalizeClipSettings({ startSec: 2, endSec: 22, fadeOutSec: 4 }, 24);
        await h.player.preview(uuid(id), settings, { owner }); h.advance(3);
        const entry = h.player._current, voice = entry.voice, prepared = voice.prepared;
        await h.player.updatePreview(uuid(id), settings, { owner, positionSec: 20 });
        assert.equal(voice.measure().positionSec, 20);
        assert.equal(h.player._current, entry); assert.equal(entry.voice, voice); assert.equal(voice.prepared, prepared);
        assert.equal(h.sounds.length, 1); assert.equal(entry.sound.loadCalls, 1);
        assert.deepEqual(voice.clip.settings, settings);
        assert.equal(voice.envelope.gain.events.filter(e => e.type === "set").at(-1).value, .5);
        await h.player.updatePreview(uuid(id), settings, { owner, positionSec: -10 });
        assert.equal(voice.measure().positionSec, 2);
        if (!voice.buffered) assert.equal(entry.sound.playCalls.length, 1);
        await h.player.updatePreview(uuid(id), settings, { owner, positionSec: 30 }); await flush();
        assert.equal(h.player.diagnostics().preview, false);
        assert.equal(h.player.diagnostics().managedSounds, 0); assert.equal(h.player.diagnostics().sourceNodes, 0);
    }
});

test("preview seeks reuse the prepared A–B seam and return from the loop to its intro", async t => {
    const h = harness(t), owner = Symbol(), settings = normalizeClipSettings({ startSec: 2, endSec: 22,
        loopStartSec: 5, loopEndSec: 13, loopEnabled: true, loopFadeSec: 2 }, 24);
    await h.player.preview(uuid("a"), settings, { owner }); h.advance(20);
    const voice = h.player._current.voice, loopBuffer = voice.loopBuffer, bytes = h.player.diagnostics().pcmBytes;
    await h.player.updatePreview(uuid("a"), settings, { owner, positionSec: 11.5 });
    assert.equal(voice.measure().phase, "seam");
    assert.ok(voice.measure().positions.some(p => p.positionSec === 11.5));
    await h.player.updatePreview(uuid("a"), settings, { owner, positionSec: 3 });
    assert.equal(voice.measure().positionSec, 3); assert.equal(voice.measure().phase, "intro");
    await h.player.updatePreview(uuid("a"), settings, { owner, positionSec: 15 });
    assert.ok(voice.measure().positionSec >= 5 && voice.measure().positionSec < 13);
    assert.equal(voice.loopBuffer, loopBuffer); assert.equal(h.player.diagnostics().pcmBytes, bytes);
    assert.equal(h.sounds.length, 1); assert.ok(h.player.diagnostics().maxSourceNodes <= 4);
});

test("only the latest owned preview seek applies and a pending seek cannot revive a stopped preview", async t => {
    const h = harness(t), owner = Symbol(), settings = normalizeClipSettings({}, 24);
    await h.player.preview(uuid("a"), settings, { owner });
    await Promise.all([h.player.updatePreview(uuid("a"), settings, { owner, positionSec: 7 }),
        h.player.updatePreview(uuid("a"), settings, { owner, positionSec: 15 })]);
    assert.equal(h.player._current.voice.measure().positionSec, 15);
    await h.player.updatePreview(uuid("a"), settings, { owner: Symbol(), positionSec: 2 });
    assert.equal(h.player._current.voice.measure().positionSec, 15);
    await assert.rejects(h.player.updatePreview(uuid("a"), settings, { owner, positionSec: NaN }), /position/i);
    const gate = deferred(), original = h.player._configureEntry.bind(h.player);
    h.player._configureEntry = async (...args) => { await gate.promise; return original(...args); };
    const pending = h.player.updatePreview(uuid("a"), settings, { owner, positionSec: 4 }); await flush();
    await h.player.endPreview({ owner }); gate.resolve(); await pending;
    assert.equal(h.player.diagnostics().preview, false); assert.equal(h.player.diagnostics().managedSounds, 0);
});

test("preview boundary edits retain the Sound and audible position instead of restarting at S", async t => {
    const h = harness(t), owner = Symbol();
    const settings = normalizeClipSettings({ startSec: 2, endSec: 22, loopStartSec: 5, loopEndSec: 18 }, 24);
    await h.player.preview(uuid("a"), settings, { owner });
    h.advance(7);
    const entry = h.player._current, voice = entry.voice, oldSource = [...voice.sources][0];
    await h.player.updatePreview(uuid("a"), { ...settings, startSec: 3, endSec: 21 }, { owner });
    assert.equal(h.player._current, entry); assert.equal(entry.voice, voice);
    assert.equal(h.sounds.length, 1); assert.equal(h.sounds[0].loadCalls, 1);
    assert.equal(voice.measure().positionSec, 9);
    assert.equal(oldSource.stopAt, h.context.currentTime); assert.equal(oldSource.connected, null);
    assert.deepEqual([...voice.sources][0].started, { when: 7, offset: 9 });
    h.advance(1); assert.equal(voice.measure().positionSec, 10);
    const nodes = h.context.nodes.length;
    await h.player.updatePreview(uuid("a"), { ...settings, startSec: 3, endSec: 21, fadeInSec: 2 }, { owner });
    assert.equal(h.context.nodes.length, nodes, "envelope-only edits must retain the source node");
    assert.equal(voice.measure().positionSec, 10);
});

test("preview preserves both sides of an unchanged smooth seam and exits from its dominant source", async t => {
    for (const elapsed of [9.5, 10.5, 16.5]) {
        const h = harness(t), owner = Symbol();
        const settings = normalizeClipSettings({ startSec: 2, endSec: 22, loopStartSec: 5, loopEndSec: 13,
            loopEnabled: true, loopFadeSec: 2 }, 24);
        await h.player.preview(uuid("a"), settings, { owner }); h.advance(elapsed);
        const before = h.player._current.voice.measure();
        await h.player.updatePreview(uuid("a"), { ...settings, startSec: 3, endSec: 21 }, { owner });
        const after = h.player._current.voice.measure();
        assert.deepEqual(after.positions, before.positions);
        await h.player.updatePreview(uuid("a"), { ...settings, loopEnabled: false }, { owner });
        assert.equal(h.player._current.voice.measure().positionSec, before.positionSec);
        assert.ok(h.player.diagnostics().maxSourceNodes <= 4);
    }
});

test("stream preview edits preserve the media element and seek only when a new trim excludes its position", async t => {
    const h = harness(t), owner = Symbol(), settings = normalizeClipSettings({}, 24);
    await h.player.preview(uuid("stream-a"), settings, { owner });
    const entry = h.player._current; entry.sound.element.currentTime = 8; h.advance(8);
    await h.player.updatePreview(uuid("stream-a"), { ...settings, endSec: 20, loopEndSec: 20 }, { owner });
    assert.equal(entry.sound.element.currentTime, 8); assert.equal(entry.sound.playCalls.length, 1);
    await h.player.updatePreview(uuid("stream-a"), { ...settings, startSec: 10, loopStartSec: 10 }, { owner });
    assert.equal(entry.sound.element.currentTime, 10); assert.equal(entry.sound.playCalls.length, 1);
    assert.equal(h.player.waveformSource(uuid("stream-a")), null);
});

test("queued preview edits apply only the latest draft and cannot revive a stopped or foreign preview", async t => {
    const h = harness(t), owner = Symbol(), settings = normalizeClipSettings({}, 24);
    await h.player.preview(uuid("a"), settings, { owner }); h.advance(5);
    const first = h.player.updatePreview(uuid("a"), { ...settings, startSec: 1, loopStartSec: 1 }, { owner });
    const last = h.player.updatePreview(uuid("a"), { ...settings, startSec: 2, loopStartSec: 2 }, { owner });
    await Promise.all([first, last]);
    assert.equal(h.player._current.voice.clip.settings.startSec, 2);
    assert.equal(h.player._current.voice.measure().positionSec, 5);
    await h.player.updatePreview(uuid("a"), settings, { owner: Symbol() });
    assert.equal(h.player._current.voice.clip.settings.startSec, 2);
    const pending = h.player.updatePreview(uuid("a"), settings, { owner });
    await h.player.endPreview({ owner }); await pending;
    assert.equal(h.player.diagnostics().managedSounds, 0); assert.equal(h.player.diagnostics().sourceNodes, 0);
    assert.equal(h.player.diagnostics().pcmBytes, 0);
});

test("preview loop activation preserves its intro; trimming past the playhead finishes and frees the preview", async t => {
    const h = harness(t), owner = Symbol();
    const settings = normalizeClipSettings({ startSec: 2, endSec: 22, loopStartSec: 5, loopEndSec: 13, loopFadeSec: 2 }, 24);
    await h.player.preview(uuid("a"), settings, { owner }); h.advance(3.5);
    await h.player.updatePreview(uuid("a"), { ...settings, loopEnabled: true }, { owner });
    assert.equal(h.player._current.voice.measure().phase, "intro");
    assert.equal(h.player._current.voice.measure().positionSec, 5.5);
    await h.player.updatePreview(uuid("a"), { ...settings, endSec: 5, loopStartSec: 2, loopEndSec: 5, loopFadeSec: 1 }, { owner });
    await flush();
    assert.equal(h.player.diagnostics().preview, false); assert.equal(h.player.diagnostics().managedSounds, 0);
});

test("a rejected preview edit preserves its healthy clip, position and sources", async t => {
    const h = harness(t), owner = Symbol();
    h.original = new PCM(2, 33500000, 33500000 / 24);
    const settings = normalizeClipSettings({}, 24);
    await h.player.preview(uuid("a"), settings, { owner }); h.advance(5);
    const voice = h.player._current.voice, source = [...voice.sources][0];
    await assert.rejects(h.player.updatePreview(uuid("a"), { ...settings, loopEnabled: true }, { owner }), /budget/);
    assert.equal(h.player._current.voice, voice); assert.equal(voice.clip.settings.loopEnabled, false);
    assert.equal(voice.measure().positionSec, 5); assert.equal([...voice.sources][0], source);
    assert.equal(source.stopAt, 24); assert.equal(h.sounds.length, 1);
});

test("large Foundry originals remain playable without allocating or charging derived PCM", async t => {
    const h = harness(t); h.original = new PCM(2, 22000000, 48000);
    const settings = normalizeClipSettings({}, h.original.duration), owner = Symbol();
    await h.player.preview(uuid("a"), settings, { owner });
    const diagnostics = h.player.diagnostics();
    assert.ok(diagnostics.sourcePcmBytes > PCM_BUDGET_BYTES);
    assert.equal(diagnostics.derivedPcmBytes, 0); assert.equal(diagnostics.pcmBytes, diagnostics.sourcePcmBytes);
    assert.equal(h.player._current.voice.loopBuffer, null); assert.equal(h.sounds.length, 1);
    await h.player.endPreview({ owner }); assert.equal(h.player.diagnostics().pcmBytes, 0);
});

test("native PCM admission depends on ownership across rates, channels and durations, never asset identity", async t => {
    for (const channels of [1, 2, 6]) for (const rate of [22050, 44100, 48000, 96000]) {
        const h = harness(t); h.original = new PCM(channels, rate * 720, rate);
        let allocations = 0; const create = h.context.createBuffer.bind(h.context);
        h.context.createBuffer = (...args) => { allocations++; return create(...args); };
        const settings = normalizeClipSettings({}, h.original.duration);
        await h.player.preview(uuid("a"), settings, { owner: "matrix" });
        assert.equal(allocations, 0); assert.equal(h.player.diagnostics().derivedPcmBytes, 0);
        assert.equal(h.player.diagnostics().sourcePcmBytes, rate * 720 * channels * 4);
        await h.player.endPreview({ owner: "matrix" });
        assert.equal(h.player.diagnostics().pcmBytes, 0);
    }
});

test("competing loop preparations serialize allocations after cancellation and release reservations", async t => {
    const h = harness(t); h.original = new PCM(2, 200000, 1000);
    h.original.data = Array.from({ length: 2 }, () => new Float32Array(200000).fill(.1));
    h.context.createBuffer = (channels, length, rate) => {
        const buffer = new PCM(channels, length, rate);
        buffer.data = Array.from({ length: channels }, () => new Float32Array(length)); return buffer;
    };
    assert.equal((await h.player.prepare({ soundUuid: uuid("a"), editorMetadata: true })).ready, true);
    const entry = h.player._prepared, callbacks = [], nativeTimeout = globalThis.setTimeout;
    let clock = 0, maxPending = 0;
    t.mock.method(performance, "now", () => clock += 9);
    const mocked = t.mock.method(globalThis, "setTimeout", (callback, ms, ...args) => {
        if (ms === 0) { callbacks.push(() => callback(...args)); return 0; }
        return nativeTimeout(callback, ms, ...args);
    });
    const attempts = [100, 110, 120].map(loopEndSec => h.player._configureEntry(entry,
        normalizeClipSettings({ loopEnabled: true, loopEndSec, loopFadeSec: 2 }, 200)));
    const settled = Promise.allSettled(attempts);
    for (let turns = 0; turns < 100; turns++) {
        await flush(); maxPending = Math.max(maxPending, callbacks.length);
        if (!callbacks.length) break;
        callbacks.shift()();
    }
    mocked.mock.restore();
    const results = await settled;
    assert.ok(maxPending <= 1, "Only one allocation may be under construction");
    assert.equal(results.at(-1).status, "fulfilled");
    assert.equal(entry.preparedData.clip.settings.loopEndSec, 120);
    assert.equal(entry.buildBytes, 0); assert.equal(entry.buildTask, null);
    assert.equal(h.player.diagnostics().derivedPcmBytes, entry.preparedData.loopBuffer.length * 8);
});

test("opening an oversized saved loop reads editable metadata without allocating its cycle", async t => {
    const h = harness(t); h.original = new PCM(2, 33500000, 48000);
    h.doc("a").getFlag = () => ({ loopEnabled: true });
    let allocations = 0;
    h.context.createBuffer = () => { allocations++; throw Error("Metadata must not allocate PCM"); };
    const result = await h.player.prepare({ soundUuid: uuid("a"), editorMetadata: true });
    assert.equal(result.ready, true); assert.equal(result.clip.settings.loopEnabled, true); assert.equal(allocations, 0);
    assert.equal(h.player._prepared.preparedData, undefined);
    assert.equal(h.player.diagnostics().maxPcmBytes, h.player.diagnostics().sourcePcmBytes);
    await h.player.clearEditorPreparation(uuid("a")); assert.equal(h.player.diagnostics().pcmBytes, 0);
});

test("fade-only edits reuse an A–B buffer and a large original does not consume its allocation budget", async t => {
    const h = harness(t); h.original = new PCM(2, 22000000, 48000);
    // A short loop at the start keeps the fixture's sparse sample storage sufficient.
    const settings = normalizeClipSettings({ loopStartSec: 0, loopEndSec: .1, loopEnabled: true, loopFadeSec: .02 }, h.original.duration);
    await h.player.preview(uuid("a"), settings, { owner: "editor" });
    const voice = h.player._current.voice, cycle = voice.loopBuffer, nodes = h.context.nodes.length;
    h.context.createBuffer = () => { throw Error("An unchanged loop must not be rebuilt"); };
    await h.player.updatePreview(uuid("a"), { ...settings, crossfadeSec: 5, fadeInSec: 1 }, { owner: "editor" });
    assert.equal(voice.loopBuffer, cycle); assert.equal(h.context.nodes.length, nodes);
    assert.equal(h.player.diagnostics().derivedPcmBytes, cycle.length * cycle.numberOfChannels * 4);
});

test("closing another editor cannot stop the current owner's preview", async t => {
    const h = harness(t), ownerA = Symbol("editor-a"), ownerB = Symbol("editor-b");

    await h.player.preview(uuid("preview-a"), normalizeClipSettings({}, 24), { owner: ownerA });
    await h.player.preview(uuid("preview-b"), normalizeClipSettings({}, 24), { owner: ownerB });
    await h.player.endPreview({ owner: ownerA }); await flush();
    assert.equal(h.player.diagnostics().preview, true);
    assert.equal(h.player.diagnostics().currentSoundUuid, uuid("preview-b"));
    await h.player.endPreview({ owner: ownerB }); await flush();
    assert.equal(h.player.diagnostics().preview, false);
    assert.equal(h.player.diagnostics().currentSoundUuid, null);
});

test("closing an editor cancels its preview before native loading finishes", async t => {
    const h = harness(t), owner = Symbol("editor");
    h.autoLoad = false;
    const preview = h.player.preview(uuid("preview"), normalizeClipSettings({}, 24), { owner });
    await flush();
    await h.player.endPreview({ owner });
    h.sounds.at(-1).gate.resolve(); await preview; await flush();
    assert.equal(h.player.diagnostics().preview, false);
    assert.equal(h.player.diagnostics().managedSounds, 0);
    assert.equal(h.context.nodes.length, 0);
});

test("an obsolete preview does not start preparing after delayed disposal of its old voice", async t => {
    const h = harness(t);
    await h.player.preview(uuid("a"), {});
    const original = h.player._current, gate = deferred(), release = h.player._release.bind(h.player);
    h.player._release = async entry => { if (entry === original) await gate.promise; return release(entry); };
    const older = h.player.preview(uuid("preview-a"), normalizeClipSettings({}, 24)); await flush();
    const latest = h.player.preview(uuid("preview-b"), normalizeClipSettings({}, 24)); await latest;
    gate.resolve(); await older; await flush();
    assert.equal(h.player.diagnostics().currentSoundUuid, uuid("preview-b"));
    assert.equal(h.sounds.some(s => s.doc.uuid === uuid("preview-a")), false);
    assert.equal(h.player.diagnostics().managedSounds, 1);
});

test("closing during native stream play retains its muted effect until play drains and cannot report a stale preview", async t => {
    const h = harness(t);
    const gate = h.playGate = deferred(), owner = Symbol("editor");
    const starting = h.player.preview(uuid("stream-preview"), normalizeClipSettings({}, 24), { owner }); await flush();
    const sound = h.sounds.at(-1);
    const ending = h.player.endPreview({ owner }); await flush();
    assert.equal(sound.effects.length, 1);
    assert.equal(sound.effects[0].gain.value, 0);
    gate.resolve(); await Promise.all([starting, ending]); await flush();
    assert.equal(sound.effects.length, 0); assert.equal(sound.playing, false);
    assert.equal(h.player.diagnostics().preview, false);
    assert.equal(h.player.diagnostics().localStatus, "idle");
    assert.equal(h.player.diagnostics().currentSoundUuid, null);
});

test("failed and timed out native loads cannot start a stale preview", async t => {
    const h = harness(t);
    h.autoLoad = false;
    h.player.loadTimeoutMs = 20;
    await assert.rejects(h.player.preview(uuid("blocked"), {}), /timeout/);
    h.player.loadTimeoutMs = 15000;
    const blocked = h.sounds[0];
    h.autoLoad = true;
    const next = h.player.preview(uuid("next"), {});
    await flush();
    assert.equal(h.sounds.length, 1);
    blocked.gate.resolve();
    await next;
    assert.equal(h.sounds.length, 2);
    assert.equal(h.player.status().currentSoundUuid, uuid("next"));
    assert.equal(h.context.nodes.length, 1);
    h.autoLoad = false;
    const bad = h.player.preview(uuid("failed"), {});
    await flush();
    const last = h.sounds.at(-1);
    last.failed = true;
    last.gate.resolve();
    await assert.rejects(bad, /loading failed/);
    assert.equal(h.player.diagnostics().managedSounds, 0);
});

test("preview rejects stream loops and leaves the stream's effects untouched", async t => {
    const h = harness(t);
    await assert.rejects(h.player.preview(uuid("stream-a"), { loopEnabled: true }), /requires buffered/);
    assert.equal(h.sounds[0].effects.length, 0);
    assert.equal(h.player.diagnostics().managedSounds, 0);
});

test("fifty rapid switches keep a single native load in flight", async t => {
    const h = harness(t);
    h.autoLoad = false;
    const attempts = [];
    for (let i = 0; i < 50; i++) {
        attempts.push(h.player.preview(uuid(String(i)), {}));
        await flush();
    }
    assert.equal(h.sounds.length, 1);
    h.autoLoad = true;
    h.sounds[0].gate.resolve();
    await Promise.all(attempts);
    assert.equal(h.sounds.length, 2);
    assert.equal(h.player.status().currentSoundUuid, uuid("49"));
    assert.equal(h.player.diagnostics().managedSounds, 1);
});
