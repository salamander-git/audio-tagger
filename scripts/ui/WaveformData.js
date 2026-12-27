/** Portable peak envelope: separate from audio playback, PCM ownership and codecs. */
export const MAX_WAVEFORM_BINS = 262144;
export const MAX_WAVEFORM_FILE_BYTES = 4 * 1024 * 1024;

export function waveformSidecarPath(path) {
    return path.replace(/^([^?#]*)(.*)$/, "$1.at-waveform.json$2");
}

export function readWaveformFile(input, { durationSec, size, modifiedMs }) {
    if (input?.schemaVersion !== 1 || !Number.isSafeInteger(input.source?.size) || input.source.size !== size
        || !Number.isFinite(input.source.modifiedMs) || Math.floor(input.source.modifiedMs / 1000) !== Math.floor(modifiedMs / 1000)
        || !Number.isFinite(input.durationSec) || input.durationSec <= 0 || Math.abs(input.durationSec - durationSec) > .1
        || !Number.isFinite(input.binDurationSec) || input.binDurationSec <= 0
        || !Array.isArray(input.peaks) || !input.peaks.length || input.peaks.length > MAX_WAVEFORM_BINS
        || Math.abs(Math.ceil(input.durationSec / input.binDurationSec) - input.peaks.length) > 1
        || input.peaks.some(value => !Number.isFinite(value) || value < 0 || value > 1)) {
        throw new Error("Invalid or stale waveform file");
    }
    return { peaks: Float32Array.from(input.peaks), durationSec: input.durationSec,
        binDurationSec: input.binDurationSec, origin: "precomputed" };
}
