import { waveformPeaks } from "./AudioWaveform.js";
import { MAX_WAVEFORM_FILE_BYTES, readWaveformFile, waveformSidecarPath } from "./WaveformData.js";
import { audioChannelBound } from "./AudioMetadata.js";

const RATE = 8000, MAX_ENCODED = 64 * 1024 * 1024, MAX_PCM = 128 * 1024 * 1024;
const aborted = () => new DOMException("Waveform analysis cancelled", "AbortError");
const check = signal => { if (signal.aborted) throw signal.reason ?? aborted(); };

/** One bounded, serialized analysis path for native streams; retained results contain peaks only. */
export class WaveformLoader {
    constructor({ fetch = (...args) => globalThis.fetch(...args), createContext = () => typeof globalThis.OfflineAudioContext === "function"
        ? new OfflineAudioContext(1, 1, RATE) : null, precomputed = true } = {}) {
        this.fetch = fetch; this.createContext = createContext; this.precomputed = precomputed;
        this.jobs = new Map(); this.tail = Promise.resolve();
    }
    load(path, { durationSec, signal } = {}) {
        if (signal?.aborted) return Promise.reject(signal.reason ?? aborted());
        if (!path || !Number.isFinite(durationSec) || durationSec <= 0) {
            return Promise.reject(new Error("Invalid waveform duration/path"));
        }
        const key = JSON.stringify([path, durationSec]);
        let job = this.jobs.get(key);
        if (job?.controller.signal.aborted) { this.jobs.delete(key); job = null; }
        if (!job) {
            job = { controller: new AbortController(), users: 0, settled: false };
            this.jobs.set(key, job);
            job.task = this.tail.catch(() => {}).then(() => this._decode(path, durationSec, job.controller.signal)).then(data => {
                job.settled = true; job.data = data;
                if (!data && this.jobs.get(key) === job) this.jobs.delete(key);
                const ready = [...this.jobs].filter(([, entry]) => entry.data);
                for (const [oldKey] of ready.slice(0, Math.max(0, ready.length - 8))) this.jobs.delete(oldKey);
                return data;
            }, error => { job.settled = true; if (this.jobs.get(key) === job) this.jobs.delete(key); throw error; });
            this.tail = job.task.catch(() => {});
        } else { this.jobs.delete(key); this.jobs.set(key, job); }
        job.users++;
        return new Promise((resolve, reject) => {
            let done = false;
            const finish = (callback, value) => {
                if (done) return; done = true; signal?.removeEventListener("abort", onAbort);
                if (--job.users === 0 && !job.settled) job.controller.abort(aborted());
                callback(value);
            };
            const onAbort = () => finish(reject, signal.reason ?? aborted());
            signal?.addEventListener("abort", onAbort, { once: true });
            job.task.then(data => finish(resolve, data), error => finish(reject, error));
        });
    }
    async _decode(path, durationSec, signal) {
        const started = performance.now();
        check(signal);
        if (this.precomputed) {
            try {
                const response = await this.fetch(waveformSidecarPath(path), { signal, cache: "no-cache" });
                if (response.ok) {
                    const input = JSON.parse(new TextDecoder().decode(await this._read(response, MAX_WAVEFORM_FILE_BYTES, signal)));
                    const source = await this.fetch(path, { method: "HEAD", signal, cache: "no-cache" });
                    if (!source.ok) throw new Error("Waveform source is unavailable");
                    const data = readWaveformFile(input, { durationSec, size: Number(source.headers.get("content-length")),
                        modifiedMs: Date.parse(source.headers.get("last-modified")) });
                    check(signal);
                    return { ...data, analysisBytes: 0, encodedBytes: 0, analysisMs: performance.now() - started };
                }
                await response.body?.cancel();
            } catch { check(signal); /* Missing/stale/unsupported sidecars fall back to browser analysis. */ }
        }
        // This fallback is whole-file browser decoding, not a streaming decoder.
        if (durationSec * RATE * 4 > MAX_PCM) throw new Error("Waveform analysis exceeds its duration/PCM budget; prepare a waveform file");
        const context = this.createContext();
        if (!context) return null;
        const response = await this.fetch(path, { signal });
        if (!response.ok) throw new Error(`Waveform download failed (${response.status})`);
        const bytes = await this._read(response, MAX_ENCODED, signal), encodedBytes = bytes.byteLength;
        check(signal);
        const metadata = audioChannelBound(bytes);
        if (!metadata) throw new Error("Waveform audio channel layout is unknown; prepare a waveform file");
        if (Math.ceil((durationSec + .1) * RATE) * metadata.channels * 4 > MAX_PCM) {
            throw new Error("Waveform analysis exceeds its channel/PCM budget; prepare a waveform file");
        }
        const buffer = await context.decodeAudioData(bytes.buffer);
        check(signal);
        const analysisBytes = buffer.length * buffer.numberOfChannels * 4;
        if (analysisBytes > MAX_PCM) throw new Error("Waveform decoded PCM budget exceeded");
        const decodedDuration = buffer.length / buffer.sampleRate;
        if (!Number.isFinite(decodedDuration) || Math.abs(decodedDuration - durationSec) > .1) throw new Error("Waveform audio duration changed");
        const peaks = await waveformPeaks(buffer, { bins: Math.max(1024, Math.ceil(decodedDuration * 200)), cancelled: () => signal.aborted });
        check(signal);
        return { peaks, durationSec: decodedDuration, sampleRate: buffer.sampleRate, analysisBytes, encodedBytes,
            origin: "browser", analysisMs: performance.now() - started };
    }
    async _read(response, maximum, signal) {
        if (Number(response.headers?.get("content-length")) > maximum) {
            await response.body?.cancel(); throw new Error("Waveform encoded-file budget exceeded");
        }
        let bytes;
        if (response.body?.getReader) {
            const reader = response.body.getReader(), chunks = []; let length = 0;
            try {
                while (true) {
                    check(signal); const { done, value } = await reader.read(); if (done) break;
                    length += value.byteLength;
                    if (length > maximum) throw new Error("Waveform encoded-file budget exceeded");
                    chunks.push(value);
                }
                bytes = new Uint8Array(length); let offset = 0;
                for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
            } catch (error) { await reader.cancel().catch(() => {}); throw error; }
            finally { reader.releaseLock(); }
        } else {
            bytes = new Uint8Array(await response.arrayBuffer());
            if (bytes.byteLength > maximum) throw new Error("Waveform encoded-file budget exceeded");
        }
        check(signal); return bytes;
    }
}

let loader;
export const loadWaveformData = (path, options) => (loader ??= new WaveformLoader()).load(path, options);

/** Reduce the retained 5 ms peak envelope into the visible window; no PCM is retained or decoded again. */
export function waveformWindow(data, startSec = 0, endSec = data.durationSec) {
    const { peaks: source, durationSec } = data;
    if (!source.length) return { peaks: new Float32Array(), startSec: 0, endSec: durationSec };
    const binDuration = data.binDurationSec ?? durationSec / source.length;
    const start = Math.max(0, Math.min(source.length, Math.floor(startSec / binDuration)));
    const end = Math.max(start, Math.min(source.length, Math.ceil(endSec / binDuration)));
    const count = Math.min(1024, end - start), peaks = new Float32Array(count);
    for (let bin = 0; bin < count; bin++) {
        const last = start + Math.floor((bin + 1) * (end - start) / count);
        for (let index = start + Math.floor(bin * (end - start) / count); index < last; index++) peaks[bin] = Math.max(peaks[bin], source[index]);
    }
    return { peaks, startSec: Math.min(durationSec, start * binDuration), endSec: Math.min(durationSec, end * binDuration) };
}
