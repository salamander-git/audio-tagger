import { soundSource, matchesSoundSource } from "./SoundSource.js";
import { ClipVoice } from "./ClipVoice.js";
import { buildLoopBuffer, CLIP_SETTINGS_FLAG, normalizeClipSettings, pcmBytes, PCM_BUDGET_BYTES, validateClipForBuffer } from "./ClipTimeline.js";

const dataKey = clip => JSON.stringify(clip);

/** One local preview and one editor candidate. Foundry owns channel gains and decoding. */
export class ClipPreviewController {
    constructor({ resolveSound = uuid => globalThis.fromUuid(uuid),
        createSound = doc => game.audio.create({ src: doc.path, context: doc.context, singleton: false }),
        audioUnlocked = () => !game.audio.locked, loadTimeoutMs = 15000 } = {}) {
        Object.assign(this, { resolveSound, createSound, audioUnlocked, loadTimeoutMs });
        this._entries = new Set();
        this._previewEpoch = this._maxNodes = this._maxPcmBytes = 0;
        this._loads = Promise.resolve();
    }

    _entrySourceValid(entry) {
        return entry && !entry.released && matchesSoundSource(entry.doc, entry.source);
    }

    // Sound.load cannot be aborted. Hold the slot until the underlying operation
    // settles, even when its caller has already cancelled or timed out.
    async _load(uuid, request) {
        const task = this._loads.then(async () => {
            if (request.cancelled) return;
            const doc = await this.resolveSound(uuid);
            if (request.cancelled) return;
            if (!doc?.path) throw new Error("Sound unavailable");
            const source = soundSource(doc);
            const sound = this.createSound(doc);
            await sound.load();
            if (sound.failed) throw new Error("Native audio loading failed");
            if (request.cancelled) return;
            if (!matchesSoundSource(doc, source)) throw new Error("Sound changed during loading");
            return { sound, soundUuid: uuid, doc, source, volume: doc.volume ?? 1 };
        });
        this._loads = task.then(() => {}, () => {});
        let timer;
        try {
            return await Promise.race([task, new Promise((resolve, reject) => {
                request.cancel = () => { request.cancelled = true; resolve(); };
                timer = setTimeout(() => {
                    request.cancelled = true;
                    reject(new Error("Sound unavailable: load timeout"));
                }, this.loadTimeoutMs);
            })]);
        } finally { clearTimeout(timer); }
    }

    async prepare({ soundUuid, clipSettings, editorMetadata, localPreview = false }) {
        const key = localPreview ? "_pendingPreview" : "_pendingEditor";
        this[key]?.cancel?.();
        const request = this[key] = { soundUuid };
        const valid = () => this[key] === request && !request.cancelled && !this._destroyed;
        let entry;
        try {
            if (!valid()) return { ready: false };
            if (this._prepared?.soundUuid === soundUuid && this._entrySourceValid(this._prepared)) {
                entry = this._prepared;
                this._prepared = null;
            } else {
                if (this._prepared) await this._release(this._prepared);
                if (!valid()) return { ready: false };
                entry = await this._load(soundUuid, request);
                if (!entry || !valid()) return { ready: false };
                this._entries.add(entry);
            }
            request.cancel = () => { request.cancelled = true; entry.buildEpoch = (entry.buildEpoch ?? 0) + 1; };
            const input = clipSettings ?? entry.doc.getFlag?.("audio-tagger", CLIP_SETTINGS_FLAG) ?? {};
            const durationSec = entry.sound.buffer?.duration ?? entry.sound.element?.duration ?? entry.sound.duration;
            // Keep invalid-for-stream profiles editable without allocating a loop.
            const clip = editorMetadata && clipSettings === undefined
                ? { durationSec, settings: normalizeClipSettings(input, durationSec) }
                : (await this._configureEntry(entry, input)).clip;
            if (!valid() || !this._entrySourceValid(entry)) throw new Error("Sound changed or cancelled");
            if (!localPreview) this._prepared = entry;
            return { ready: true, clip, entry };
        } catch (error) {
            if (entry) await this._release(entry);
            return { ready: false, error: error.message };
        } finally { if (this[key] === request) this[key] = null; }
    }

    async clearEditorPreparation(uuid) {
        if (this._pendingEditor?.soundUuid === uuid) {
            this._pendingEditor.cancel?.();
            this._pendingEditor = null;
        }
        if (this._prepared?.soundUuid === uuid) await this._release(this._prepared);
    }

    async invalidateSource(uuid) {
        if (this._current?.soundUuid === uuid || this._pendingPreview?.soundUuid === uuid) await this.endPreview();
        await this.clearEditorPreparation(uuid);
    }

    _pcmUsage(extra = 0) {
        const originals = new Set(), derived = new Set();
        let reserved = extra;
        for (const entry of this._entries) {
            if (entry.sound.buffer) originals.add(entry.sound.buffer);
            for (const buffer of [entry.preparedData?.loopBuffer, entry.voice?.loopBuffer]) if (buffer) derived.add(buffer);
            reserved += entry.buildBytes || 0;
        }
        const sourceBytes = [...originals].reduce((sum, buffer) => sum + pcmBytes(buffer), 0);
        const derivedBytes = reserved + [...derived].reduce((sum, buffer) => sum + pcmBytes(buffer), 0);
        return { sourceBytes, derivedBytes, totalBytes: sourceBytes + derivedBytes };
    }
    _pcmBytes(extra = 0) { return this._pcmUsage(extra).totalBytes; }

    async _configureEntry(entry, input) {
        if (!this._entrySourceValid(entry)) throw new Error("Audio source changed during preparation");
        const durationSec = entry.sound.buffer?.duration ?? entry.sound.element?.duration ?? entry.sound.duration;
        const clip = { durationSec, settings: normalizeClipSettings(input ?? {}, durationSec) };
        if (!entry.sound.buffer && clip.settings.loopEnabled) throw new Error("A–B requires buffered audio; streaming is not converted");
        const id = dataKey(clip);
        if (entry.preparedData?.key === id) return entry.preparedData;
        if (entry.voice?.prepared?.key === id) return entry.voice.prepared;
        // Recheck after every await: multiple waiters must not start overlapping allocations.
        while (entry.buildTask) {
            if (entry.buildKey === id) return entry.buildTask;
            ++entry.buildEpoch;
            await entry.buildTask.catch(() => {});
        }
        if (!this._entrySourceValid(entry) || this._destroyed) throw new Error("Clip preparation cancelled");
        if (entry.preparedData?.key === id) return entry.preparedData;
        const epoch = entry.buildEpoch = (entry.buildEpoch || 0) + 1;
        entry.buildKey = id;
        const task = entry.buildTask = (async () => {
            const renderClip = validateClipForBuffer(clip, entry.sound.buffer);
            const s = renderClip.settings;
            const loopKey = s.loopEnabled && s.loopFadeSec ? JSON.stringify([s.loopStartSec, s.loopEndSec, s.loopFadeSec]) : null;
            const reusable = [entry.preparedData, entry.voice?.prepared].find(data => loopKey && data?.loopKey === loopKey && data.loopBuffer);
            const loopBuffer = reusable?.loopBuffer ?? await buildLoopBuffer(entry.sound.context, entry.sound.buffer, s, {
                cancelled: () => !this._entrySourceValid(entry) || this._destroyed || epoch !== entry.buildEpoch,
                reserve: bytes => {
                    // Foundry already loaded/cached the original. Budget only additional owned PCM.
                    if (this._pcmUsage(bytes).derivedBytes > PCM_BUDGET_BYTES) throw new Error("A–B exceeds Audio Tagger PCM budget (128 MiB)");
                    entry.buildBytes = bytes;
                    this._maxPcmBytes = Math.max(this._maxPcmBytes, this._pcmBytes());
                }
            });
            if (!this._entrySourceValid(entry) || this._destroyed || epoch !== entry.buildEpoch) throw new Error("Clip preparation cancelled");
            return entry.preparedData = { key: id, clip, renderClip, loopBuffer, loopKey };
        })();
        try { return await task; }
        finally {
            if (entry.buildTask === task) { entry.buildTask = null; entry.buildBytes = 0; }
            this._maxPcmBytes = Math.max(this._maxPcmBytes, this._pcmBytes());
        }
    }

    async _release(entry) {
        if (!entry || entry.released) return entry?.releaseTask;
        entry.released = true;
        if (entry === this._prepared) this._prepared = null;
        const voice = entry.voice;
        voice?.dispose();
        entry.preparedData = null;
        entry.releaseTask = (async () => {
            try {
                if (voice && !voice.buffered) {
                    const stop = async () => {
                        try { await entry.sound.stop({ fade: 0 }); }
                        catch (error) { console.warn("Audio Tagger | Preview stop failed", error); }
                    };
                    await stop();
                    await entry.playTask?.catch(() => {});
                    if (entry.sound.playing) await stop();
                }
                await entry.buildTask?.catch(() => {});
            } finally {
                voice?.finishDispose();
                this._entries.delete(entry);
            }
        })();
        return entry.releaseTask;
    }

    async preview(soundUuid, settings, { owner = null } = {}) {
        const epoch = ++this._previewEpoch;
        this._pendingPreview?.cancel?.();
        this._previewOwner = owner;
        const last = this._current;
        this._current = null;
        await this._release(last);
        if (epoch !== this._previewEpoch || this._destroyed) return;
        try {
            if (!this.audioUnlocked()) throw new Error("Audio is locked");
            const result = await this.prepare({ soundUuid, clipSettings: settings, localPreview: true });
            if (epoch !== this._previewEpoch) return this._release(result.entry);
            if (!result.ready) throw new Error(result.error || "Preview cancelled");
            const entry = this._current = result.entry;
            this._preview = true;
            entry.volume = entry.doc.volume ?? 1;
            const voice = entry.voice = new ClipVoice(entry, entry.preparedData, {
                onEnded: () => { if (epoch === this._previewEpoch) void this.endPreview(); },
                onResources: () => { this._maxNodes = Math.max(this._maxNodes, entry.voice?.sources.size ?? 0); }
            });
            voice.prepared = entry.preparedData;
            entry.playTask = voice.start({ elapsedSec: 0, when: entry.sound.context.currentTime });
            await entry.playTask;
            if (epoch === this._previewEpoch) return result.clip;
        } catch (error) {
            if (epoch !== this._previewEpoch) return;
            await this.endPreview();
            throw error;
        }
    }

    async endPreview({ owner } = {}) {
        if (owner !== undefined && owner !== this._previewOwner) return;
        ++this._previewEpoch;
        this._previewOwner = null;
        this._pendingPreview?.cancel?.();
        this._pendingPreview = null;
        this._preview = false;
        const entry = this._current;
        this._current = null;
        await this._release(entry);
    }

    ownsPreview(owner) { return owner === this._previewOwner; }

    /** Apply only the latest local draft without reloading or restarting its Sound. */
    updatePreview(soundUuid, settings, { owner, positionSec } = {}) {
        if (!this._preview || !this.ownsPreview(owner) || this._current?.soundUuid !== soundUuid) return Promise.resolve();
        if (positionSec !== undefined && !Number.isFinite(positionSec)) return Promise.reject(new TypeError("Invalid preview position"));
        const intent = this._previewEditIntent = (this._previewEditIntent || 0) + 1;
        const epoch = this._previewEpoch, entry = this._current;
        const valid = () => intent === this._previewEditIntent && epoch === this._previewEpoch
            && this._preview && this.ownsPreview(owner) && entry === this._current
            && entry?.soundUuid === soundUuid && !entry.released && !this._destroyed;
        const task = (this._previewEditTask ?? Promise.resolve()).catch(() => {}).then(async () => {
            if (!valid() || !entry.voice) return;
            let data;
            try { data = await this._configureEntry(entry, settings); }
            catch (error) { if (!valid()) return; throw error; }
            if (!valid() || !entry.voice || (entry.voice.prepared.key === data.key && positionSec === undefined)) return;
            entry.voice.reconfigure(data, { positionSec });
            return data.clip;
        });
        this._previewEditTask = task;
        return task.finally(() => { if (this._previewEditTask === task) this._previewEditTask = null; });
    }

    waveformSource(soundUuid) {
        return [...this._entries].find(entry => this._entrySourceValid(entry) && entry.soundUuid === soundUuid)?.sound.buffer ?? null;
    }

    status() {
        return { preview: !!this._preview, currentSoundUuid: this._current?.soundUuid ?? null,
            actualPositionSec: this._current?.voice?.measure().positionSec ?? null };
    }

    diagnostics() {
        const pcm = this._pcmUsage();
        return { ...this.status(), localStatus: this._preview ? "preview" : "idle",
            managedSounds: this._entries.size, sourceNodes: this._current?.voice?.sources.size ?? 0,
            maxSourceNodes: this._maxNodes, pcmBytes: pcm.totalBytes, sourcePcmBytes: pcm.sourceBytes,
            derivedPcmBytes: pcm.derivedBytes, maxPcmBytes: Math.max(this._maxPcmBytes, pcm.totalBytes) };
    }

    async destroy() {
        this._destroyed = true;
        this._pendingEditor?.cancel?.();
        await this.endPreview();
        await Promise.all([...this._entries].map(entry => this._release(entry)));
    }
}
