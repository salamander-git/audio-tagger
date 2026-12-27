import { clipElapsedAtPosition, editedClipElapsed, evaluateClip, linearClipEnvelope } from "./ClipTimeline.js";

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const set = (param, value, when) => param.setValueAtTime(value, when);
const cancel = (param, when) => {
    if (param.cancelAndHoldAtTime) param.cancelAndHoldAtTime(when);
    else { const value = param.value; param.cancelScheduledValues(when); set(param, value, when); }
};

/** Audio-only adapter. Foundry still owns asset loading, decoding, contexts and channel gains. */
export class ClipVoice {
    constructor(entry, prepared, { onEnded = () => {}, onResources = () => {} } = {}) {
        this.entry = entry;
        this.sound = entry.sound;
        this.context = this.sound.context;
        this.clip = prepared.clip;
        this.renderClip = prepared.renderClip ?? prepared.clip;
        this.loopBuffer = prepared.loopBuffer;
        this.onEnded = onEnded;
        this.onResources = onResources;
        this.sources = new Set();
        this.buffered = !!this.sound.buffer;
        this.base = this.buffered ? this.context.createGain() : null;
        this.envelope = this.context.createGain();
        this.envelope.gain.value = 0;
        if (this.buffered) {
            this.base.gain.value = entry.volume;
            this.base.connect(this.envelope);
            this.envelope.connect(this.context.gainNode ?? this.context.destination);
        } else {
            // Native Sound gain remains the base track volume; our independent effect owns its envelope.
            this.sound.effects.push(this.envelope);
        }
    }

    get playing() { return !this.disposed && this.started && (this.buffered || this.sound.playing); }

    _source(buffer, when, offset, { loop = false, loopStart = 0, loopEnd, endAt } = {}) {
        const source = this.context.createBufferSource();
        source.buffer = buffer;
        source.loop = loop;
        if (loop) { source.loopStart = loopStart; source.loopEnd = loopEnd ?? buffer.duration; }
        source.connect(this.base);
        this.sources.add(source);
        source.onended = () => {
            this.sources.delete(source); source.disconnect(); source.onended = null;
            this.onResources();
            if (!this.disposed && !this.repeat && !this.clip.settings.loopEnabled && !this.sources.size) this._ended();
        };
        source.start(when, Math.max(0, offset));
        if (Number.isFinite(endAt)) source.stop(endAt);
        this.onResources();
        return source;
    }

    async start({ elapsedSec, when, repeat = false, transition = null, progress = 1, envelopeDelaySec = 0 }) {
        this.elapsedSec = elapsedSec;
        this.when = Math.max(this.context.currentTime, when);
        this.repeat = repeat;
        const s = this.clip.settings, position = evaluateClip(this.clip, elapsedSec, repeat);
        if (position.ended) { this._ended(); return; }
        this.started = true;
        if (this.buffered) this._startBuffers(position);
        else {
            if (s.loopEnabled) throw new Error("A–B requires buffered audio");
            const fullRepeat = repeat && s.startSec === 0 && s.endSec === this.clip.durationSec;
            this._nativeEnd = () => { if (!this.disposed && !repeat) this._ended(); };
            this.sound.addEventListener("end", this._nativeEnd);
            // Plan the effect before native play can begin; a delayed play promise must not delay its envelope.
            this._envelope({ transition, progress, when: this.when + envelopeDelaySec });
            await this.sound.play({ offset: position.positionSec, loop: fullRepeat,
                delay: Math.max(0, this.when - this.context.currentTime), volume: this.entry.volume });
            if (this.disposed) return;
            if (!fullRepeat) this._scheduleStreamEnd();
        }
        if (!this.disposed && this.buffered) this._envelope({ transition, progress, when: this.when + envelopeDelaySec });
    }

    _startBuffers(position) {
        const s = this.clip.settings, elapsedSec = this.elapsedSec, repeat = this.repeat;
        const original = this.sound.buffer;
        if (s.loopEnabled && s.loopFadeSec > 0) {
            if (!this.loopBuffer) throw new Error("Prepared A–B buffer is missing");
            const introSec = s.loopEndSec - s.loopFadeSec - s.startSec;
            const periodSec = s.loopEndSec - s.loopStartSec - s.loopFadeSec;
            // Native loop points retain fractional samples. Keep playbackRate=1,
            // and exclude the allocation's trailing fractional-frame capacity.
            if (elapsedSec < introSec) {
                const handoff = this.when + introSec - elapsedSec;
                this._source(original, this.when, s.startSec + elapsedSec, { endAt: handoff });
                this._source(this.loopBuffer, handoff, 0, { loop: true, loopEnd: periodSec });
            } else {
                const offset = ((elapsedSec - introSec) % periodSec + periodSec) % periodSec;
                this._source(this.loopBuffer, this.when, offset, { loop: true, loopEnd: periodSec });
            }
        } else if (s.loopEnabled) {
            this._source(original, this.when, position.positionSec,
                { loop: true, loopStart: s.loopStartSec, loopEnd: s.loopEndSec });
        } else {
            this._source(original, this.when, position.positionSec, { loop: repeat,
                loopStart: s.startSec, loopEnd: s.endSec,
                endAt: repeat ? undefined : this.when + s.endSec - position.positionSec });
        }
    }

    /** Local preview edits keep the loader, gains and playhead; new buffer nodes share one handoff instant. */
    reconfigure(prepared, { positionSec } = {}) {
        if (this.disposed) return;
        const previous = this.clip, measured = this.measure();
        const next = prepared.clip;
        const elapsed = positionSec === undefined ? editedClipElapsed(previous, next, measured) : clipElapsedAtPosition(next, positionSec);
        const replaceSources = positionSec !== undefined || ["startSec", "endSec", "loopStartSec", "loopEndSec", "loopEnabled", "loopFadeSec"]
            .some(key => previous.settings[key] !== next.settings[key]);
        this.clip = prepared.clip; this.renderClip = next; this.loopBuffer = prepared.loopBuffer; this.prepared = prepared;
        this.elapsedSec = elapsed; this.when = this.context.currentTime;
        const position = evaluateClip(next, elapsed, this.repeat);
        if (position.ended) { this._ended(); return; }
        if (this.buffered && replaceSources) {
            const old = [...this.sources];
            this._startBuffers(position);
            for (const source of old) {
                source.onended = null; source.stop(this.when); source.disconnect(); this.sources.delete(source);
            }
            this.onResources();
        } else if (!this.buffered) {
            // HTMLMediaElement seeking is public; avoid rebinding the native Sound or calling play again.
            if (Math.abs(this.sound.element.currentTime - position.positionSec) > .001) this.sound.element.currentTime = position.positionSec;
            this._scheduleStreamEnd();
        }
        this._envelope({ transition: null, progress: 1 });
    }

    _scheduleStreamEnd() {
        clearTimeout(this.endTimer);
        const endAt = this.when + this.clip.settings.endSec - this.clip.settings.startSec - this.elapsedSec;
        this.endTimer = setTimeout(() => {
            this.endTimer = null;
            if (this.disposed) return;
            if (this.context.currentTime + 0.003 < endAt) { this._scheduleStreamEnd(); return; }
            this._ended();
        }, Math.min(2147483647, Math.max(10, (endAt - this.context.currentTime) * 1000)));
    }

    _envelope({ transition, progress, when = Math.max(this.when, this.context.currentTime) }) {
        const param = this.envelope.gain;
        if (!transition?.durationSec) transition = null;
        const elapsed = this.elapsedSec + Math.max(0, when - this.when);
        param.cancelScheduledValues(this.context.currentTime);
        if ((!transition || progress >= 1) && !this.repeat && !this.clip.settings.loopEnabled) {
            const envelope = linearClipEnvelope(this.clip, elapsed, false, transition);
            const endAt = when + envelope.length - elapsed;
            set(param, envelope.gain, when);
            // A set(0) at E must not replace the end of a longer fade-in ramp.
            const beforeEnd = envelope.length - 1 / (this.context.sampleRate || 48000);
            const points = [...new Set([...envelope.turnsSec, beforeEnd])]
                .filter(point => point > elapsed && point < envelope.length).sort((a, b) => a - b);
            for (const point of points) param.linearRampToValueAtTime(
                linearClipEnvelope(this.clip, point, false, transition).gain, when + point - elapsed);
            if (envelope.fadeOutSec > 0) param.linearRampToValueAtTime(0, endAt);
            else set(param, 0, endAt);
            return;
        }
        let fadeEnd = when;
        if (transition && progress < 1) {
            const remaining = transition.durationSec * (1 - progress);
            const curve = new Float32Array(1025);
            for (let i = 0; i < curve.length; i++) {
                const phase = progress + (1 - progress) * i / (curve.length - 1);
                curve[i] = Math.sin(phase * Math.PI / 2);
            }
            set(param, curve[0], when);
            if (remaining > 0) param.setValueCurveAtTime(curve, when, remaining);
            fadeEnd = when + remaining;
        } else {
            const fade = transition ? 0 : this.clip.settings.fadeInSec;
            const gain = fade > 0 ? Math.min(1, elapsed / fade) : 1;
            set(param, gain, when);
            if (gain < 1) { fadeEnd = when + fade - elapsed; param.linearRampToValueAtTime(1, fadeEnd); }
        }
        const s = this.clip.settings;
        if (!this.repeat && !s.loopEnabled) {
            const endAt = when + Math.max(0, s.endSec - s.startSec - elapsed);
            const fadeStart = Math.max(fadeEnd, when, endAt - s.fadeOutSec);
            if (fadeStart < endAt && s.fadeOutSec > 0) {
                set(param, 1, fadeStart); param.linearRampToValueAtTime(0, endAt);
            } else set(param, 0, endAt);
        }
    }

    _ended() { if (!this.ended) { this.ended = true; this.onEnded(); } }

    measure() {
        const elapsedSec = this.elapsedSec + Math.max(0, this.context.currentTime - this.when);
        if (!this.buffered && Number.isFinite(this.sound.element?.currentTime)) {
            const positionSec = this.sound.element.currentTime;
            return { ...evaluateClip(this.clip, elapsedSec, this.repeat), elapsedSec, positionSec,
                positions: [{ positionSec, gain: 1 }] };
        }
        // Source loopEnd uses this exact period, independently of PCM capacity.
        return evaluateClip(this.clip, elapsedSec, this.repeat);
    }

    async setVolume(volume) {
        if (this.disposed) return;
        if (!this.buffered) return this.sound.fade(volume, { duration: 500 });
        const now = this.context.currentTime;
        cancel(this.base.gain, now);
        this.base.gain.linearRampToValueAtTime(volume, now + 0.5);
    }

    async fadeAndDispose(durationMs = 50, { equalPower = false } = {}) {
        if (this.disposed) return;
        const now = this.context.currentTime;
        cancel(this.envelope.gain, now);
        if (equalPower && durationMs > 0) {
            const curve = Float32Array.from({ length: 257 }, (_, i) => Math.cos(i / 256 * Math.PI / 2));
            this.envelope.gain.setValueCurveAtTime(curve, now, durationMs / 1000);
        } else this.envelope.gain.linearRampToValueAtTime(0, now + durationMs / 1000);
        await wait(durationMs);
        this.dispose();
    }

    dispose() {
        if (this.disposed) return;
        this.disposed = true;
        clearTimeout(this.endTimer);
        for (const source of this.sources) {
            source.onended = null;
            try { source.stop(0); } catch { /* An already-ended owned node is harmless. */ }
            source.disconnect();
        }
        this.sources.clear();
        if (this._nativeEnd) this.sound.removeEventListener("end", this._nativeEnd);
        this._nativeEnd = null;
        this.envelope.gain.cancelScheduledValues(this.context.currentTime);
        set(this.envelope.gain, 0, this.context.currentTime);
        this.envelope.disconnect(); this.base?.disconnect();
        this.loopBuffer = null;
        this.prepared = null;
        this.onResources();
    }

    finishDispose() {
        // Keep the zero-gain effect through a pending native play, and remove it only after native stop.
        if (!this.buffered) {
            this.sound.element?.pause?.();
            this.sound.effects = this.sound.effects.filter(effect => effect !== this.envelope);
        }
        this.envelope.disconnect();
    }
}
