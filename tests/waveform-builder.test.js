import { test } from "node:test";
import assert from "node:assert/strict";
import { PeakAccumulator } from "../tools/Build-Waveforms.mjs";
import { MAX_WAVEFORM_BINS, readWaveformFile } from "../scripts/ui/WaveformData.js";

test("streamed peaks preserve impulses in every channel across arbitrary byte/frame boundaries", () => {
    for (const sampleRate of [8000, 22050, 44100, 48000, 96000]) for (const channels of [1, 2, 6]) {
        const frames = 503, bytes = Buffer.alloc(frames * channels * 4);
        bytes.writeFloatLE(.75, (frames - 1) * channels * 4 + (channels - 1) * 4);
        bytes.writeFloatLE(-1, 21 * channels * 4);
        if (channels > 1) bytes.writeFloatLE(1, (21 * channels + 1) * 4);
        const result = new PeakAccumulator({ sampleRate, channels, durationSec: frames / sampleRate });
        for (let i = 0; i < bytes.length; i += 127) result.push(bytes.subarray(i, i + 127));
        const data = result.finish();
        assert.equal(data.durationSec, frames / sampleRate);
        assert.equal(data.peaks[Math.floor(21 / result.framesPerBin)], 1);
        assert.ok(data.peaks.at(-1) >= .75);
        const validated = readWaveformFile({ schemaVersion: 1, source: { size: bytes.length, modifiedMs: 1000 }, ...data },
            { durationSec: frames / sampleRate, size: bytes.length, modifiedMs: 1000 });
        assert.equal(validated.origin, "precomputed");
    }
});

test("inaccurate duration compacts peaks within a fixed allocation while retaining late transients", () => {
    const accumulator = new PeakAccumulator({ sampleRate: 10, channels: 1, durationSec: .1 });
    const bytes = Buffer.alloc((MAX_WAVEFORM_BINS + 3) * 4);
    bytes.writeFloatLE(.5, 0); bytes.writeFloatLE(1, bytes.length - 4);
    for (let i = 0; i < bytes.length; i += 65533) accumulator.push(bytes.subarray(i, i + 65533));
    const data = accumulator.finish();
    assert.ok(data.peaks.length <= MAX_WAVEFORM_BINS); assert.equal(accumulator.peaks.length, MAX_WAVEFORM_BINS);
    assert.equal(data.peaks[0], .5); assert.equal(data.peaks.at(-1), 1);
    assert.equal(data.durationSec, (MAX_WAVEFORM_BINS + 3) / 10);
});

test("empty and truncated PCM cannot publish a misleading valid envelope", () => {
    for (const bytes of [Buffer.alloc(0), Buffer.alloc(3), Buffer.alloc(4)]) {
        const accumulator = new PeakAccumulator({ sampleRate: 48000, channels: 2, durationSec: 10 });
        accumulator.push(bytes); assert.throws(() => accumulator.finish(), /Incomplete or empty/);
    }
});
