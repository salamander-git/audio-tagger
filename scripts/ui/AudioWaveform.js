const cache = new WeakMap();
const BINS = 1024;
let analysisTail = Promise.resolve();
const aborted = () => new DOMException("Waveform analysis cancelled", "AbortError");

/** Peak envelope of decoded PCM, including every channel and transient; never copy or decode the asset. */
export function waveformPeaks(buffer, { startFrame = 0, endFrame = buffer?.length, bins = BINS, cancelled, signal } = {}) {
    if (signal?.aborted) return Promise.reject(signal.reason ?? aborted());
    if (!buffer) return Promise.resolve(null);
    startFrame = Math.max(0, Math.min(buffer.length, Math.floor(startFrame)));
    endFrame = Math.max(startFrame, Math.min(buffer.length, Math.ceil(endFrame)));
    let entries = cache.get(buffer);
    if (!entries) cache.set(buffer, entries = new Map());
    bins = Math.max(1, Math.min(262144, Math.floor(bins)));
    const key = `${startFrame}:${endFrame}:${bins}`, length = endFrame - startFrame;
    let job = !cancelled && entries.get(key);
    if (job?.cancelled) { entries.delete(key); job = null; }
    if (!job) {
        job = { users: 0, permanent: false, settled: false, cancelled: false };
        const check = () => { if (job.cancelled || cancelled?.()) throw aborted(); };
        // A single cooperative worker bounds CPU use, including requests for different buffers.
        job.task = analysisTail.catch(() => {}).then(async () => {
            check();
            const count = Math.min(bins, length), peaks = new Float32Array(count);
            let sliceStart = performance.now();
            for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
                const samples = buffer.getChannelData(channel);
                for (let bin = 0; bin < count; bin++) {
                    const end = startFrame + Math.floor((bin + 1) * length / count);
                    let peak = peaks[bin];
                    for (let offset = startFrame + Math.floor(bin * length / count); offset < end; offset += 65536) {
                        check();
                        const stop = Math.min(end, offset + 65536);
                        for (let index = offset; index < stop; index++) {
                            const value = Math.abs(samples[index]);
                            if (value > peak && Number.isFinite(value)) peak = value;
                        }
                        // Time-budgeted tasks avoid hundreds of timer delays on long recordings.
                        if (performance.now() - sliceStart >= 8) {
                            if (globalThis.scheduler?.yield) await globalThis.scheduler.yield();
                            else await new Promise(resolve => setTimeout(resolve, 0));
                            sliceStart = performance.now();
                        }
                    }
                    peaks[bin] = Math.min(1, peak);
                }
            }
            check(); return peaks;
        });
        analysisTail = job.task.catch(() => {});
        const current = job;
        void job.task.then(() => {
            current.settled = true;
            // Pending jobs retain their identity so another subscriber never duplicates
            // queued work. Only completed peak arrays count against the result cache.
            const completed = [...entries].filter(([, entry]) => entry.settled && !entry.cancelled);
            const overview = `0:${buffer.length}:${BINS}`;
            for (const [oldKey] of completed.filter(([entryKey]) => entryKey !== overview)
                .slice(0, Math.max(0, completed.length - 8))) entries.delete(oldKey);
        }, () => {
            current.settled = true;
            if (entries.get(key) === current) entries.delete(key);
        });
        if (!cancelled) entries.set(key, job);
    }
    if (!signal) { job.permanent = true; return job.task; }
    job.users++;
    return new Promise((resolve, reject) => {
        let done = false;
        const finish = (callback, value) => {
            if (done) return;
            done = true; signal.removeEventListener("abort", onAbort);
            if (--job.users === 0 && !job.permanent && !job.settled) job.cancelled = true;
            callback(value);
        };
        const onAbort = () => finish(reject, signal.reason ?? aborted());
        signal.addEventListener("abort", onAbort, { once: true });
        job.task.then(value => finish(resolve, value), error => finish(reject, error));
    });
}

/** A single upper half-wave, with a fixed baseline at the bottom of the track. */
export function waveformPath(peaks) {
    if (!peaks?.length) return "";
    const points = [...peaks].map((peak, index) => `${((index + .5) / peaks.length * BINS).toFixed(2)} ${(32 * (1 - peak)).toFixed(2)}`);
    return `M0 32 L${points.join(" L")} L${BINS} 32 Z`;
}
