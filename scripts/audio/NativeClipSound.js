import { ClipVoice } from "./ClipVoice.js";
import { buildLoopBuffer, normalizeClipSettings, validateClipForBuffer, PCM_BUDGET_BYTES } from "./ClipTimeline.js";

/** Per-document audio adapter. Foundry loads and routes audio; ClipVoice renders
 * the saved trim, A–B and envelopes, without a shared transport/command queue.
 */
export class NativeClipSound {
    constructor(doc, raw, { Voice = ClipVoice, buildLoop = buildLoopBuffer, getTransition = () => null } = {}) {
        Object.assign(this, { doc, raw, Voice, buildLoop, getTransition });
        this.epoch = 0; this.retiring = new Set(); this.destroyed = false;
        const adapter = this;
        this.proxy = new Proxy(raw, {
            get(target, key) {
                if (key === "playing") return !!adapter.voice?.playing;
                if (key === "currentTime") return adapter.voice?.measure().positionSec ?? doc.pausedTime ?? adapter.settings?.startSec ?? 0;
                if (key === "duration") return adapter.settings?.endSec ?? target.duration;
                if (key === "loop") return !!(adapter.settings?.loopEnabled || doc.repeat);
                if (key === "stop") return () => adapter.stop();
                if (key === "fade") return volume => adapter.voice?.setVolume(volume) ?? Promise.resolve();
                const value = Reflect.get(target, key, target);
                return typeof value === "function" ? value.bind(target) : value;
            }
        });
    }
    async sync() {
        if (!this.doc.playing) return this.stop();
        const input = this.doc.getFlag("audio-tagger", "playbackClip");
        const signature = JSON.stringify([input, this.doc.repeat]);
        if (signature === this.signature && (this.pending || this.voice) && !this.advanced) {
            if (this.voice && this.volume !== this.doc.volume) {
                this.volume = this.doc.volume; await this.voice.setVolume(this.volume);
            }
            return this.pending;
        }
        this.signature = signature;
        const continuing = !!this.voice && !this.advanced;
        for (const voice of this.retiring) this._disposeVoice(voice);
        this.retiring.clear();
        let offset = this.doc.pausedTime;
        const epoch = ++this.epoch;
        this.advanced = false;
        const valid = () => !this.destroyed && epoch === this.epoch && this.doc.playing && this.doc.sound === this.proxy;
        const pending = (async () => {
            await this.raw.load();
            if (!valid()) return;
            if (this.raw.failed) throw new Error("Native audio loading failed");
            const durationSec = this.raw.buffer?.duration ?? this.raw.element?.duration ?? this.raw.duration;
            const settings = normalizeClipSettings(input, durationSec);
            const clip = validateClipForBuffer({ durationSec, settings }, this.raw.buffer);
            if (!this.raw.buffer && settings.loopEnabled) throw new Error("A–B requires buffered audio");
            let loopBuffer;
            if (settings.loopEnabled && settings.loopFadeSec) {
                loopBuffer = await this.buildLoop(this.raw.context, this.raw.buffer, settings, {
                    cancelled: () => !valid(), reserve: bytes => {
                        if (bytes > PCM_BUDGET_BYTES) throw new Error("A–B exceeds Audio Tagger PCM budget (128 MiB)");
                    }
                });
            }
            if (!valid()) return;
            if (continuing) offset = this.voice?.measure().positionSec ?? offset;
            this._disposeVoice(this.voice); this.voice = null;
            if (this.raw.playing) await this.raw.stop({ fade: 0 });
            if (!valid()) return;
            this.settings = settings;
            this.volume = this.doc.volume;
            const voice = new this.Voice({ sound: this.raw, volume: this.doc.volume }, { clip, loopBuffer }, {
                onEnded: () => { if (this.voice === voice && valid()) this._ended(); }
            });
            this.voice = voice;
            const position = Number.isFinite(offset) && offset >= settings.startSec && offset < settings.endSec
                ? offset : settings.startSec;
            const elapsedSec = position - settings.startSec, transition = this.getTransition();
            await voice.start({ elapsedSec, when: this.raw.context.currentTime, repeat: !!this.doc.repeat,
                ...(transition ? { transition: { durationSec: transition.durationSec,
                    atOffsetSec: elapsedSec - transition.progress * transition.durationSec }, progress: transition.progress } : {}) });
            if (!valid()) { this._disposeVoice(voice); return; }
            this.doc.parent?._onSoundStart?.(this.doc);
            this._scheduleAdvance(epoch);
        })();
        this.pending = pending;
        try { await pending; }
        catch (error) { if (valid()) { this.signature = null; this._disposeVoice(this.voice); this.voice = null; throw error; } }
        finally { if (this.pending === pending) this.pending = null; }
    }
    _scheduleAdvance(epoch) {
        clearTimeout(this.advanceTimer);
        const voice = this.voice, s = this.settings;
        if (!voice || s.loopEnabled || this.doc.repeat || ![0, 1].includes(this.doc.parent?.mode) || !s.crossfadeSec) return;
        const crossfade = Math.min(s.crossfadeSec, (s.endSec - s.startSec) / 2);
        const remaining = s.endSec - voice.measure().positionSec - crossfade;
        this.advanceTimer = setTimeout(() => {
            if (this.destroyed || epoch !== this.epoch || !this.doc.playing || this.voice !== voice) return;
            if (s.endSec - voice.measure().positionSec > crossfade + .01) return this._scheduleAdvance(epoch);
            this._ended();
        }, Math.min(2147483647, Math.max(0, remaining * 1000)));
    }
    _ended() {
        if (this.advanced) return;
        this.advanced = true;
        if (game.user?.isGM && game.users?.activeGM?.id === game.user.id) {
            Promise.resolve(this.doc._onEnd()).catch(error => console.error("Audio Tagger | Native clip end", error));
        }
    }
    stop() {
        ++this.epoch; this.pending = null; this.signature = null; this.advanced = false;
        clearTimeout(this.advanceTimer);
        clearTimeout(this.doc._preloadTimer);
        const voice = this.voice; this.voice = null;
        const replacing = !this.destroyed && [0, 1].includes(this.doc.parent?.mode)
            && [...(this.doc.parent?.sounds ?? [])].some(sound => sound !== this.doc && sound.playing);
        const s = this.settings;
        const remaining = voice && !s.loopEnabled && !this.doc.repeat ? Math.max(0, s.endSec - voice.measure().positionSec) : Infinity;
        const duration = replacing && s ? Math.min(s.crossfadeSec, (s.endSec - s.startSec) / 2, remaining) * 1000 : 0;
        if (voice && duration) {
            voice.nativeFadeStart = voice.context.currentTime; voice.nativeFadeDuration = duration / 1000;
            this.retiring.add(voice);
            void voice.fadeAndDispose(duration, { equalPower: true }).catch(error => console.error("Audio Tagger | Fade failed", error)).finally(() => {
                if (this.retiring.delete(voice)) this._disposeVoice(voice);
            });
        } else this._disposeVoice(voice);
        return Promise.resolve();
    }
    _disposeVoice(voice) {
        voice?.dispose(); voice?.finishDispose();
        if (voice && !voice.buffered) {
            Promise.resolve(this.raw.stop({ fade: 0 })).catch(error => console.warn("Audio Tagger | Could not stop stream", error));
        }
    }
    destroy() {
        this.destroyed = true; this.stop();
        for (const voice of this.retiring) this._disposeVoice(voice);
        this.retiring.clear();
    }
}
