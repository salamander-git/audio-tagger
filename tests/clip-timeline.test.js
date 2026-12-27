import { test } from "node:test";
import assert from "node:assert/strict";
import { buildLoopBuffer, evaluateClip, linearClipEnvelope, normalizeClipSettings, pcmBytes, validateClipForBuffer } from "../scripts/audio/ClipTimeline.js";

const close = (a, b, tolerance = 1e-6) => assert.ok(Math.abs(a - b) < tolerance, `${a} != ${b}`);
const settings = extra => normalizeClipSettings({ startSec: 2, endSec: 20, loopStartSec: 5, loopEndSec: 13,
    loopEnabled: true, loopFadeSec: 2, ...extra }, 24);
const clip = extra => ({ durationSec: 24, settings: settings(extra) });

test("linear fades retain their logical gain on short ranges, overlap and late restoration", () => {
    const range = extra => ({ durationSec: 4, settings: normalizeClipSettings({ endSec: 4, ...extra }, 4) });
    close(linearClipEnvelope(range({ fadeInSec: 10 }), 1).gain, .1);
    close(linearClipEnvelope(range({ fadeInSec: 3, fadeOutSec: 3 }), 2).gain, 2 / 3);
    close(linearClipEnvelope(range({ fadeOutSec: 6 }), 1).gain, .5);
    close(linearClipEnvelope(range({ fadeOutSec: 2 }), 3).gain, .5);
    assert.equal(linearClipEnvelope(range({ fadeInSec: 10 }), 4).gain, 0);
    close(linearClipEnvelope(range({fadeInSec: 3, fadeOutSec: 4}), 3, false, {atOffsetSec: 0, durationSec: 1}).gain, 1 / 3);
});

class Buffer {
    constructor(channels, length, rate) { Object.assign(this, { numberOfChannels: channels, length, sampleRate: rate, duration: length / rate }); this.channels = Array.from({ length: channels }, () => new Float32Array(length)); }
    getChannelData(index) { return this.channels[index]; }
}

test("four boundaries and fade validation reject invalid/nonfinite data without repairing user input", () => {
    for (const input of [{ startSec: -1 }, { endSec: 25 }, { startSec: 7, loopStartSec: 5 }, { loopEndSec: 4 },
        { loopFadeSec: 4.1 }, { crossfadeSec: Infinity }, { fadeInSec: NaN }, { loopEnabled: "true" }, { schemaVersion: 2 }]) {
        assert.throws(() => settings(input), TypeError);
    }
    assert.equal(normalizeClipSettings({}, 3).loopFadeSec, .2);
    assert.equal(normalizeClipSettings({}, 3).crossfadeSec, .2);
    assert.equal(normalizeClipSettings({}, .1).loopFadeSec, .05);
    assert.equal(normalizeClipSettings({ crossfadeSec: 2, loopFadeSec: 1 }, 3).crossfadeSec, 2);
});

test("range trims S/E, full-range repeat and hard A–B preserve the intro", () => {
    assert.equal(evaluateClip(clip({ loopEnabled: false }), 0).positionSec, 2);
    assert.equal(evaluateClip(clip({ loopEnabled: false }), 18).ended, true);
    assert.equal(evaluateClip(clip({ loopEnabled: false }), 20, true).positionSec, 4);
    const hard = clip({ loopFadeSec: 0 });
    assert.equal(evaluateClip(hard, 10).positionSec, 12);
    assert.equal(evaluateClip(hard, 11).positionSec, 5);
    assert.equal(evaluateClip(hard, 19).positionSec, 5);
});

test("soft A–B maps both original positions and incoming wins the midpoint", () => {
    const c = clip();
    assert.equal(evaluateClip(c, 8).positionSec, 10);
    const seam = evaluateClip(c, 9);
    assert.deepEqual(seam.positions, [{ positionSec: 11, gain: 1 }, { positionSec: 5, gain: 0 }]);
    assert.equal(evaluateClip(c, 10).positionSec, 6);
    assert.equal(evaluateClip(c, 11).positionSec, 7);
    assert.equal(evaluateClip(c, 15).positionSec, 11);
    for (let time = 9; time < 11; time += .01) {
        const p = evaluateClip(c, time).positions;
        close(p[0].gain ** 2 + p[1].gain ** 2, 1);
    }
});

test("derived cycle is one period with correct PCM channels and unchanged cached original", async () => {
    const original = new Buffer(2, 240, 10);
    original.channels.forEach((data, channel) => data.forEach((_, i) => data[i] = (i + channel) / 1000));
    const before = original.channels.map(data => data.slice());
    let reserved;
    const result = await buildLoopBuffer({ createBuffer: (...args) => new Buffer(...args) }, original, settings(), { reserve: bytes => reserved = bytes });
    assert.equal(result.duration, 6);
    assert.equal(reserved, pcmBytes(result));
    for (let channel = 0; channel < 2; channel++) {
        close(result.channels[channel][0], original.channels[channel][110]);
        close(result.channels[channel][10], (original.channels[channel][120] + original.channels[channel][60]) / Math.SQRT2);
        close(result.channels[channel][20], original.channels[channel][70]);
        close(result.channels[channel][59], original.channels[channel][109]);
        assert.deepEqual(original.channels[channel], before[channel]);
    }
});

test("soft-loop PCM samples canonical source times across rates, channels and chunk boundaries", async () => {
    for (const rate of [8000, 44100, 48000, 96000]) for (const channels of [1, 2, 6]) {
        const original = new Buffer(channels, Math.ceil(rate * 1.5), rate);
        original.channels.forEach((data, channel) => {
            for (let i = 0; i < data.length; i++) data[i] = Math.sin(i * .17 + channel) * .25;
        });
        const before = original.channels.map(data => data.slice());
        const clip = validateClipForBuffer({ durationSec: original.duration, settings: normalizeClipSettings({
            loopEnabled: true, loopStartSec: .12345, loopEndSec: 1.4567, loopFadeSec: .1176 }, original.duration) }, original);
        const s = clip.settings, a = s.loopStartSec * rate, seamStart = (s.loopEndSec - s.loopFadeSec) * rate, x = s.loopFadeSec * rate;
        const result = await buildLoopBuffer({ createBuffer: (...args) => new Buffer(...args) }, original, s);
        const period = s.loopEndSec - s.loopStartSec - s.loopFadeSec;
        assert.equal(result.length, Math.ceil(period * rate));
        assert.ok(result.duration >= period && result.duration - period < 1 / rate + 1e-12);
        for (let channel = 0; channel < channels; channel++) {
            const sample = frame => {
                const index = Math.floor(frame), fraction = frame - index;
                return before[channel][index] * (1 - fraction) + before[channel][index + 1] * fraction;
            };
            for (const i of [...new Set([0, Math.ceil(x) - 1, Math.ceil(x), 32767, 32768, result.length - 1])].filter(i => i >= 0 && i < result.length)) {
                const expected = i < x ? sample(seamStart + i) * Math.cos(i / x * Math.PI / 2)
                    + sample(a + i) * Math.sin(i / x * Math.PI / 2) : sample(a + i);
                close(result.channels[channel][i], expected);
            }
            assert.deepEqual(original.channels[channel], before[channel]);
        }
    }
});

test("half-length soft loop and zero seam remain valid, cancellation and reservation reject before playback", async () => {
    const context = { createBuffer: (...args) => new Buffer(...args) }, original = new Buffer(1, 240, 10);
    assert.equal((await buildLoopBuffer(context, original, settings({ loopFadeSec: 4 }))).duration, 4);
    assert.equal(await buildLoopBuffer(context, original, settings({ loopFadeSec: 0 })), null);
    await assert.rejects(buildLoopBuffer(context, original, settings(), { cancelled: () => true }), /cancelled/);
    await assert.rejects(buildLoopBuffer(context, original, settings(), { reserve: () => { throw new Error("budget"); } }), /budget/);
});

test("fractional markers and half an odd-frame loop retain their canonical seconds", async () => {
    const original = new Buffer(1, 240, 10);
    const input = clip({ startSec: 2.01, loopStartSec: 5.01, loopEndSec: 13.11, loopFadeSec: 4.05 });
    const rendered = validateClipForBuffer(input, original);
    assert.equal(rendered, input);
    assert.equal(rendered.settings.startSec, 2.01);
    assert.equal(rendered.settings.loopEndSec, 13.11);
    assert.equal(rendered.settings.loopFadeSec, 4.05);
    assert.equal(input.settings.startSec, 2.01);
    const pcm = await buildLoopBuffer({ createBuffer: (...args) => new Buffer(...args) }, original, rendered.settings);
    assert.equal(pcm.length, 41);
});

