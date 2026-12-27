/** Explicit integration check; requires FFmpeg/ffprobe, generates only synthetic audio in dist. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { buildWaveform } from "../tools/Build-Waveforms.mjs";
import { readWaveformFile } from "../scripts/ui/WaveformData.js";
import { WaveformLoader, waveformWindow } from "../scripts/ui/WaveformSource.js";

const ffmpeg = process.argv[2] ?? "ffmpeg", ffprobe = process.argv[3] ?? "ffprobe";
const directory = resolve("dist/waveform-audit"), results = [];
await mkdir(directory, { recursive: true });
const fixtures = [
    ["mono-22050.wav", 22050, 1, 1.25, "pcm_s16le"],
    ["stereo-44100.mp3", 44100, 2, 1.25, "libmp3lame"],
    ["surround-96000.flac", 96000, 6, 1.25, "flac"],
    ["stereo-48000.ogg", 48000, 2, 1.25, "libvorbis"],
    ["mono-48000.opus", 48000, 1, 1.25, "libopus"],
    ["stereo-44100.m4a", 44100, 2, 1.25, "aac"],
    ["antiphase-highband.wav", 48000, 2, 1.25, "pcm_s16le"],
    ["two-hours.mp3", 8000, 1, 7200, "libmp3lame"]
];
for (const [name, rate, channels, duration, codec] of fixtures) {
    const file = resolve(directory, name);
    const source = name.startsWith("two-hours") ? `anullsrc=r=${rate}:cl=mono`
        : name.startsWith("antiphase") ? `aevalsrc=0.8*sin(2*PI*12000*t)|-0.8*sin(2*PI*12000*t):s=${rate}`
            : `sine=frequency=440:sample_rate=${rate}`;
    await promisify(execFile)(ffmpeg, ["-nostdin", "-v", "error", "-y", "-f", "lavfi", "-i", source,
        "-t", String(duration), "-ac", String(channels), "-c:a", codec, ...(duration > 100 ? ["-b:a", "8k"] : []), file], { windowsHide: true });
    const started = performance.now(), built = await buildWaveform(file, { ffmpeg, ffprobe });
    const data = JSON.parse(await readFile(built.target, "utf8")), metadata = await stat(file);
    const parsed = readWaveformFile(data, { durationSec: duration, size: metadata.size, modifiedMs: metadata.mtimeMs });
    assert.ok(Math.abs(parsed.durationSec - duration) < .1);
    assert.ok(data.peaks.length <= 262144);
    if (name.startsWith("antiphase")) assert.ok(data.peaks.every(peak => peak >= .79));
    else if (duration < 100) assert.ok(data.peaks.some(peak => peak > .01));
    else assert.ok(data.peaks.every(peak => peak === 0));
    let browserDecodes = 0, audioDownloads = 0;
    const loader = new WaveformLoader({ fetch: async (path, options) => {
        if (path.endsWith(".at-waveform.json")) return Response.json(data);
        if (options.method !== "HEAD") audioDownloads++;
        return new Response(null, { headers: { "content-length": String(metadata.size), "last-modified": metadata.mtime.toUTCString() } });
    }, createContext: () => { browserDecodes++; throw Error("Precomputed waveforms must not decode in the browser"); } });
    const loaded = await loader.load(name, { durationSec: duration });
    const window = waveformWindow(loaded, duration * .4, duration * .6);
    assert.ok(window.peaks.length); assert.equal(browserDecodes, 0); assert.equal(audioDownloads, 0);
    results.push({ name, rate, channels, durationSec: data.durationSec, bins: data.peaks.length,
        sidecarBytes: (await stat(built.target)).size, buildMs: performance.now() - started, browserDecodes, audioDownloads, passed: true });
}
await writeFile("tests/results/waveform-1.6.14-codecs.json", JSON.stringify({ passed: true, results }, null, 2));
console.log(JSON.stringify({ passed: true, fixtures: results.length, results }, null, 2));
