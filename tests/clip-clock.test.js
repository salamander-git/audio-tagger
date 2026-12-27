import { test } from "node:test";
import assert from "node:assert/strict";
import { ClipVoice } from "../scripts/audio/ClipVoice.js";
import { buildLoopBuffer, evaluateClip, normalizeClipSettings, validateClipForBuffer } from "../scripts/audio/ClipTimeline.js";

const close = (actual, expected, tolerance = 1e-8) => assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} != ${expected}`);
const modulo = (value, period) => ((value % period) + period) % period;
class Param {
    value = 1; events = [];
    setValueAtTime(value, when) { this.events.push({ type: "set", value, when }); }
    linearRampToValueAtTime(value, when) { this.events.push({ type: "ramp", value, when }); }
    setValueCurveAtTime(value, when, duration) { this.events.push({ type: "curve", value, when, duration }); }
    cancelScheduledValues() {}
}
class Node {
    gain = new Param(); playbackRate = new Param(); detune = { value: 0 };
    connect() {} disconnect() {}
    start(when, offset) { this.startAt = when; this.offset = offset; }
    stop(when) { this.stopAt = when; }
}
class Buffer {
    constructor(channels, length, sampleRate) {
        Object.assign(this, { numberOfChannels: channels, length, sampleRate, duration: length / sampleRate });
        this.samples = Array.from({ length: channels }, () => Float32Array.from({ length }, (_, i) => i / length * .25));
    }
    getChannelData(channel) { return this.samples[channel]; }
}
function context(sampleRate) {
    return { sampleRate, currentTime: 0, state: "running", destination: new Node(), nodes: [],
        createGain: () => new Node(), createBuffer: (...args) => new Buffer(...args),
        createBufferSource() { const node = new Node(); this.nodes.push(node); return node; } };
}
const makeClip = (extra = {}) => ({ durationSec: 8, settings: normalizeClipSettings({ startSec: 2.001,
    endSec: 7.999, loopStartSec: 5.004, loopEndSec: 5.501, loopFadeSec: .053, loopEnabled: true, ...extra }, 8) });
async function prepared(ctx, original, clip) {
    return { clip, renderClip: validateClipForBuffer(clip, original),
        loopBuffer: await buildLoopBuffer(ctx, original, clip.settings) };
}
// Independent model of the Web Audio source's public start/loop parameters.
function sourcePosition(source, now) {
    const raw = source.offset + (now - source.startAt) * source.playbackRate.value;
    return source.loop && raw >= source.loopEnd
        ? source.loopStart + modulo(raw - source.loopStart, source.loopEnd - source.loopStart) : raw;
}

for (const rate of [44100, 48000, 96000]) {
    test(`soft A-B has one canonical native period at ${rate} Hz through eight hours and late join`, async () => {
        const ctx = context(rate), original = new Buffer(1, rate * 8, rate), clip = makeClip();
        const data = await prepared(ctx, original, clip), s = clip.settings;
        const period = s.loopEndSec - s.loopStartSec - s.loopFadeSec;
        const intro = s.loopEndSec - s.loopFadeSec - s.startSec;
        for (const elapsedSec of [0, intro + .023, 3600.131]) {
            const voice = new ClipVoice({ sound: { buffer: original, context: ctx }, volume: .4 }, data);
            ctx.currentTime = 0;
            await voice.start({ elapsedSec, when: .125 });
            const cycle = [...voice.sources].find(source => source.loop);
            assert.equal(cycle.buffer, data.loopBuffer);
            close(cycle.loopEnd, period, 0);
            assert.equal(cycle.playbackRate.value, 1); assert.equal(cycle.detune.value, 0);
            if (elapsedSec < intro) {
                const first = [...voice.sources].find(source => !source.loop);
                close(first.stopAt, .125 + intro); close(cycle.startAt, first.stopAt);
                close(first.offset, s.startSec);
            }
            for (const duration of [10.123, 3600.257, 8 * 3600.379]) {
                ctx.currentTime = .125 + duration;
                const nativePhase = sourcePosition(cycle, ctx.currentTime);
                const expectedPhase = modulo(elapsedSec + duration - intro, period);
                close(nativePhase, expectedPhase);
                const measurement = voice.measure(), expected = evaluateClip(clip, elapsedSec + duration);
                close(measurement.positionSec, expected.positionSec); close(measurement.periodSec, period, 0);
            }
            voice.dispose();
        }
    });

    test(`hard A-B and full-range repeat retain fractional native boundaries at ${rate} Hz`, async () => {
        const ctx = context(rate), original = new Buffer(1, rate * 8, rate);
        for (const clip of [makeClip({ loopFadeSec: 0 }), makeClip({ loopEnabled: false })]) {
            const repeat = !clip.settings.loopEnabled;
            const voice = new ClipVoice({ sound: { buffer: original, context: ctx }, volume: 1 }, await prepared(ctx, original, clip));
            await voice.start({ elapsedSec: 0, when: 0, repeat });
            const [source] = voice.sources, s = clip.settings;
            assert.equal(source.loopStart, repeat ? s.startSec : s.loopStartSec);
            assert.equal(source.loopEnd, repeat ? s.endSec : s.loopEndSec);
            for (const time of [3600.123, 8 * 3600.257]) {
                ctx.currentTime = time;
                close(sourcePosition(source, time), evaluateClip(clip, time, repeat).positionSec);
            }
            voice.dispose(); ctx.currentTime = 0;
        }
    });
}

test("canonical fade envelopes and preview edits do not reintroduce a quantized loop clock", async () => {
    const ctx = context(44100), original = new Buffer(1, 44100 * 8, 44100), clip = makeClip({ fadeInSec: .3 });
    const voice = new ClipVoice({ sound: { buffer: original, context: ctx }, volume: 1 }, await prepared(ctx, original, clip));
    await voice.start({ elapsedSec: 0, when: .125 });
    assert.ok(voice.envelope.gain.events.some(event => event.type === "ramp" && Math.abs(event.when - .425) < 1e-12));
    const sources = [...voice.sources];
    ctx.currentTime = 3600.125;
    const before = voice.measure();
    const next = { ...clip, settings: { ...clip.settings, fadeOutSec: .2 } };
    voice.reconfigure(await prepared(ctx, original, next));
    assert.deepEqual([...voice.sources], sources);
    close(voice.measure().positionSec, before.positionSec);
    voice.reconfigure(await prepared(ctx, original, next), { positionSec: 5.2 });
    close(voice.measure().positionSec, 5.2);
    assert.ok(sources.every(source => source.stopAt === ctx.currentTime));
    voice.dispose();
});
