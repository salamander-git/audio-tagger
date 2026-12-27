import { MODULE_ID } from "../core/constants.js";
import { FoundryCompat } from "../core/FoundryCompat.js";
import { clone, CLIP_SETTINGS_FLAG, normalizeClipSettings } from "../audio/ClipTimeline.js";
import { playbackErrorText } from "./PlaybackMessages.js";
import { waveformPath, waveformPeaks } from "./AudioWaveform.js";
import { loadWaveformData, waveformWindow } from "./WaveformSource.js";
import { write, attribute } from "./DOMUpdates.js";

const BOUNDS = { startSec: "S", endSec: "E", loopStartSec: "A", loopEndSec: "B" };
const FADES = { fadeInSec: "RangeFadeIn", fadeOutSec: "RangeFadeOut", crossfadeSec: "TrackFadeMs", loopFadeSec: "LoopFadeMs" };
const LABELS = { startSec: "TrimStart", endSec: "TrimEnd", loopStartSec: "LoopA", loopEndSec: "LoopB" };
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

export function formatAudioTime(seconds) {
    const millis = Math.max(0, Math.round(seconds * 1000));
    return `${Math.floor(millis / 60000)}:${(millis % 60000 / 1000).toFixed(3).padStart(6, "0")}`;
}

export function parseAudioTime(value) {
    const parts = String(value).trim().replace(",", ".").split(":");
    if (!parts.length || parts.length > 3 || parts.some(part => !/^\d+(?:\.\d+)?$/.test(part))
        || parts.slice(1).some(part => Number(part) >= 60)
        || parts.slice(0, -1).some(part => part.includes("."))) return NaN;
    return parts.reduce((seconds, part) => seconds * 60 + Number(part), 0);
}

/** Extend the native sound sheet through its public ApplicationV2 form configuration. */
export class ClipSettingsEditor {
    constructor(clips, app) {
        this.clips = clips; this.app = app; this.sound = app.document ?? app.object;
        this.previewOwner = Symbol("clip-editor");
        this.previewEditIntent = 0;
        this._click = event => {
            const button = event.target.closest("[data-at-clip-action]");
            if (!button || !this.root?.contains(button)) return;
            event.preventDefault(); event.stopPropagation();
            void this._run(async () => {
                const action = button.dataset.atClipAction;
                if (action === "load") return this.load();
                if (action === "preview") {
                    if (this.previewing) { this.previewing = false; return this._endPreview(); }
                    this._assertSource();
                    await this._preview(); this.previewing = true; void this._loadWaveform();
                } else if (action.startsWith("mark:")) {
                    const position = this._position();
                    if (!Number.isFinite(position)) throw new Error(this._text("MarkUnavailable"));
                    this.root.querySelector(`[data-at-clip-field="${action.slice(5)}"]`).value = formatAudioTime(position);
                    this._edit(action.slice(5), { commit: true });
                }
            });
        };
        this._input = event => {
            const handle = event.target.matches("[data-at-clip-handle]");
            let value;
            if (handle) {
                const field = event.target.dataset.atClipHandle, [min, max] = this._handleLimits()[field];
                value = clamp(event.target.valueAsNumber, min, max);
                this.nodes.fields.get(field).value = formatAudioTime(value);
            } else if (!event.target.matches("[data-at-clip-field]")) return;
            this._edit(event.target.dataset.atClipHandle ?? event.target.dataset.atClipField,
                { commit: event.type === "change", dragging: handle && event.type === "input",
                    value });
        };
        this._wheel = event => {
            if (!this.clip || (!event.ctrlKey && !event.shiftKey)) return;
            const rect = this.nodes.timeline.getBoundingClientRect();
            if (!rect.width) return;
            const view = this._viewport(), duration = this.clip.durationSec;
            const delta = (event.deltaY || event.deltaX) * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rect.width : 1);
            if (!delta || !Number.isFinite(delta) || (!event.ctrlKey && view.span === duration)) return;
            event.preventDefault(); event.stopPropagation();
            let start, span = view.span;
            if (event.ctrlKey) {
                const anchor = clamp((event.clientX - rect.left) / rect.width, 0, 1);
                span = clamp(span * Math.exp(clamp(delta * .002, -2, 2)), Math.min(.1, duration), duration);
                start = view.start + anchor * (view.span - span);
            } else start = view.start + delta / rect.width * span;
            start = clamp(start, 0, duration - span);
            if (start === view.start && span === view.span) return;
            this.viewStartSec = start; this.viewSpanSec = span;
            ++this.waveformRequest;
            this.waveformDetailAbort?.abort();
            this.refresh(); this._drawWaveform();
            this._scheduleWaveform();
        };
        this._timelineClick = event => {
            if (event.button !== 0 || event.ctrlKey || event.shiftKey || event.altKey || event.metaKey
                || event.target.closest("[data-at-clip-handle]") || !this.previewing || !this.clip
                || !this._allowed() || this.busy || this.saving) return;
            const rect = this.nodes.timeline.getBoundingClientRect();
            if (!rect.width) return;
            const view = this._viewport(), fraction = clamp((event.clientX - rect.left) / rect.width, 0, 1);
            event.preventDefault(); event.stopPropagation();
            clearTimeout(this.previewTimer);
            void this._updatePreview(view.start + view.span * fraction);
        };
        this._nativeChange = event => { if (!this.root?.contains(event.target)) this.refresh(); };
        const config = app.options?.form;
        if (typeof config?.handler === "function") {
            this.originalHandler = config.handler;
            const editor = this;
            this.formHandler = async function (...args) { return editor.submit(this, args); };
            config.handler = this.formHandler;
        }
    }

    _text(key) { return game.i18n.localize(`AUDIO_TAGGER.Player.${key}`); }
    _preview() { return this.clips.preview(this.sound.uuid, this._settings(), { owner: this.previewOwner }); }
    _endPreview() {
        clearTimeout(this.previewTimer); ++this.previewEditIntent;
        return this.clips.endPreview({ owner: this.previewOwner });
    }
    _allowed() { return !this.destroyed && this.clips.isEnabled && this.clips.supportsClips === true && game.user?.isGM; }
    _assertSource() {
        const path = this.form?.querySelector('[name="path"]')?.value;
        const channel = this.form?.querySelector('[name="channel"]')?.value;
        if ((path !== undefined && path !== this.sound.path)
            || (channel !== undefined && channel !== (this.sound.channel ?? ""))) throw new Error(this._text("SaveSourceFirst"));
    }

    mount(element) {
        if (this.root?.isConnected && element.contains(this.root)) return;
        const values = this.root ? [...this.root.querySelectorAll("[data-at-clip-field]")].map(input =>
            [input.dataset.atClipField, input.type === "checkbox" ? input.checked : input.value]) : [];
        this._detach();
        this.form = element.matches("form") ? element : element.querySelector("form");
        if (!this.form) return;
        const document = element.ownerDocument;
        const node = (tag, text, parent) => { const e = document.createElement(tag); if (text) e.textContent = text; parent?.append(e); return e; };
        const root = this.root = node("fieldset"); root.className = "at-clip-editor";
        root.setAttribute("aria-label", this._text("ClipSettings"));
        const player = node("div", null, root); player.className = "at-clip-player";
        const preview = node("button", null, player); preview.type = "button"; preview.dataset.atClipAction = "preview";
        preview.className = "at-clip-preview";
        const glyph = node("i", null, preview); glyph.className = "fa-solid fa-play"; glyph.setAttribute("aria-hidden", "true");
        const timeline = node("div", null, player); timeline.className = "at-clip-timeline";
        timeline.title = this._text("TimelineZoomHint");
        const track = node("div", null, timeline); track.className = "at-clip-track";
        for (const band of ["range", "cross-in", "cross-out", "in", "out", "loop"]) {
            const area = node("div", null, track); area.className = `at-clip-band at-clip-${band}`;
            if (band !== "range" && band !== "loop") {
                const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
                svg.setAttribute("viewBox", "0 0 100 24"); svg.setAttribute("preserveAspectRatio", "none"); svg.setAttribute("aria-hidden", "true");
                const path = document.createElementNS(svg.namespaceURI, "path");
                path.setAttribute("d", band.startsWith("cross")
                    ? band.endsWith("in") ? "M0 24 Q35 0 100 0 L100 24 Z" : "M0 0 Q65 0 100 24 L0 24 Z"
                    : band === "in" ? "M0 24 L100 0 L100 24 Z" : "M0 0 L100 24 L0 24 Z");
                svg.append(path); area.append(svg);
            }
        }
        const waveform = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        waveform.classList.add("at-clip-waveform"); waveform.setAttribute("viewBox", "0 0 1024 32");
        waveform.setAttribute("preserveAspectRatio", "none"); waveform.setAttribute("role", "img");
        waveform.setAttribute("aria-label", this._text("Waveform"));
        const wavePath = document.createElementNS(waveform.namespaceURI, "path"); waveform.append(wavePath); track.append(waveform);
        const waveformStatus = node("span", null, track); waveformStatus.className = "at-clip-waveform-status";
        waveformStatus.setAttribute("role", "status");
        const ticks = node("div", null, timeline); ticks.className = "at-clip-ticks"; ticks.setAttribute("aria-hidden", "true");
        const cursor = node("span", null, timeline); cursor.className = "at-clip-cursor";
        for (const [field, label] of Object.entries(BOUNDS)) {
            // Bounds may come from exact decoded positions or a zoom window. A fixed
            // step uses that fractional min as its base and can invalidate the form.
            const handle = node("input", null, timeline); handle.type = "range"; handle.min = "0"; handle.step = "any";
            // This is a visual controller, not a submitted field. The text fields
            // and _settings validate the canonical times at the save boundary.
            handle.setAttribute("form", "");
            handle.dataset.atClipHandle = field; handle.setAttribute("aria-label", this._text(LABELS[field]));
            const mark = node("span", field === "startSec" || field === "endSec" ? this._text(LABELS[field]) : label, timeline);
            mark.className = `at-clip-mark ${field.startsWith("loop") ? "at-clip-loop-mark" : "at-clip-trim-mark"}`;
            mark.dataset.atClipMark = field; mark.setAttribute("aria-hidden", "true");
        }
        const position = node("div", null, timeline); position.className = "at-clip-position"; position.dataset.atClip = "position";
        const settings = node("div", null, root); settings.className = "at-clip-settings-grid";
        const row = key => {
            const row = node("div", null, settings); row.className = "at-clip-row";
            node(key === "LoopMode" ? "label" : "div", this._text(key), row).className = "at-clip-row-label";
            const fields = node("div", null, row); fields.className = "at-clip-fields";
            return fields;
        };
        const bounds = (parent, keys) => { for (const field of keys) {
            const marker = BOUNDS[field];
            const label = node("label", null, parent);
            node("span", field.startsWith("loop") ? marker : this._text(LABELS[field]), label);
            const fields = node("span", null, label); fields.className = "at-clip-value";
            const input = node("input", null, fields); input.type = "text"; input.inputMode = "decimal";
            input.dataset.atClipField = field; input.placeholder = "0:00.000"; input.setAttribute("aria-label", this._text(LABELS[field]));
            input.title = this._text("TimeInputHint");
            const mark = node("button", null, fields); mark.type = "button"; mark.dataset.atClipAction = `mark:${field}`;
            mark.title = `${this._text("SetHereHint")}: ${this._text(LABELS[field])}`; mark.setAttribute("aria-label", `${this._text("SetHere")}: ${marker}`);
            const icon = node("i", null, mark); icon.className = "fa-solid fa-location-dot"; icon.setAttribute("aria-hidden", "true");
        } };
        bounds(row("Trim"), ["startSec", "endSec"]);
        const loopFields = row("LoopMode");
        const loopLabel = loopFields.previousElementSibling; loopLabel.classList.add("at-clip-loop-switch");
        const loop = node("input", null, loopLabel); loop.type = "checkbox"; loop.dataset.atClipField = "loopEnabled";
        loop.setAttribute("aria-label", this._text("SavedLoop")); loopLabel.title = this._text("SavedLoop");
        bounds(loopFields, ["loopStartSec", "loopEndSec"]);
        const fades = row("Fades"); fades.title = this._text("RangeTransitionsHint");
        const transitions = row("Crossfades"); transitions.title = this._text("RangeTransitionsHint");
        for (const [field, key] of Object.entries(FADES)) {
            const label = node("label", null, field.startsWith("fade") ? fades : transitions);
            node("span", this._text(key), label);
            const input = node("input", null, label); input.type = "number"; input.min = "0"; input.max = "60000"; input.step = "any";
            input.dataset.atClipField = field; input.setAttribute("aria-label", this._text(key));
            if (field === "loopFadeSec") input.removeAttribute("max");
        }
        const message = node("p", null, root); message.className = "hint"; message.hidden = true; message.dataset.atClip = "message"; message.setAttribute("role", "status");
        const reload = node("button", this._text("RetrySettings"), root); reload.type = "button"; reload.dataset.atClipAction = "load";
        this.nodes = {
            inputs: [...root.querySelectorAll("input")], buttons: [...root.querySelectorAll("button")],
            fields: new Map([...root.querySelectorAll("[data-at-clip-field]")].map(e => [e.dataset.atClipField, e])),
            handles: new Map([...root.querySelectorAll("[data-at-clip-handle]")].map(e => [e.dataset.atClipHandle, e])),
            marks: new Map([...root.querySelectorAll("[data-at-clip-mark]")].map(e => [e.dataset.atClipMark, e])),
            bands: new Map([...root.querySelectorAll(".at-clip-band")].map(e => [e.className.split("at-clip-").at(-1), e])),
            preview, glyph, reload, message, cursor, position, ticks, waveform, wavePath, waveformStatus, track, timeline
        };
        const anchor = this.form.querySelector('[name="channel"]')?.closest(".form-group")
            ?? this.form.querySelector('[name="path"]')?.closest(".form-group");
        if (anchor) anchor.after(root);
        else if (this.form.querySelector("footer")) this.form.querySelector("footer").before(root);
        else this.form.append(root);
        root.addEventListener("click", this._click); root.addEventListener("input", this._input); root.addEventListener("change", this._input);
        timeline.addEventListener("wheel", this._wheel, { passive: false });
        timeline.addEventListener("click", this._timelineClick);
        this.form.addEventListener("input", this._nativeChange);
        if (this.clip) this._fill();
        else if (this._allowed() && this.sound.id && this.formHandler) void this._run(() => this.load());
        for (const [field, value] of values) {
            const input = root.querySelector(`[data-at-clip-field="${field}"]`);
            if (input.type === "checkbox") input.checked = value;
            else input.value = value;
        }
        this.timer = setInterval(() => {
            if (!this.form?.ownerDocument.hidden && !this.app.minimized) this.refresh();
        }, 250);
        this._drawWaveform();
        if (this.clip) {
            const view = this._viewport();
            if (this.waveformViewStart !== view.start || this.waveformViewEnd !== view.end) this._scheduleWaveform();
        }
        this.refresh();
    }

    async load() {
        this._assertSource();
        const clip = await this.clips.clipSettings(this.sound.uuid);
        if (this.destroyed) { await this.clips.releaseEditorPreparation?.(this.sound.uuid); return; }
        this.clip = clone(clip); this.dirty = false; this._fill(); this.refresh();
        if (this.waveformFailed) { this.streamWaveformTask = null; this.waveformFailed = false; }
        this._message("");
        void this._loadWaveform();
    }

    async _loadWaveform() {
        const request = this.waveformRequest = (this.waveformRequest || 0) + 1;
        this.waveformDetailAbort?.abort();
        try {
            // Ending preview releases its player entry. Retain only a weak PCM reference,
            // so zoom may still use Foundry's buffer without keeping decoded audio alive.
            const buffer = this.clips.waveformSource?.(this.sound.uuid) ?? this.waveformBuffer?.deref();
            if (!buffer) {
                if (this.overviewPeaks && !this.streamWaveformTask) { this._drawWaveform(); return; }
                if (!this.streamWaveformTask) {
                    this.waveformAbort = new AbortController(); this.waveformLoading = true; this._drawWaveform();
                    this.streamWaveformTask = loadWaveformData(this.sound.path, { durationSec: this.clip.durationSec,
                        signal: this.waveformAbort.signal }).finally(() => { this.waveformLoading = false; });
                }
                const data = await this.streamWaveformTask;
                if (this.destroyed) return;
                if (!data) { this._drawWaveform(); return; }
                this.streamWaveformOverview ??= waveformWindow(data).peaks;
                this.overviewPeaks = this.streamWaveformOverview;
                if (request !== this.waveformRequest) { this._drawWaveform(); return; }
                const view = this._viewport(), detail = waveformWindow(data, view.start, view.end);
                this.peaks = detail.peaks; this.waveformViewStart = view.start; this.waveformViewEnd = view.end;
                this.waveformStartSec = detail.startSec; this.waveformEndSec = detail.endSec;
                this._drawWaveform(); return;
            }
            if (!this.waveformOverviewAbort || this.waveformBuffer?.deref() !== buffer || this.waveformOverviewAbort.signal.aborted) {
                this.waveformOverviewAbort?.abort();
                this.waveformOverviewAbort = new AbortController();
            }
            this.waveformBuffer = new WeakRef(buffer);
            const view = this._viewport();
            const duration = this.clip?.durationSec;
            const startFrame = Math.floor(view.start / duration * buffer.length);
            const endFrame = Math.min(buffer.length, Math.ceil(view.end / duration * buffer.length));
            // Keep the overview even if a newer wheel event supersedes this request.
            const overview = await waveformPeaks(buffer, { signal: this.waveformOverviewAbort.signal });
            if (this.destroyed || this.waveformBuffer?.deref() !== buffer) return;
            this.overviewPeaks = overview;
            if (request !== this.waveformRequest) { this._drawWaveform(); return; }
            const controller = this.waveformDetailAbort = new AbortController();
            const peaks = await waveformPeaks(buffer, { startFrame, endFrame, signal: controller.signal });
            if (this.destroyed || request !== this.waveformRequest) return;
            this.peaks = peaks;
            this.waveformViewStart = view.start; this.waveformViewEnd = view.end;
            this.waveformStartSec = startFrame / buffer.length * duration;
            this.waveformEndSec = endFrame / buffer.length * duration;
            this._drawWaveform();
        } catch (error) {
            if (this.destroyed || error?.name === "AbortError" || request !== this.waveformRequest) return;
            if (!this.waveformFailed) console.warn("Audio Tagger | Waveform", error);
            this.waveformFailed = true; this._drawWaveform();
        }
    }

    _scheduleWaveform() {
        clearTimeout(this.waveformTimer);
        this.waveformTimer = setTimeout(() => void this._loadWaveform(), 60);
    }

    _drawWaveform() {
        if (!this.nodes) return;
        const view = this._viewport();
        const overview = this.overviewPeaks && (!this.peaks || view.start < this.waveformStartSec || view.end > this.waveformEndSec);
        const peaks = overview ? this.overviewPeaks : this.peaks;
        const start = overview ? 0 : this.waveformStartSec ?? 0;
        const end = overview ? this.clip.durationSec : this.waveformEndSec ?? this.clip?.durationSec;
        const span = end - start;
        if (peaks !== this.drawnPeaks) { attribute(this.nodes.wavePath, "d", waveformPath(peaks)); this.drawnPeaks = peaks; }
        attribute(this.nodes.waveform, "viewBox", span > 0
            ? `${(view.start - start) / span * 1024} 0 ${view.span / span * 1024} 32` : "0 0 1024 32");
        write(this.nodes.waveform.style, "display", peaks ? "" : "none");
        const status = this.waveformLoading ? "WaveformLoading" : this.waveformFailed ? "WaveformFailedShort" : "WaveformUnavailable";
        write(this.nodes.waveformStatus, "hidden", !!peaks);
        write(this.nodes.waveformStatus, "textContent", peaks ? "" : this._text(status));
        write(this.nodes.track, "title", this._text(peaks ? "Waveform" : this.waveformLoading ? "WaveformLoading"
            : this.waveformFailed ? "WaveformFailed" : "WaveformUnavailable"));
    }

    _fill() {
        if (!this.root || !this.clip) return;
        for (const input of this.nodes.fields.values()) {
            const field = input.dataset.atClipField, value = this.clip.settings[field];
            if (input.type === "checkbox") input.checked = value;
            else input.value = field in BOUNDS ? formatAudioTime(value) : String(Math.round(value * 1e6) / 1000);
        }
    }

    _settings(editedField, value) {
        if (!this.clip) throw new Error(this._text("Loading"));
        const settings = { schemaVersion: 1 };
        for (const input of this.nodes.fields.values()) {
            const field = input.dataset.atClipField;
            settings[field] = this._fieldValue(field);
            if (typeof settings[field] === "number" && !Number.isFinite(settings[field])) throw new Error(this._text("ErrorTime"));
        }
        if (value !== undefined) settings[editedField] = value;
        const old = this.clip.settings;
        // Coincident edges are attached; a trim that reaches a detached edge catches it again.
        if (editedField === "startSec" && (old.loopStartSec === old.startSec || settings.startSec >= settings.loopStartSec)) {
            settings.loopStartSec = settings.startSec;
        }
        if (editedField === "endSec" && (old.loopEndSec === old.endSec || settings.endSec <= settings.loopEndSec)) {
            settings.loopEndSec = settings.endSec;
        }
        if (editedField in BOUNDS && settings.loopEndSec > settings.loopStartSec) {
            settings.loopFadeSec = Math.min(settings.loopFadeSec, (settings.loopEndSec - settings.loopStartSec) / 2);
        }
        return normalizeClipSettings(settings, this.clip.durationSec);
    }

    _fieldValue(field) {
        const input = this.nodes.fields.get(field);
        if (input.type === "checkbox") return input.checked;
        const exact = this.clip.settings[field], bound = field in BOUNDS;
        const value = bound ? parseAudioTime(input.value) : input.valueAsNumber;
        const displayed = bound ? parseAudioTime(formatAudioTime(exact)) : Math.round(exact * 1e6) / 1000;
        // Formatting is for display only: a rounded full-file E/B may otherwise exceed decoded duration.
        return value === displayed ? exact : bound ? value : value / 1000;
    }

    _edit(field, { commit = false, dragging = false, value } = {}) {
        this.dirty = true;
        let valid = false;
        try {
            const settings = this._settings(field, value);
            // Apply corrections to the fields and model together, retaining unrounded native positions.
            for (const [key, input] of this.nodes.fields) {
                if (settings[key] !== this._fieldValue(key)) {
                    if (key in BOUNDS) input.value = formatAudioTime(settings[key]);
                    else if (key === "loopFadeSec") input.value = String(settings[key] * 1000);
                }
            }
            this.clip.settings = settings; this._message(""); valid = true;
        }
        catch (error) { this._message(playbackErrorText(error), true); }
        this.refresh();
        clearTimeout(this.previewTimer);
        if (this.previewing && valid && !dragging) {
            if (commit) void this._updatePreview();
            else this.previewTimer = setTimeout(() => void this._updatePreview(), 300);
        }
    }

    async _updatePreview(positionSec) {
        const intent = this.previewEditIntent = (this.previewEditIntent || 0) + 1;
        if (!this.previewing || this.destroyed || this.saving) return;
        try {
            this._assertSource();
            await this.clips.updatePreview(this.sound.uuid, this._settings(), { owner: this.previewOwner, positionSec });
            if (!this.destroyed && intent === this.previewEditIntent) this.refresh();
        } catch (error) {
            if (!this.destroyed && intent === this.previewEditIntent) this._message(playbackErrorText(error), true);
        }
    }

    async submit(scope, args) {
        if (this.saving) throw new Error(this._text("ErrorBusy"));
        const path = this.form?.querySelector('[name="path"]')?.value;
        const sourceChanged = (() => { try { this._assertSource(); return false; } catch { return true; } })();
        if (!this.dirty && !sourceChanged) return this.originalHandler.apply(scope, args);
        if (!sourceChanged && !this._allowed()) throw new Error(this._text("ErrorPermission"));
        this.saving = true; this.refresh();
        try {
            if (sourceChanged) {
                if (this.previewing) { this.previewing = false; await this._endPreview(); }
                // The source is a native edit. A new file invalidates its old time coordinates.
                if (path !== undefined && path !== this.sound.path && this.sound.getFlag?.(MODULE_ID, CLIP_SETTINGS_FLAG)) {
                    Object.assign(args[2].object, FoundryCompat.unsetFlagUpdate(CLIP_SETTINGS_FLAG));
                }
                return await this.originalHandler.apply(scope, args);
            }
            this._assertSource();
            const settings = this._settings();
            this.previewing = false; await this._endPreview();
            // Preparation is read-only: a bad stream A–B or excessive PCM never writes native form fields.
            const prepared = await this.clips.clipSettings(this.sound.uuid, settings);
            this._assertSource();
            if (this.destroyed || !this._allowed()) throw new Error(this._text("ErrorPermission"));
            args[2].object[`flags.${MODULE_ID}.${CLIP_SETTINGS_FLAG}`] = prepared.settings;
            await this.originalHandler.apply(scope, args);
            // Foundry saves all native properties and the profile together.
            const saved = this.sound.getFlag(MODULE_ID, CLIP_SETTINGS_FLAG);
            if (JSON.stringify(saved) !== JSON.stringify(prepared.settings)) throw new Error(this._text("ErrorSavedSuperseded"));
            this.clip = clone(prepared); this.dirty = false;
        } catch (error) {
            console.warn("Audio Tagger | Native sound settings", error);
            const saved = this.sound.getFlag?.(MODULE_ID, CLIP_SETTINGS_FLAG);
            this._message(`${playbackErrorText(error)}${saved ? ` ${this._text("SavedState")}: S ${formatAudioTime(saved.startSec)} · E ${formatAudioTime(saved.endSec)}` : ""}`, true);
            // Throw the localized message so the native submit lifecycle keeps its sheet open.
            throw new Error(playbackErrorText(error), { cause: error });
        } finally {
            this.saving = false;
            if (this.destroyed) await this.clips.releaseEditorPreparation?.(this.sound.uuid);
            this.refresh();
        }
    }

    _position(player = (this.clips.playbackStatus?.() ?? this.clips.diagnostics()).player) {
        return player?.currentSoundUuid === this.sound.uuid ? player.actualPositionSec : null;
    }

    _viewport() {
        const duration = this.clip?.durationSec ?? 0;
        const span = Math.min(this.viewSpanSec ?? duration, duration);
        const start = clamp(this.viewStartSec ?? 0, 0, duration - span);
        return { start, end: start + span, span };
    }

    _handleLimits() {
        const s = this.clip.settings, gap = Math.min(.001, s.loopEndSec - s.loopStartSec);
        return { startSec: [0, s.loopEndSec - gap], endSec: [s.loopStartSec + gap, this.clip.durationSec],
            loopStartSec: [s.startSec, s.loopEndSec - gap], loopEndSec: [s.loopStartSec + gap, s.endSec] };
    }

    refresh(snapshot) {
        if (!this.root) return;
        const nodes = this.nodes;
        const available = this._allowed() && !!this.sound.id && !!this.formHandler;
        if (this.root.classList.contains("at-clip-unavailable") === available) this.root.classList.toggle("at-clip-unavailable", !available);
        const sourceChanged = (() => { try { this._assertSource(); return false; } catch { return true; } })();
        const disabled = !available || !!this.busy || !!this.saving || sourceChanged;
        for (const input of nodes.inputs) write(input, "disabled", disabled || !this.clip);
        for (const button of nodes.buttons) write(button, "disabled", disabled || (button !== nodes.reload && !this.clip));
        write(nodes.reload, "hidden", !!this.clip);
        const player = (snapshot ?? this.clips.playbackStatus?.() ?? this.clips.diagnostics()).player;
        if (typeof player?.preview === "boolean") this.previewing = this.clips.ownsPreview?.(this.previewOwner)
            ?? (player.preview && player.currentSoundUuid === this.sound.uuid);
        const label = this._text(this.previewing ? "EndPreview" : "Preview");
        attribute(nodes.preview, "aria-label", label);
        write(nodes.preview, "title", `${label} — ${this._text("PreviewHint")}`);
        write(nodes.glyph, "className", `fa-solid ${this.previewing ? "fa-stop" : "fa-play"}`);
        if (!this._allowed()) this._message(this._text("SheetEnableHint"));
        else if (!this.sound.id || !this.formHandler) this._message(this._text("SaveSoundFirst"));
        else if (sourceChanged) this._message(this._text("SaveSourceFirst"));
        const position = this._position(player), s = this.clip?.settings, duration = this.clip?.durationSec;
        write(nodes.position, "textContent", duration
            ? `${Number.isFinite(position) ? formatAudioTime(position) : "—"} / ${formatAudioTime(duration)}` : available ? this._text("Loading") : "—");
        if (!s) return;
        const view = this._viewport();
        const percent = value => `${clamp((value - view.start) / view.span * 100, 0, 100)}%`;
        const rawPercent = value => `${(value - view.start) / view.span * 100}%`;
        write(nodes.cursor, "hidden", !Number.isFinite(position) || position < view.start || position > view.end);
        if (!nodes.cursor.hidden) write(nodes.cursor.style, "left", percent(position));
        const limits = this._handleLimits();
        for (const [field, handle] of nodes.handles) {
            // Chromium serializes range values with fewer significant digits than
            // JS bounds (141.35802467899998 -> 141.358024679). Normalize both sides
            // of that comparison; retain the full precision in clip.settings.
            const rangeNumber = value => Number(value.toPrecision(12));
            const [min, max] = limits[field].map(value => rangeNumber(clamp(value, view.start, view.end)));
            write(handle, "min", String(min)); write(handle, "max", String(max));
            write(handle, "value", String(clamp(rangeNumber(s[field]), min, max)));
            // Preserve the original time-to-pixel scale as native range limits change.
            write(handle.style, "left", `calc(${percent(min)} - 13px)`);
            write(handle.style, "width", `calc(${(max - min) / view.span * 100}% + 26px)`);
        }
        const sameView = view.start === this.drawnViewStart && view.end === this.drawnViewEnd;
        if (s === this.drawnSettings && duration === this.tickDuration && sameView) return;
        this.drawnSettings = s;
        for (const [field] of Object.entries(BOUNDS)) {
            const handle = nodes.handles.get(field);
            const outside = s[field] < view.start || s[field] > view.end;
            const title = `${this._text(LABELS[field])}: ${formatAudioTime(s[field])}${outside ? ` — ${this._text("MarkerOutsideView")}` : ""}`;
            attribute(handle, "aria-valuetext", title); write(handle, "title", title);
            attribute(nodes.marks.get(field), "data-offscreen", s[field] < view.start ? "left" : s[field] > view.end ? "right" : "");
            write(nodes.marks.get(field).style, "left", percent(s[field]));
        }
        // Rebuild ticks only when metadata or the viewport changes.
        if (this.tickDuration !== duration || !sameView) {
            this.tickDuration = duration;
            const ticks = nodes.ticks; ticks.replaceChildren();
            const rawStep = view.span / 5, scale = 10 ** Math.floor(Math.log10(rawStep));
            const step = ([1, 2, 5, 10].find(n => n * scale >= rawStep) ?? 10) * scale;
            for (let time = Math.ceil(view.start / step) * step; time <= view.end; time += step) {
                const tick = ticks.ownerDocument.createElement("span"); tick.style.left = percent(time);
                tick.textContent = formatAudioTime(time).replace(/\.000$/, ""); ticks.append(tick);
            }
        }
        this.drawnViewStart = view.start; this.drawnViewEnd = view.end;
        const band = (name, start, end) => { const e = nodes.bands.get(name); write(e.style, "left", rawPercent(start)); write(e.style, "width", `${Math.max(0, end - start) / view.span * 100}%`); };
        band("range", s.startSec, s.endSec); band("loop", s.loopStartSec, s.loopEndSec);
        write(nodes.bands.get("loop"), "hidden", !s.loopEnabled);
        band("in", s.startSec, Math.min(s.endSec, s.startSec + s.fadeInSec));
        band("out", Math.max(s.startSec, s.endSec - s.fadeOutSec), s.endSec);
        band("cross-in", s.startSec, Math.min(s.endSec, s.startSec + s.crossfadeSec));
        band("cross-out", Math.max(s.startSec, s.endSec - s.crossfadeSec), s.endSec);
    }

    _message(text, error = false) {
        const node = this.nodes?.message;
        if (node) {
            write(node, "textContent", text); write(node, "hidden", !text);
            if (node.classList.contains("at-player-error") !== error) node.classList.toggle("at-player-error", error);
        }
    }
    async _run(callback) {
        if (!this._allowed() || this.busy || this.saving) return;
        this.busy = true; this.refresh();
        try { await callback(); }
        catch (error) { console.warn("Audio Tagger | Sound editor", error); this._message(playbackErrorText(error), true); }
        finally { this.busy = false; this.refresh(); }
    }
    _detach() {
        this.tickDuration = null;
        this.drawnSettings = null;
        this.drawnViewStart = this.drawnViewEnd = this.drawnPeaks = null;
        clearTimeout(this.waveformTimer);
        this.nodes?.timeline.removeEventListener("wheel", this._wheel);
        this.nodes?.timeline.removeEventListener("click", this._timelineClick);
        clearInterval(this.timer); clearTimeout(this.previewTimer);
        this.root?.removeEventListener("click", this._click); this.root?.removeEventListener("input", this._input); this.root?.removeEventListener("change", this._input);
        this.form?.removeEventListener("input", this._nativeChange); this.root?.remove(); this.root = null; this.nodes = null;
    }
    destroy() {
        this.destroyed = true; this.waveformAbort?.abort();
        this.waveformOverviewAbort?.abort(); this.waveformDetailAbort?.abort(); this._detach();
        if (this.app.options?.form?.handler === this.formHandler) this.app.options.form.handler = this.originalHandler;
        // A pending native load is still owned by this editor, even before previewing becomes true.
        const cleanup = this._endPreview();
        void cleanup.then(() => this.clips.releaseEditorPreparation?.(this.sound.uuid))
            .catch(error => console.warn("Audio Tagger | Sound editor cleanup", error));
    }
}
