/** Offline, bounded-memory, full-bandwidth waveform generation. Never changes the audio file. */
import { spawn } from "node:child_process";
import { stat, writeFile, rename, unlink } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { MAX_WAVEFORM_BINS, waveformSidecarPath } from "../scripts/ui/WaveformData.js";

/** Interleaved f32le PCM, arbitrary byte chunks, maximum across channels (no phase cancellation). */
export class PeakAccumulator {
    constructor({ sampleRate, channels, durationSec }) {
        if (!Number.isInteger(sampleRate) || sampleRate <= 0 || !Number.isInteger(channels) || channels < 1 || channels > 64
            || !Number.isFinite(durationSec) || durationSec <= 0) throw new Error("Invalid audio metadata");
        this.rate = sampleRate; this.channels = channels;
        this.framesPerBin = Math.max(1, Math.ceil(sampleRate * .005), Math.ceil(durationSec * sampleRate / MAX_WAVEFORM_BINS));
        this.peaks = new Float32Array(MAX_WAVEFORM_BINS); this.frames = 0; this.sample = 0; this.remainder = Buffer.alloc(0);
    }
    push(chunk) {
        const data = this.remainder.length ? Buffer.concat([this.remainder, chunk]) : chunk;
        const end = data.length - data.length % 4;
        for (let offset = 0; offset < end; offset += 4) {
            let bin = Math.floor(this.frames / this.framesPerBin);
            if (bin === MAX_WAVEFORM_BINS) {
                // Inaccurate/VBR duration cannot cause unbounded storage or lose transients.
                for (let i = 0; i < MAX_WAVEFORM_BINS / 2; i++) this.peaks[i] = Math.max(this.peaks[i * 2], this.peaks[i * 2 + 1]);
                this.peaks.fill(0, MAX_WAVEFORM_BINS / 2); this.framesPerBin *= 2;
                bin = Math.floor(this.frames / this.framesPerBin);
            }
            const value = Math.abs(data.readFloatLE(offset));
            if (Number.isFinite(value)) this.peaks[bin] = Math.max(this.peaks[bin], Math.min(1, value));
            if (++this.sample === this.channels) { this.sample = 0; this.frames++; }
        }
        this.remainder = Buffer.from(data.subarray(end));
    }
    finish() {
        if (this.remainder.length || this.sample || !this.frames) throw new Error("Incomplete or empty PCM stream");
        return { durationSec: this.frames / this.rate, binDurationSec: this.framesPerBin / this.rate,
            peaks: Array.from(this.peaks.subarray(0, Math.ceil(this.frames / this.framesPerBin)), value => Math.ceil(value * 10000) / 10000) };
    }
}

function childProcess(command, args) {
    const child = spawn(command, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let errorText = "";
    child.stderr.on("data", chunk => { errorText = (errorText + chunk.toString()).slice(-8192); });
    const done = new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("close", code => code === 0 ? resolve() : reject(new Error(`${command} exited ${code}: ${errorText}`)));
    });
    // Consumers may still be draining stdout when an early process failure arrives.
    void done.catch(() => {});
    return { child, done };
}

export async function buildWaveform(file, { ffmpeg = "ffmpeg", ffprobe = "ffprobe" } = {}) {
    file = resolve(file);
    const before = await stat(file);
    const probe = childProcess(ffprobe, ["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=sample_rate,channels:format=duration", "-of", "json", file]);
    let metadata = "";
    for await (const chunk of probe.child.stdout) {
        metadata += chunk.toString();
        if (metadata.length > 65536) { probe.child.kill(); throw new Error("Oversized probe output"); }
    }
    await probe.done;
    const info = JSON.parse(metadata), stream = info.streams?.[0];
    const accumulator = new PeakAccumulator({ sampleRate: Number(stream?.sample_rate), channels: stream?.channels, durationSec: Number(info.format?.duration) });
    const decoder = childProcess(ffmpeg, ["-nostdin", "-v", "error", "-i", file, "-map", "0:a:0", "-vn", "-sn", "-dn", "-c:a", "pcm_f32le", "-f", "f32le", "pipe:1"]);
    try { for await (const chunk of decoder.child.stdout) accumulator.push(chunk); await decoder.done; }
    catch (error) { decoder.child.kill(); await decoder.done.catch(() => {}); throw error; }
    const after = await stat(file);
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) throw new Error("Audio changed during analysis");
    const result = { schemaVersion: 1, source: { size: after.size, modifiedMs: after.mtimeMs }, ...accumulator.finish() };
    // Atomic replacement keeps an interrupted generation from publishing a partial envelope.
    const target = waveformSidecarPath(file), temporary = `${target}.${process.pid}.tmp`;
    try { await writeFile(temporary, JSON.stringify(result)); await rename(temporary, target); }
    finally { await unlink(temporary).catch(error => { if (error.code !== "ENOENT") throw error; }); }
    return { file, target, durationSec: result.durationSec, bins: result.peaks.length };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const args = process.argv.slice(2), files = [], options = {};
    for (let i = 0; i < args.length; i++) {
        if (["--ffmpeg", "--ffprobe"].includes(args[i])) { const key = args[i].slice(2); options[key] = args[++i]; }
        else files.push(args[i]);
    }
    if (!files.length) { console.error("Usage: node tools/Build-Waveforms.mjs [--ffmpeg PATH] [--ffprobe PATH] AUDIO_FILE [...]"); process.exitCode = 1; }
    for (const file of files) {
        try { console.log(JSON.stringify(await buildWaveform(file, options))); }
        catch (error) { console.error(`${file}: ${error.message}`); process.exitCode = 1; }
    }
}
