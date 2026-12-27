import { test } from "node:test";
import assert from "node:assert/strict";
import { WaveformLoader, waveformWindow } from "../scripts/ui/WaveformSource.js";

const flush = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve; const promise = new Promise(r => resolve = r); return { resolve, promise }; };
const pcm = () => { const samples = new Float32Array(80000); samples[40000] = -.75;
    return { duration: 10, sampleRate: 8000, length: samples.length, numberOfChannels: 2, getChannelData: () => samples }; };
const waveHeader = (channels = 2) => {
    const bytes = new Uint8Array(44), view = new DataView(bytes.buffer);
    for (const [offset, text] of [[0, "RIFF"], [8, "WAVEfmt "], [36, "data"]]) bytes.set(new TextEncoder().encode(text), offset);
    view.setUint32(4, 36, true); view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); view.setUint16(22, channels, true);
    view.setUint32(24, 8000, true); view.setUint32(28, 8000 * channels * 2, true);
    view.setUint16(32, channels * 2, true); view.setUint16(34, 16, true);
    return bytes;
};
const response = () => new Response(waveHeader());

test("stream waveform jobs share work, serialize decoding, and retain only bounded peak results", async () => {
    const gate = deferred(); let fetches = 0, decodes = 0, active = 0, maxActive = 0;
    const loader = new WaveformLoader({ precomputed: false, fetch: async () => { fetches++; return response(); },
        createContext: () => ({ async decodeAudioData() {
            decodes++; active++; maxActive = Math.max(maxActive, active); if (decodes === 1) await gate.promise;
            active--; return pcm();
        } }) });
    const a = loader.load("a", { durationSec: 10 }), same = loader.load("a", { durationSec: 10 });
    const b = loader.load("b", { durationSec: 10 }); await flush();
    assert.equal(fetches, 1); gate.resolve();
    const [first, shared] = await Promise.all([a, same, b]);
    assert.equal(first, shared); assert.equal(decodes, 2); assert.equal(maxActive, 1);
    assert.equal(first.sampleRate, 8000); assert.equal(first.peaks.length, 2000);
    assert.equal(first.analysisBytes, 640000); assert.equal(first.buffer, undefined);
    assert.equal(await loader.load("a", { durationSec: 10 }), first); assert.equal(fetches, 2);
    for (let i = 0; i < 9; i++) await loader.load(`extra${i}`, { durationSec: 10 });
    assert.equal(loader.jobs.size, 8);
});

test("closing one editor preserves a shared job; closing all subscribers cancels queued analysis", async () => {
    const gate = deferred(); let fetches = 0;
    const loader = new WaveformLoader({ precomputed: false, fetch: async () => { fetches++; return response(); },
        createContext: () => ({ decodeAudioData: async () => { await gate.promise; return pcm(); } }) });
    const one = new AbortController(), two = new AbortController();
    const a = loader.load("a", { durationSec: 10, signal: one.signal });
    const stillOpen = loader.load("a", { durationSec: 10, signal: two.signal });
    const rejected = assert.rejects(a, { name: "AbortError" }); one.abort(); await rejected;
    const queued = new AbortController(), b = loader.load("b", { durationSec: 10, signal: queued.signal });
    const cancelled = assert.rejects(b, { name: "AbortError" }); queued.abort(); await cancelled;
    gate.resolve(); assert.ok((await stillOpen).peaks.length); await flush();
    assert.equal(fetches, 1); assert.equal(loader.jobs.has(JSON.stringify(["b", 10])), false);
});

test("failed analyses retry and encoded/decoded size guards prevent unbounded allocations", async () => {
    let oversized = true, decodedHuge = false, decodes = 0;
    const loader = new WaveformLoader({ precomputed: false, fetch: async () => oversized
        ? new Response(new Uint8Array([1]), { headers: { "content-length": 70 * 1024 * 1024 } }) : response(),
    createContext: () => ({ decodeAudioData: async () => { decodes++; return decodedHuge
        ? { length: 128 * 1024 * 1024, numberOfChannels: 2 } : pcm(); } }) });
    await assert.rejects(loader.load("a", { durationSec: 10 }), /encoded-file budget/); assert.equal(decodes, 0);
    oversized = false; decodedHuge = true;
    await assert.rejects(loader.load("a", { durationSec: 10 }), /decoded PCM budget/);
    decodedHuge = false; assert.ok((await loader.load("a", { durationSec: 10 })).peaks.length);
    await assert.rejects(loader.load("too-long", { durationSec: 100000 }), /duration\/PCM budget/);
    assert.equal(decodes, 2);
});

test("closing the last editor aborts its download and an immediate reopen starts a fresh job", async () => {
    let calls = 0, originalSignal;
    const loader = new WaveformLoader({ precomputed: false, fetch: async (_path, { signal }) => {
        calls++;
        if (calls === 1) {
            originalSignal = signal;
            return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
        }
        return response();
    }, createContext: () => ({ decodeAudioData: async () => pcm() }) });
    const owner = new AbortController(), old = loader.load("a", { durationSec: 10, signal: owner.signal });
    const rejected = assert.rejects(old, { name: "AbortError" }); await flush(); owner.abort();
    const reopened = loader.load("a", { durationSec: 10 }); await rejected;
    assert.equal(originalSignal.aborted, true); assert.ok((await reopened).peaks.length); assert.equal(calls, 2);
});

test("zoom windows reuse fine peaks and preserve transient positions without decoding again", () => {
    const data = { durationSec: 10, peaks: new Float32Array(2000) };
    data.peaks[800] = .25; data.peaks[801] = .75;
    const overview = waveformWindow(data), detail = waveformWindow(data, 4, 4.02);
    assert.equal(overview.peaks.length, 1024); assert.ok(overview.peaks.includes(.75));
    assert.equal(detail.peaks[0], .25); assert.equal(detail.peaks[1], .75);
    assert.equal(detail.startSec, 4); assert.ok(detail.endSec >= 4.02);
});

const modifiedMs = Date.parse("2026-11-10T00:00:00Z");
const envelope = (extra = {}) => ({ schemaVersion: 1, source: { size: 100, modifiedMs }, durationSec: 7200,
    binDurationSec: 1800, peaks: [0, .5, 1, .25], ...extra });
const headers = { "content-length": "100", "last-modified": new Date(modifiedMs).toUTCString() };

test("precomputed envelopes support hours of audio without downloading or decoding PCM, even without Web Audio", async () => {
    const requests = [];
    const loader = new WaveformLoader({ fetch: async (path, options) => {
        requests.push([path, options.method ?? "GET"]);
        return path.includes(".at-waveform.json") ? Response.json(envelope()) : new Response(null, { headers });
    }, createContext: () => { throw Error("No browser decoder is permitted"); } });
    const result = await loader.load("music/full.mp3?token=local", { durationSec: 7200 });
    assert.equal(result.origin, "precomputed"); assert.equal(result.analysisBytes, 0);
    assert.deepEqual(requests, [["music/full.mp3.at-waveform.json?token=local", "GET"], ["music/full.mp3?token=local", "HEAD"]]);
    assert.deepEqual([...waveformWindow(result, 3600, 5400).peaks], [1]);
    assert.equal(await loader.load("music/full.mp3?token=local", { durationSec: 7200 }), result);
    assert.equal(requests.length, 2);
});

test("missing, stale, malformed, and oversized envelope files safely fall back to browser analysis", async () => {
    for (const invalid of [null, "bad JSON", envelope({ peaks: [Infinity] }), envelope({ durationSec: 10 }),
        envelope({ durationSec: 10, binDurationSec: 2.5, source: { size: 99, modifiedMs } }),
        envelope({ durationSec: 10, binDurationSec: 2.5, source: { size: 100, modifiedMs: modifiedMs - 1000 } }), "oversized"]) {
        let decodes = 0;
        const loader = new WaveformLoader({ fetch: async (path, options) => {
            if (options.method === "HEAD") return new Response(null, { headers });
            if (!path.includes(".at-waveform.json")) return response();
            if (invalid === null) return new Response(null, { status: 404 });
            if (invalid === "bad JSON") return new Response(invalid);
            if (invalid === "oversized") return new Response("{}", { headers: { "content-length": String(5 * 1024 * 1024) } });
            return Response.json(invalid);
        }, createContext: () => ({ decodeAudioData: async () => { decodes++; return pcm(); } }) });
        assert.equal((await loader.load("asset", { durationSec: 10 })).origin, "browser");
        assert.equal(decodes, 1);
    }
});

test("browser fallback rejects changed audio rather than drawing a waveform on the wrong time scale", async () => {
    const loader = new WaveformLoader({ precomputed: false, fetch: async () => response(),
        createContext: () => ({ decodeAudioData: async () => pcm() }) });
    await assert.rejects(loader.load("changed", { durationSec: 12 }), /duration changed/);
});

test("bounded download counts streamed bytes even if Content-Length is absent", async () => {
    let cancelled = false, decoded = false;
    const loader = new WaveformLoader({ precomputed: false, fetch: async () => new Response(new ReadableStream({
        start(controller) { controller.enqueue(new Uint8Array(33 * 1024 * 1024)); controller.enqueue(new Uint8Array(33 * 1024 * 1024)); },
        cancel() { cancelled = true; }
    })), createContext: () => ({ decodeAudioData: async () => { decoded = true; return pcm(); } }) });
    await assert.rejects(loader.load("chunked", { durationSec: 10 }), /encoded-file budget/);
    assert.equal(cancelled, true); assert.equal(decoded, false);
});

test("long multichannel waveforms are refused before decode rather than after allocating PCM", async () => {
    let decodes = 0;
    const loader = new WaveformLoader({ precomputed: false, fetch: async () => new Response(waveHeader(6)),
        createContext: () => ({ decodeAudioData: async () => { decodes++; throw new Error("Must not decode"); } }) });
    await assert.rejects(loader.load("twenty-minutes-surround.wav", { durationSec: 1200 }), /channel\/PCM budget/);
    assert.equal(decodes, 0);
});

test("unrecognized channel layouts require precomputed peaks without asking the browser to allocate PCM", async () => {
    let decodes = 0;
    const loader = new WaveformLoader({ precomputed: false, fetch: async () => new Response(new Uint8Array([1, 2, 3])),
        createContext: () => ({ decodeAudioData: async () => { decodes++; return pcm(); } }) });
    await assert.rejects(loader.load("unknown", { durationSec: 10 }), /channel layout is unknown/);
    assert.equal(decodes, 0);
});

test("long MPEG stereo remains eligible for waveform decoding after channel preflight", async () => {
    const bytes = new Uint8Array(834);
    bytes.set([255, 251, 144, 0]); bytes.set([255, 251, 144, 0], 417);
    const length = 1200 * 8000;
    let decodes = 0;
    const samples = new Float32Array(length);
    const loader = new WaveformLoader({ precomputed: false, fetch: async () => new Response(bytes),
        createContext: () => ({ decodeAudioData: async () => {
            decodes++; return { duration: 1200, sampleRate: 8000, length, numberOfChannels: 2, getChannelData: () => samples };
        } }) });
    assert.equal((await loader.load("twenty-minutes.mp3", { durationSec: 1200 })).origin, "browser");
    assert.equal(decodes, 1);
});
