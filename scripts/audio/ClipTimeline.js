/** Local clip mathematics. Positions are seconds in the ORIGINAL asset. */
export const CLIP_SETTINGS_FLAG = "playbackClip";
export const hasSavedClip = sound => {
    const value = sound?.getFlag?.("audio-tagger", CLIP_SETTINGS_FLAG);
    return !!value && typeof value === "object" && !Array.isArray(value) && value.schemaVersion === 1;
};
/** Additional derived PCM owned by this module; Foundry's original cached audio is reported separately. */
export const PCM_BUDGET_BYTES = 128 * 1024 * 1024;
export const clone = value => value == null ? value : JSON.parse(JSON.stringify(value));
const positive = value => typeof value === "number" && Number.isFinite(value) && value > 0;
const mod = (value, period) => ((value % period) + period) % period;
function number(value, label, maximum = Infinity) {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > maximum) {
        throw new TypeError(`Invalid clip ${label}`);
    }
    return value;
}

export function normalizeClipSettings(input = {}, durationSec) {
    if (!input || typeof input !== "object" || Array.isArray(input)
        || (input.schemaVersion !== undefined && input.schemaVersion !== 1)) throw new TypeError("Unsupported clip settings");
    if (!positive(durationSec)) throw new TypeError("Audio duration is unavailable");
    const startSec = number(input.startSec ?? 0, "S", durationSec);
    const endSec = number(input.endSec ?? durationSec, "E", durationSec);
    const loopStartSec = number(input.loopStartSec ?? startSec, "A", endSec);
    const loopEndSec = number(input.loopEndSec ?? endSec, "B", endSec);
    if (!(startSec < endSec && startSec <= loopStartSec && loopStartSec < loopEndSec)) {
        throw new TypeError("Clip boundaries must satisfy S ≤ A < B ≤ E");
    }
    const loopFadeSec = number(input.loopFadeSec ?? Math.min(.2, (loopEndSec - loopStartSec) / 2), "loop fade");
    if (loopFadeSec > (loopEndSec - loopStartSec) / 2 + 1e-9) throw new TypeError("Loop fade exceeds half the A–B range");
    if (input.loopEnabled !== undefined && typeof input.loopEnabled !== "boolean") throw new TypeError("Invalid loop switch");
    return { schemaVersion: 1, startSec, endSec, loopStartSec, loopEndSec,
        loopEnabled: input.loopEnabled ?? false, loopFadeSec,
        crossfadeSec: number(input.crossfadeSec ?? .2, "crossfade", 60),
        fadeInSec: number(input.fadeInSec ?? 0, "fade in", 60), fadeOutSec: number(input.fadeOutSec ?? 0, "fade out", 60) };
}

/** The same evaluator drives audio scheduling, UI and preview. */
export function evaluateClip(clip, elapsedSec, repeat = false) {
    const s = clip.settings, elapsed = Math.max(0, elapsedSec);
    const length = s.endSec - s.startSec;
    if (!s.loopEnabled) {
        const position = s.startSec + (repeat ? mod(elapsed, length) : Math.min(elapsed, length));
        return { positionSec: position, positions: [{ positionSec: position, gain: 1 }],
            phase: "range", cyclePositionSec: null, periodSec: repeat ? length : null,
            ended: !repeat && elapsed >= length, elapsedSec: elapsed };
    }
    const x = s.loopFadeSec, period = s.loopEndSec - s.loopStartSec - x;
    const intro = s.loopEndSec - x - s.startSec;
    if (elapsed < intro) {
        const positionSec = s.startSec + elapsed;
        return { positionSec, positions: [{ positionSec, gain: 1 }], phase: "intro", cyclePositionSec: null,
            periodSec: period, ended: false, elapsedSec: elapsed };
    }
    const q = mod(elapsed - intro, period);
    let positions;
    if (x > 0 && q < x) {
        const phase = q / x;
        positions = [{ positionSec: s.loopEndSec - x + q, gain: Math.cos(phase * Math.PI / 2) },
            { positionSec: s.loopStartSec + q, gain: Math.sin(phase * Math.PI / 2) }];
    } else positions = [{ positionSec: s.loopStartSec + q, gain: 1 }];
    // Incoming wins ties. Floating-point cos/sin around pi/4 differ by one ulp.
    const dominant = positions.length === 2 && q * 2 >= x ? positions[1] : positions[0];
    return { positionSec: dominant.positionSec, positions, phase: positions.length === 2 ? "seam" : "loop",
        cyclePositionSec: q, periodSec: period, ended: false, elapsedSec: elapsed };
}

/** Rebase a local edit onto the audible source position, retaining an unchanged loop's phase. */
export function editedClipElapsed(previous, next, measured) {
    const old = previous.settings, s = next.settings;
    const position = Math.max(s.startSec, Math.min(s.endSec, measured.positionSec));
    if (!s.loopEnabled) return position - s.startSec;
    if (old.loopEnabled && position === measured.positionSec && ["loopStartSec", "loopEndSec", "loopFadeSec"]
        .every(key => old[key] === s[key])) return Math.max(0, measured.elapsedSec + old.startSec - s.startSec);
    return clipElapsedAtPosition(next, position, measured.phase);
}

/** Map an original-asset point into the trimmed range and the active A–B cycle. */
export function clipElapsedAtPosition(clip, positionSec, phase = "range") {
    const s = clip.settings, position = Math.max(s.startSec, Math.min(s.endSec, positionSec));
    if (!s.loopEnabled) return position - s.startSec;
    const x = s.loopFadeSec, intro = s.loopEndSec - x - s.startSec;
    const source = position >= s.loopEndSec
        ? s.loopStartSec + mod(position - s.loopStartSec, s.loopEndSec - s.loopStartSec) : position;
    if (source >= s.loopEndSec - x) return intro + source - (s.loopEndSec - x);
    if (["loop", "seam"].includes(phase) && source >= s.loopStartSec && source < s.loopStartSec + x) {
        return intro + source - s.loopStartSec;
    }
    return source - s.startSec;
}

/** Linear range fades intersect when they overlap; a crossfade replaces the incoming fade-in. */
export function linearClipEnvelope(clip, elapsedSec, repeat = false, transition = null) {
    const s = clip.settings, length = s.endSec - s.startSec, elapsed = Math.max(0, elapsedSec);
    const crossfade = transition?.durationSec > 0;
    const fadeInSec = crossfade ? 0 : s.fadeInSec;
    const finite = !repeat && !s.loopEnabled;
    const transitionEnd = crossfade ? transition.atOffsetSec + transition.durationSec : 0;
    const fadeOutSec = finite ? (crossfade
        ? Math.min(s.fadeOutSec, Math.max(0, length - transitionEnd)) : s.fadeOutSec) : 0;
    const gain = finite && elapsed >= length ? 0 : Math.max(0, Math.min(1,
        fadeInSec ? elapsed / fadeInSec : 1, fadeOutSec ? (length - elapsed) / fadeOutSec : 1));
    return { gain, fadeInSec, fadeOutSec, length,
        turnsSec: [fadeInSec, length - fadeOutSec,
            fadeInSec && fadeOutSec ? length * fadeInSec / (fadeInSec + fadeOutSec) : 0] };
}

export function pcmBytes(buffer) { return buffer ? buffer.length * buffer.numberOfChannels * 4 : 0; }

/** Keep the clip positions in seconds. Web Audio loop endpoints have subsample precision. */
export function validateClipForBuffer(clip, buffer) {
    if (!buffer) return clip;
    const rate = buffer.sampleRate, s = clip.settings;
    if ((s.endSec - s.startSec) * rate < 1 - 1e-9
        || (s.loopEnabled && (s.loopEndSec - s.loopStartSec - s.loopFadeSec) * rate < 1 - 1e-9)) {
        throw new Error("Clip range is shorter than one decoded sample");
    }
    if (s.loopEnabled && s.loopFadeSec > 0 && s.loopFadeSec * rate < 1 - 1e-9) {
        throw new Error("A–B seam is shorter than one decoded sample");
    }
    return clip;
}

/** Create only owned derived PCM. Never mutate Foundry's cached original buffer. */
export async function buildLoopBuffer(context, original, settings, { cancelled = () => false, reserve = () => {} } = {}) {
    if (!settings.loopEnabled || !settings.loopFadeSec) return null;
    const rate = original.sampleRate, a = settings.loopStartSec * rate,
        x = settings.loopFadeSec * rate,
        periodSec = settings.loopEndSec - settings.loopStartSec - settings.loopFadeSec,
        period = periodSec * rate, seamStart = (settings.loopEndSec - settings.loopFadeSec) * rate;
    if (x < 1 - 1e-9 || period < x - 1e-9 || period < 1 - 1e-9) throw new Error("A–B range is too short at this sample rate");
    // Capacity is integral, but the source's explicit loopEnd remains periodSec.
    // Rounding this period to a local sample grid would accumulate loop timing error.
    const frames = Math.ceil(period);
    if (cancelled()) throw new Error("Clip preparation cancelled");
    reserve(frames * original.numberOfChannels * 4);
    const result = context.createBuffer(original.numberOfChannels, frames, rate);
    let sliceStart = performance.now();
    for (let channel = 0; channel < original.numberOfChannels; channel++) {
        const source = original.getChannelData(channel), output = result.getChannelData(channel);
        const aIndex = Math.floor(a), aFraction = a - aIndex;
        const sample = frame => {
            const index = Math.min(source.length - 1, Math.max(0, Math.floor(frame)));
            const fraction = Math.max(0, Math.min(1, frame - index));
            return source[index] + (source[Math.min(index + 1, source.length - 1)] - source[index]) * fraction;
        };
        for (let offset = 0; offset < frames; offset += 32768) {
            if (cancelled()) throw new Error("Clip preparation cancelled");
            const end = Math.min(frames, offset + 32768);
            const seamEnd = Math.min(end, Math.ceil(x));
            for (let i = offset; i < seamEnd; i++) {
                const phase = i / x * Math.PI / 2;
                output[i] = sample(seamStart + i) * Math.cos(phase) + sample(a + i) * Math.sin(phase);
            }
            const bodyStart = Math.max(offset, Math.ceil(x));
            if (bodyStart < end) {
                if (Number.isInteger(a)) output.set(source.subarray(a + bodyStart, a + end), bodyStart);
                else for (let i = bodyStart; i < end; i++) {
                    const index = aIndex + i;
                    output[i] = source[index] + (source[index + 1] - source[index]) * aFraction;
                }
            }
            // Bound work per task; playback and UI retain their event loop while preparing PCM.
            if (performance.now() - sliceStart >= 8) {
                if (globalThis.scheduler?.yield) await globalThis.scheduler.yield();
                else await new Promise(resolve => setTimeout(resolve, 0));
                sliceStart = performance.now();
            }
        }
    }
    return result;
}

