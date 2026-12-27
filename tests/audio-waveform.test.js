import { test } from "node:test";
import assert from "node:assert/strict";
import { waveformPeaks, waveformPath } from "../scripts/ui/AudioWaveform.js";

const flush = () => new Promise(resolve => setImmediate(resolve));
function holdFirstYield(t) {
    let clock = 0, release, yields = 0;
    const gate = new Promise(resolve => { release = resolve; });
    const oldScheduler = globalThis.scheduler;
    t.mock.method(performance, "now", () => clock += 9);
    globalThis.scheduler = { yield: () => ++yields === 1 ? gate : Promise.resolve() };
    t.after(() => { globalThis.scheduler = oldScheduler; release(); });
    return { release };
}

test("queued aborted waveform requests do not scan PCM and different buffers share one worker", async t => {
    const gate = holdFirstYield(t), samples = new Float32Array([0, .5, 1]);
    const reads = [0, 0, 0];
    const buffers = reads.map((_, index) => ({ length: 3, numberOfChannels: 1,
        getChannelData: () => { reads[index]++; return samples; } }));
    const first = waveformPeaks(buffers[0]); await flush();
    const cancelled = new AbortController();
    const skipped = waveformPeaks(buffers[1], { signal: cancelled.signal });
    const rejected = assert.rejects(skipped, { name: "AbortError" });
    const last = waveformPeaks(buffers[2]);
    cancelled.abort(); await rejected; await flush();
    assert.deepEqual(reads, [1, 0, 0]);
    gate.release(); await Promise.all([first, last]);
    assert.deepEqual(reads, [1, 0, 1]);
});

test("signal subscribers share one scan, isolate cancellation and retain a reusable result", async t => {
    const gate = holdFirstYield(t), samples = new Float32Array([0, .5, 1]);
    let reads = 0;
    const buffer = { length: 3, numberOfChannels: 1, getChannelData: () => { reads++; return samples; } };
    const one = new AbortController(), two = new AbortController();
    const cancelled = waveformPeaks(buffer, { signal: one.signal });
    const survivor = waveformPeaks(buffer, { signal: two.signal });
    const rejected = assert.rejects(cancelled, { name: "AbortError" });
    await flush(); one.abort(); await rejected;
    gate.release(); const result = await survivor;
    assert.deepEqual([...result], [0, .5, 1]); assert.equal(reads, 1);
    two.abort();
    assert.equal(await waveformPeaks(buffer), result); assert.equal(reads, 1);
});

test("last-subscriber cancellation stops active PCM analysis before the next channel", async t => {
    const gate = holdFirstYield(t), samples = new Float32Array([0, .5, 1]);
    let reads = 0;
    const buffer = { length: 3, numberOfChannels: 2, getChannelData: () => { reads++; return samples; } };
    const owner = new AbortController(), pending = waveformPeaks(buffer, { signal: owner.signal });
    const rejected = assert.rejects(pending, { name: "AbortError" });
    await flush(); owner.abort(); await rejected;
    gate.release(); await flush(); assert.equal(reads, 1);
    assert.deepEqual([...await waveformPeaks(buffer)], [0, .5, 1]); assert.equal(reads, 3);
});

test("cache eviction never duplicates an existing queued PCM request", async t => {
    const gate = holdFirstYield(t), samples = new Float32Array(200).fill(.25);
    const buffer = { length: samples.length, numberOfChannels: 1, getChannelData: () => samples };
    const overview = waveformPeaks(buffer); await flush();
    const windows = Array.from({ length: 12 }, (_, index) => waveformPeaks(buffer, { startFrame: index + 1, endFrame: index + 4 }));
    assert.equal(waveformPeaks(buffer, { startFrame: 1, endFrame: 4 }), windows[0]);
    gate.release(); await Promise.all([overview, ...windows]);
    assert.equal(waveformPeaks(buffer), overview);
});

test("half-wave peaks retain transients and antiphase channels, ignore nonfinite samples and reuse cached PCM analysis", async () => {
    const data = [new Float32Array(2048), new Float32Array(2048)];
    data[0][15] = -.9; data[1][15] = .9; data[1][2047] = 2; data[0][20] = NaN;
    let reads = 0;
    const buffer = { length: 2048, numberOfChannels: 2, getChannelData: index => { reads++; return data[index]; } };
    const task = waveformPeaks(buffer); assert.equal(waveformPeaks(buffer), task);
    const peaks = await task;
    assert.equal(peaks.length, 1024); assert.ok(Math.abs(peaks[7] - .9) < 1e-6);
    assert.equal(peaks[1023], 1); assert.equal(peaks[10], 0); assert.equal(reads, 2);
    assert.equal(await waveformPeaks(buffer), peaks);
    assert.equal(await waveformPeaks(null), null); assert.equal(waveformPath(null), "");
    assert.ok(waveformPath(peaks).startsWith("M0 32 L")); assert.ok(waveformPath(peaks).endsWith("L1024 32 Z"));
});

test("short and silent buffers have finite half-wave geometry", async () => {
    const peaks = await waveformPeaks({ length: 3, numberOfChannels: 1, getChannelData: () => new Float32Array(3) });
    assert.equal(peaks.length, 3); assert.deepEqual([...peaks], [0, 0, 0]);
    assert.ok(!/NaN|Infinity/.test(waveformPath(peaks)));
});

test("one cancelled peak consumer cannot cancel another consumer of the same PCM window", async () => {
    const samples = new Float32Array([0, .5, 1]);
    const buffer = { length: samples.length, numberOfChannels: 1, getChannelData: () => samples };
    const cancelled = waveformPeaks(buffer, { cancelled: () => true });
    const independent = waveformPeaks(buffer);
    await assert.rejects(cancelled, { name: "AbortError" });
    assert.deepEqual([...await independent], [0, .5, 1]);
});

test("zoomed windows resolve separate transients and share a bounded cache with the full overview", async () => {
    const samples = new Float32Array(10000);
    samples[5000] = .25; samples[5001] = .75; samples[9999] = 1;
    const buffer = { length: samples.length, numberOfChannels: 1, getChannelData: () => samples };
    const overview = waveformPeaks(buffer);
    const task = waveformPeaks(buffer, { startFrame: 5000, endFrame: 5010 });
    assert.equal(waveformPeaks(buffer, { startFrame: 5000, endFrame: 5010 }), task);
    const detail = await task;
    assert.equal(detail.length, 10); assert.equal(detail[0], .25); assert.equal(detail[1], .75);
    assert.equal(detail.at(-1), 0);
    for (let start = 0; start < 12; start++) await waveformPeaks(buffer, { startFrame: start, endFrame: start + 3 });
    assert.equal(waveformPeaks(buffer), overview);
    const bounded = await waveformPeaks(buffer, { startFrame: 9999.9, endFrame: 20000 });
    assert.deepEqual([...bounded], [1]);
    assert.deepEqual([...await waveformPeaks(buffer, { startFrame: 8, endFrame: 2 })], []);
});

test("large waveform work yields, preserves chunk-edge transients and retries failed analysis", async t => {
    let clock = 0;
    t.mock.method(performance, "now", () => clock += .1);
    const length = 4 * 1024 * 1024 + 19;
    const samples = new Float32Array(length);
    for (const index of [65535, 65536, length - 1]) samples[index] = -.875;
    samples[0] = Infinity; samples[1] = -Infinity; samples[2] = NaN;
    let ready = false, interleaved = false;
    const timer = setTimeout(() => { interleaved = !ready; }, 0);
    const peaks = await waveformPeaks({ length, numberOfChannels: 1, getChannelData: () => samples });
    ready = true; clearTimeout(timer);
    assert.equal(interleaved, true);
    for (const index of [65535, 65536, length - 1]) {
        const bin = Math.ceil((index + 1) * peaks.length / length) - 1;
        assert.equal(peaks[bin], .875);
    }
    assert.equal(peaks[0], 0);
    let fail = true;
    const buffer = { length: 1, numberOfChannels: 1, getChannelData: () => { if (fail) throw Error("unavailable PCM"); return new Float32Array([.5]); } };
    await assert.rejects(waveformPeaks(buffer), /unavailable PCM/);
    fail = false; assert.deepEqual([...await waveformPeaks(buffer)], [.5]);
});
