/** Inject candidate exports into this browser-only probe. It renders offline and never plays sound. */
export async function verifyClipClock({ ClipVoice, buildLoopBuffer, validateClipForBuffer, normalizeClipSettings }) {
    const results = [], modulo = (value, period) => ((value % period) + period) % period;
    for (const rate of [44100, 48000, 96000]) for (const mode of ["soft", "soft-late", "hard", "repeat"]) {
        const context = new OfflineAudioContext(1, rate * 2, rate);
        const original = context.createBuffer(1, Math.round(rate * .04), rate);
        const samples = original.getChannelData(0);
        for (let i = 0; i < samples.length; i++) samples[i] = .1 + 5 * i / rate;
        const clip = { durationSec: original.duration, settings: normalizeClipSettings({
            startSec: .0017, endSec: .031, loopStartSec: .004, loopEndSec: .0153,
            loopEnabled: mode !== "repeat", loopFadeSec: mode.startsWith("soft") ? .002 : 0
        }, original.duration) };
        const prepared = { clip, renderClip: validateClipForBuffer(clip, original),
            loopBuffer: await buildLoopBuffer(context, original, clip.settings) };
        const voice = new ClipVoice({ sound: { context, buffer: original }, volume: 1 }, prepared);
        const elapsedSec = mode === "soft-late" ? 3600.00137 : 0;
        await voice.start({ elapsedSec, when: 0, repeat: mode === "repeat" });
        const s = clip.settings, intro = s.loopEndSec - s.loopFadeSec - s.startSec;
        const period = mode === "repeat" ? s.endSec - s.startSec : s.loopEndSec - s.loopStartSec - s.loopFadeSec;
        const rendered = (await context.startRendering()).getChannelData(0);
        let maxError = 0, errorSum = 0, measured = 0;
        for (let frame = Math.ceil(.04 * rate); frame < rendered.length; frame += 137) {
            const elapsed = elapsedSec + frame / rate;
            let expected, phase;
            if (mode === "repeat") {
                phase = modulo(elapsed, period);
                expected = .1 + 5 * (s.startSec + phase);
            } else if (elapsed < intro) expected = .1 + 5 * (s.startSec + elapsed);
            else {
                phase = modulo(elapsed - intro, period);
                if (phase < s.loopFadeSec) {
                    const angle = phase / s.loopFadeSec * Math.PI / 2;
                    expected = (.1 + 5 * (s.loopEndSec - s.loopFadeSec + phase)) * Math.cos(angle)
                        + (.1 + 5 * (s.loopStartSec + phase)) * Math.sin(angle);
                } else expected = .1 + 5 * (s.loopStartSec + phase);
            }
            // Chromium rounds initial source offsets by <= one sample. A hard jump's
            // boundary may therefore land on the adjacent sample without any drift.
            if (phase !== undefined && Math.min(phase, period - phase) < 2 / rate) continue;
            const error = Math.abs(rendered[frame] - expected);
            maxError = Math.max(maxError, error); errorSum += error; measured++;
        }
        const sources = [...voice.sources];
        const periodSource = sources.find(source => source.loop);
        const actualPeriod = periodSource.loopEnd - periodSource.loopStart;
        results.push({ rate, mode, maxError, meanError: errorSum / measured, measured,
            periodSec: period, actualPeriodSec: actualPeriod, playbackRate: periodSource.playbackRate.value,
            passed: maxError < .006 && Math.abs(actualPeriod - period) < 1e-12 && periodSource.playbackRate.value === 1 });
        voice.dispose();
    }
    return { passed: results.every(result => result.passed), checks: results.length, results };
}
