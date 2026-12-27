import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Instrumental fixtures only: PCM16 mono, native Foundry decoding/streaming.
// --audible emits a quiet continuous chord for controls that must not use silent rendering.
const audible = process.argv.includes("--audible");
const fractional = process.argv.includes("--fractional");
const directory = new URL("../dist/", import.meta.url);
mkdirSync(directory, { recursive: true });
for (const [name, seconds] of [[audible ? "qa-control-buffer.wav" : "qa-buffer.wav", fractional ? 60.000625 : 60],
    [audible ? "qa-control-stream.wav" : "qa-stream.wav", 601]]) {
    const sampleRate = 8000, bytes = sampleRate * seconds * 2;
    const data = Buffer.alloc(44 + bytes);
    data.write("RIFF", 0); data.writeUInt32LE(36 + bytes, 4); data.write("WAVEfmt ", 8);
    data.writeUInt32LE(16, 16); data.writeUInt16LE(1, 20); data.writeUInt16LE(1, 22);
    data.writeUInt32LE(sampleRate, 24); data.writeUInt32LE(sampleRate * 2, 28);
    data.writeUInt16LE(2, 32); data.writeUInt16LE(16, 34); data.write("data", 36);
    data.writeUInt32LE(bytes, 40);
    if (audible) for (let sample = 0; sample < sampleRate * seconds; ++sample) {
        const time = sample / sampleRate;
        const chord = (Math.sin(2 * Math.PI * 110 * time) + Math.sin(2 * Math.PI * 165 * time)
            + Math.sin(2 * Math.PI * 220 * time)) / 3;
        const envelope = Math.min(1, time / 0.02, (seconds - time) / 0.02);
        data.writeInt16LE(Math.round(chord * 0.25 * envelope * 32767), 44 + sample * 2);
    }
    const target = new URL(name, directory);
    writeFileSync(target, data);
    console.log(`${fileURLToPath(target)}: ${seconds}s PCM16 mono, ${data.length} bytes`);
}
