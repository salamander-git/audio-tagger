import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { ClipSettingsEditor, formatAudioTime, parseAudioTime } from "../scripts/ui/ClipSettingsEditor.js";
import { normalizeClipSettings } from "../scripts/audio/ClipTimeline.js";

let dom, editor, coordinator, calls, flags, sound, app, form, nativeHandler, preview;
const flush = () => new Promise(resolve => setImmediate(resolve));
const field = key => editor.root.querySelector(`[data-at-clip-field="${key}"]`);
const edit = (key, value) => {
    const input = field(key);
    if (input.type === "checkbox") input.checked = value; else input.value = value;
    input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
};
const submit = (data = { name: "New native name", volume: .7 }) => app.options.form.handler.call(app, null, form, { object: data });
const makeForm = () => {
    const form = document.createElement("form");
    form.innerHTML = '<div class="form-group"><input name="name" value="Sound"></div>'
        + '<div class="form-group"><input name="path" value="a.wav"></div>'
        + '<div class="form-group"><select name="channel"><option value="">Default</option></select></div>'
        + '<div class="form-group"><input name="volume" value="0.5"></div><footer><button type="submit">Save</button></footer>';
    document.body.append(form); return form;
};
beforeEach(() => {
    dom = new JSDOM("<!doctype html><body></body>"); globalThis.document = dom.window.document;
    calls = []; flags = null; preview = false;
    sound = { id: "a", uuid: "Playlist.p.PlaylistSound.a", name: '<img src=x onerror="bad()">', path: "a.wav", channel: null,
        getFlag: (_module, key) => flags,
        sheet: { render: options => calls.push(["open-native-sheet", options]) } };
    globalThis.fromUuidSync = uuid => uuid === sound.uuid ? sound : null;
    globalThis.game = { user: { isGM: true },
        playlists: [{ uuid: "Playlist.p", name: "Playlist", sounds: [sound] }], i18n: { localize: key => key } };
    const clip = { durationSec: 24, settings: normalizeClipSettings({ startSec: 1, endSec: 12, loopStartSec: 3, loopEndSec: 7, loopFadeSec: 1 }, 24) };
    coordinator = { isEnabled: true, supportsClips: true, clip,
        diagnostics: () => ({ localStatus: "playing", player: { currentSoundUuid: sound.uuid, actualPositionSec: 4, preview } }),
        clipSettings: async (_uuid, settings) => {
            if (settings) calls.push(["prepare", settings]);
            return { durationSec: 24, settings: settings ? normalizeClipSettings(settings, 24) : structuredClone(flags ?? clip.settings) };
        },
        preview: async (...args) => { calls.push(["preview", ...args]); preview = true; },
        updatePreview: async (...args) => { calls.push(["update-preview", ...args]); },
        endPreview: async () => { calls.push(["end-preview"]); preview = false; },
        releaseEditorPreparation: async () => { calls.push(["release-editor"]); } };
    nativeHandler = async (_event, _form, data) => {
        calls.push(["native-save", structuredClone(data.object)]);
        if (data.object["flags.audio-tagger.playbackClip"]) flags = structuredClone(data.object["flags.audio-tagger.playbackClip"]);
    };
    app = { document: sound, options: { form: { handler: nativeHandler } } }; form = makeForm();
    editor = new ClipSettingsEditor(coordinator, app); editor.mount(form);
});
afterEach(async () => { editor.destroy(); await flush(); dom.window.close(); delete globalThis.fromUuidSync; });

test("time fields accept seconds and clock notation with deterministic millisecond display", () => {
    assert.equal(parseAudioTime("1:02.125"), 62.125); assert.equal(parseAudioTime("1:00:02,5"), 3602.5);
    assert.equal(parseAudioTime("62.25"), 62.25); assert.equal(formatAudioTime(62.125), "1:02.125");
    for (const input of ["", "1:70", "-1", "1::2", "1.5:02", "Infinity", "<img>"]) assert.ok(Number.isNaN(parseAudioTime(input)));
});

test("fractional audio boundaries and zoom never invalidate the native save form during preview", async () => {
    await flush();
    editor.clip = { durationSec: 145.18802721088435, settings: normalizeClipSettings({
        startSec: 0, endSec: 145.18802721088435, loopStartSec: 98.711102272593,
        loopEndSec: 145.18802721088435, loopEnabled: true
    }, 145.18802721088435) };
    editor._fill(); preview = true;
    for (const [start, span] of [[0, editor.clip.durationSec], [98.712102272593, 8.333333333333], [140.123456789, 1.23456789]]) {
        editor.viewStartSec = start; editor.viewSpanSec = span;
        for (let i = 0; i < 8; i++) editor.refresh();
        for (const input of editor.nodes.handles.values()) {
            assert.equal(input.form, null);
            assert.equal(input.checkValidity(), true, `${input.dataset.atClipHandle}: ${input.validationMessage}`);
        }
        assert.equal(form.checkValidity(), true);
    }
    assert.equal(editor.clip.settings.loopStartSec, 98.711102272593);
});

test("dragging handles updates only the draft; releasing applies it without calling preview again", async () => {
    await flush(); editor.root.querySelector('[data-at-clip-action="preview"]').click(); await flush();
    const handle = editor.nodes.handles.get("startSec");
    handle.value = "2"; handle.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    await new Promise(resolve => setTimeout(resolve, 350));
    assert.equal(calls.filter(call => call[0] === "preview").length, 1);
    assert.equal(calls.filter(call => call[0] === "update-preview").length, 0);
    assert.equal(field("startSec").value, "0:02.000");
    handle.dispatchEvent(new dom.window.Event("change", { bubbles: true })); await flush();
    const update = calls.find(call => call[0] === "update-preview");
    assert.equal(update[2].startSec, 2); assert.equal(update[3].owner, calls.find(call => call[0] === "preview")[3].owner);
    assert.equal(calls.filter(call => call[0] === "preview").length, 1); assert.equal(flags, null);
});

test("the waveform survives native remounts and playback ticks never rebuild its path", async () => {
    await flush(); let reads = 0;
    const samples = new Float32Array([0, .2, -.7, .1]);
    coordinator.waveformSource = () => { reads++; return { length: 4, numberOfChannels: 1, getChannelData: () => samples }; };
    await editor.load(); await flush();
    const path = editor.nodes.wavePath.getAttribute("d"); assert.ok(path.includes("9.60"));
    editor.refresh(); editor.refresh(); assert.equal(reads, 1);
    const replacement = makeForm(); editor.root.remove(); editor.mount(replacement);
    assert.equal(editor.nodes.wavePath.getAttribute("d"), path); assert.equal(reads, 1);
});

test("closing the editor aborts its active PCM scan without displaying a waveform failure", async t => {
    await flush();
    const samples = new Float32Array(24000).fill(.25); let reads = 0, release, clock = 0, yields = 0;
    const gate = new Promise(resolve => { release = resolve; });
    const oldScheduler = globalThis.scheduler;
    t.mock.method(performance, "now", () => clock += 9);
    globalThis.scheduler = { yield: () => ++yields === 1 ? gate : Promise.resolve() };
    t.after(() => { globalThis.scheduler = oldScheduler; release(); });
    coordinator.waveformSource = () => ({ length: samples.length, numberOfChannels: 2,
        getChannelData: () => { reads++; return samples; } });
    const pending = editor._loadWaveform(); await flush();
    assert.equal(reads, 1); editor.destroy();
    assert.equal(editor.waveformOverviewAbort.signal.aborted, true);
    release(); await pending; await flush();
    assert.equal(reads, 1); assert.equal(editor.overviewPeaks, undefined);
    assert.notEqual(editor.waveformFailed, true);
});

test("zoom cancels the previous detail while retaining the shared overview", async t => {
    await flush();
    const samples = new Float32Array(24000).fill(.25);
    const buffer = { length: samples.length, numberOfChannels: 1, getChannelData: () => samples };
    coordinator.waveformSource = () => buffer; await editor._loadWaveform();
    const overview = editor.overviewPeaks, oldPeaks = editor.peaks;
    let release, clock = 0, yields = 0;
    const gate = new Promise(resolve => { release = resolve; });
    const oldScheduler = globalThis.scheduler;
    t.mock.method(performance, "now", () => clock += 9);
    globalThis.scheduler = { yield: () => ++yields === 1 ? gate : Promise.resolve() };
    t.after(() => { globalThis.scheduler = oldScheduler; release(); });
    editor.viewStartSec = 4; editor.viewSpanSec = 3;
    const pending = editor._loadWaveform(); await flush();
    const detail = editor.waveformDetailAbort;
    wheel(-200, { ctrlKey: true });
    assert.equal(detail.signal.aborted, true);
    assert.equal(editor.waveformOverviewAbort.signal.aborted, false);
    assert.equal(editor.overviewPeaks, overview);
    release(); await pending;
    assert.equal(editor.peaks, oldPeaks); assert.notEqual(editor.waveformFailed, true);
    clearTimeout(editor.waveformTimer);
});

test("waveform failure is visible independently of transport and never disables preview", async () => {
    await flush();
    editor.waveformFailed = true; editor._drawWaveform(); editor.refresh();
    assert.equal(editor.nodes.waveformStatus.hidden, false);
    assert.ok(editor.nodes.waveformStatus.textContent.endsWith("WaveformFailedShort"));
    assert.equal(editor.nodes.preview.disabled, false);
    editor.nodes.preview.click(); await flush();
    assert.equal(calls.filter(call => call[0] === "preview").length, 1);
    editor.overviewPeaks = new Float32Array([.5]); editor._drawWaveform();
    assert.equal(editor.nodes.waveformStatus.hidden, true);
});

test("unchanged refreshes use one lightweight snapshot and cause no DOM mutations", async () => {
    await flush();
    const snapshot = coordinator.diagnostics(); let reads = 0;
    coordinator.playbackStatus = () => { reads++; return snapshot; };
    coordinator.diagnostics = () => { throw Error("A transport refresh must not collect full diagnostics"); };
    editor.refresh(); reads = 0;
    const observer = new dom.window.MutationObserver(() => {});
    observer.observe(editor.root, { subtree: true, attributes: true, childList: true, characterData: true });
    for (let i = 0; i < 50; i++) editor.refresh();
    assert.equal(reads, 50);
    assert.equal(observer.takeRecords().length, 0);
    observer.disconnect();
});

const wheel = (deltaY, options = {}) => {
    editor.nodes.timeline.getBoundingClientRect = () => ({ left: 100, width: 600 });
    const event = new dom.window.WheelEvent("wheel", { bubbles: true, cancelable: true,
        clientX: 400, deltaY, ...options });
    editor.nodes.timeline.dispatchEvent(event);
    return event;
};

test("timeline clicks seek only the local preview at the zoomed source time without editing markers", async () => {
    await flush();
    const click = (options = {}, target = editor.nodes.track) => target.dispatchEvent(new dom.window.MouseEvent("click",
        { bubbles: true, cancelable: true, clientX: 400, ...options }));
    editor.nodes.timeline.getBoundingClientRect = () => ({ left: 100, width: 600 });
    click(); await flush(); assert.deepEqual(calls, []);
    editor.nodes.preview.click(); await flush();
    wheel(-500, { ctrlKey: true });
    const before = structuredClone(editor.clip.settings), values = [...editor.nodes.fields.values()].map(n => n.value), view = editor._viewport();
    click({ clientX: 250 }); await flush();
    const request = calls.find(c => c[0] === "update-preview");
    assert.ok(request); assert.equal(request[1], sound.uuid); assert.deepEqual(request[2], before);
    assert.equal(request[3].positionSec, view.start + view.span * .25);
    assert.equal(request[3].owner, editor.previewOwner);
    assert.equal(editor.dirty, false); assert.deepEqual(editor.clip.settings, before);
    assert.deepEqual([...editor.nodes.fields.values()].map(n => n.value), values);
    const count = calls.length;
    click({ button: 2 }); click({ ctrlKey: true }); click({ shiftKey: true }); click({}, editor.nodes.handles.get("startSec"));
    await flush(); assert.equal(calls.length, count);
    const oldTrack = editor.nodes.track, replacement = makeForm(); editor.root.remove(); editor.mount(replacement);
    click({}, oldTrack); await flush(); assert.equal(calls.length, count);
});

test("timeline seeking refuses an unsaved source change and an invalid clip draft", async () => {
    await flush(); editor.nodes.preview.click(); await flush();
    editor.nodes.timeline.getBoundingClientRect = () => ({ left: 100, width: 600 });
    const click = () => editor.nodes.track.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, clientX: 300 }));
    form.querySelector('[name="path"]').value = "unsaved.wav"; click(); await flush();
    assert.equal(calls.some(c => c[0] === "update-preview"), false);
    assert.ok(editor.nodes.message.textContent.includes("SaveSourceFirst"));
    form.querySelector('[name="path"]').value = sound.path; edit("startSec", "unfinished"); click(); await flush();
    assert.equal(calls.some(c => c[0] === "update-preview"), false);
    assert.equal(editor.nodes.message.hidden, false);
});

test("Ctrl-wheel zooms around the pointer without changing exact times, drafts, preview or native saves", async () => {
    await flush();
    const settings = structuredClone(editor.clip.settings);
    const values = [...editor.nodes.fields.values()].map(input => input.value);
    const duration = editor.clip.durationSec;
    assert.equal(wheel(-300).defaultPrevented, false);
    assert.equal(editor._viewport().span, duration);
    assert.equal(wheel(-300, { ctrlKey: true, clientX: 250 }).defaultPrevented, true);
    const view = editor._viewport();
    assert.ok(view.span < duration);
    assert.ok(Math.abs(view.start + view.span * .25 - duration * .25) < 1e-12);
    assert.deepEqual(editor.clip.settings, settings); assert.deepEqual(editor._settings(), settings);
    assert.deepEqual([...editor.nodes.fields.values()].map(input => input.value), values);
    assert.equal(editor.dirty, false);
    assert.equal(editor.nodes.marks.get("startSec").style.left, "0%");
    assert.equal(editor.nodes.marks.get("startSec").dataset.offscreen, "left");
    assert.ok(editor.nodes.handles.get("startSec").title.includes(formatAudioTime(settings.startSec)));
    for (let i = 0; i < 5; i++) editor.refresh();
    await submit();
    assert.deepEqual(calls.map(call => call[0]), ["native-save"]);
    assert.equal(flags, null);
    wheel(10000, { ctrlKey: true }); wheel(10000, { ctrlKey: true });
    assert.equal(editor._viewport().span, duration);
    assert.equal(Number(editor.nodes.handles.get("startSec").value), settings.startSec);
});

test("zoom clips A/B and trim handles at both edges and only manual edits change their stored times", async () => {
    await flush();
    wheel(-500, { ctrlKey: true });
    const view = editor._viewport(), old = structuredClone(editor.clip.settings);
    assert.equal(editor.nodes.marks.get("startSec").style.left, "0%");
    assert.equal(editor.nodes.marks.get("loopStartSec").style.left, "0%");
    assert.equal(editor.nodes.marks.get("loopEndSec").style.left, "0%");
    assert.equal(editor.nodes.marks.get("endSec").style.left, "50%");
    // A text edit remains an absolute source time even when it is outside the viewport.
    edit("endSec", "23");
    assert.equal(editor.nodes.marks.get("endSec").style.left, "100%");
    assert.equal(editor._settings().endSec, 23);
    // Move B manually into the visible interval; its prior offscreen value is replaced.
    const h = editor.nodes.handles.get("loopEndSec");
    h.value = String(view.start + 1); h.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    assert.equal(editor._settings().loopEndSec, view.start + 1);
    assert.equal(editor._settings().loopStartSec, old.loopStartSec);
    assert.equal(editor._settings().startSec, old.startSec);
    const replacement = makeForm(); editor.root.remove(); editor.mount(replacement);
    assert.deepEqual(editor._viewport(), view);
    await submit(); assert.equal(flags.startSec, old.startSec); assert.equal(flags.endSec, 23);
});

test("Shift-wheel pans only a zoomed timeline, bounds zoom and preserves an invalid text draft", async () => {
    await flush();
    assert.equal(wheel(100, { shiftKey: true }).defaultPrevented, false);
    edit("startSec", "unfinished");
    wheel(-1000, { ctrlKey: true, deltaMode: 1 });
    const span = editor._viewport().span;
    const anchor = editor._viewport().start;
    wheel(100, { shiftKey: true }); assert.ok(editor._viewport().start > anchor);
    assert.equal(editor._viewport().span, span);
    for (let i = 0; i < 10; i++) wheel(-1000, { ctrlKey: true });
    assert.equal(editor._viewport().span, .1);
    wheel(100000, { shiftKey: true });
    assert.equal(editor._viewport().end, editor.clip.durationSec);
    assert.equal(field("startSec").value, "unfinished");
    assert.equal(editor.nodes.message.hidden, false);
});

test("zoom requests detailed peaks only for the visible PCM and ticks do not reanalyse it", async () => {
    await flush();
    const samples = new Float32Array(24000); samples[12000] = .75;
    const buffer = { length: samples.length, numberOfChannels: 1, getChannelData: () => samples };
    let reads = 0; coordinator.waveformSource = () => { reads++; return buffer; };
    await editor._loadWaveform(); const overview = editor.peaks;
    wheel(-500, { ctrlKey: true });
    assert.notEqual(editor.nodes.waveform.getAttribute("viewBox"), "0 0 1024 32");
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.notEqual(editor.peaks, overview);
    const view = editor._viewport();
    assert.ok(Math.abs(editor.waveformStartSec - view.start) < .0011);
    assert.ok(Math.abs(editor.waveformEndSec - view.end) < .0011);
    assert.equal(Math.max(...editor.peaks), .75);
    const path = editor.nodes.wavePath.getAttribute("d"), count = reads;
    editor.refresh(); editor.refresh();
    assert.equal(reads, count); assert.equal(editor.nodes.wavePath.getAttribute("d"), path);
});

test("zoom during preview keeps the current voice and attached offscreen markers move together only on input", async () => {
    await flush();
    coordinator.clipSettings = async () => ({ durationSec: 24, settings: normalizeClipSettings({}, 24) });
    await editor.load();
    editor.nodes.preview.click(); await flush();
    wheel(-500, { ctrlKey: true });
    const before = editor._settings();
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.deepEqual(editor._settings(), before);
    assert.equal(calls.filter(call => call[0] === "preview").length, 1);
    assert.equal(calls.filter(call => call[0] === "update-preview").length, 0);
    const h = editor.nodes.handles.get("startSec"), target = editor._viewport().start + .5;
    h.value = String(target); h.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    assert.equal(editor._settings().startSec, target); assert.equal(editor._settings().loopStartSec, target);
    assert.equal(editor._settings().endSec, 24); assert.equal(editor._settings().loopEndSec, 24);
});

test("zoom-out retains a decoded waveform after preview releases its source buffer", async () => {
    await flush();
    const samples = new Float32Array(24000); samples[12000] = .75;
    const buffer = { length: samples.length, numberOfChannels: 1, getChannelData: () => samples };
    coordinator.waveformSource = () => buffer;
    await editor._loadWaveform();
    wheel(-500, { ctrlKey: true });
    await new Promise(resolve => setTimeout(resolve, 100));
    coordinator.waveformSource = () => null;
    wheel(500, { ctrlKey: true });
    assert.equal(editor.nodes.waveform.style.display, "");
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(editor.nodes.waveform.style.display, "");
    assert.ok(editor.nodes.wavePath.getAttribute("d").length > 1000);
    assert.ok(!/NaN|Infinity/.test(editor.nodes.waveform.getAttribute("viewBox")));
    // Simulate collection of the weakly referenced PCM: the overview must remain usable.
    editor.waveformBuffer = null;
    wheel(-500, { ctrlKey: true });
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(editor.nodes.waveform.style.display, "");
    assert.ok(editor.nodes.wavePath.getAttribute("d").length > 1000);
    assert.equal(calls.some(call => ["prepare", "preview", "update-preview"].includes(call[0])), false);
});

test("zoom before the initial analysis finishes still retains a full overview", async () => {
    await flush();
    const samples = new Float32Array(24000); samples[500] = .75;
    coordinator.waveformSource = () => ({ length: samples.length, numberOfChannels: 1, getChannelData: () => samples });
    const pending = editor._loadWaveform();
    wheel(-500, { ctrlKey: true });
    await pending;
    assert.ok(editor.overviewPeaks?.length);
    assert.equal(editor.nodes.waveform.style.display, "");
    assert.ok(editor.nodes.track.title.endsWith(".Waveform"));
    assert.ok(editor.nodes.wavePath.getAttribute("d").length > 1000);
});

test("closing an editor also cancels the local preview while its preparation is pending", async () => {
    await flush();
    let finish, options;
    coordinator.preview = async (_uuid, _settings, ownership) => { options = ownership; await new Promise(resolve => { finish = resolve; }); };
    let ended;
    coordinator.endPreview = async ownership => { ended = ownership; };
    editor.root.querySelector('[data-at-clip-action="preview"]').click(); await flush();
    assert.equal(editor.busy, true); assert.equal(editor.previewing, false);
    editor.destroy(); await flush();
    assert.equal(ended.owner, options.owner);
    finish(); await flush();
    assert.equal(editor.root, null);
});

test("compact editor keeps hints in tooltips, errors visible and transition drafts on remount", async () => {
    await flush();
    const message = editor.root.querySelector('[data-at-clip="message"]');
    assert.equal(message.hidden, true);
    assert.equal(editor.root.querySelectorAll("p:not([hidden])").length, 0);
    assert.ok(field("startSec").title.includes("TimeInputHint"));
    edit("crossfadeSec", "3500");
    const tick = editor.root.querySelector(".at-clip-ticks > span");
    editor.refresh(); editor.refresh();
    assert.equal(editor.root.querySelector(".at-clip-ticks > span"), tick);
    edit("loopStartSec", "0:20");
    assert.equal(message.hidden, false); assert.equal(message.classList.contains("at-player-error"), true);
    edit("loopStartSec", "0:03"); assert.equal(message.hidden, true);
    const replacement = makeForm(); editor.root.remove(); editor.mount(replacement);
    assert.equal(field("crossfadeSec").value, "3500");
    assert.ok(editor.root.querySelector(".at-clip-ticks > span"));
});

test("native sheet owns all clip fields, milliseconds and clock edits stay local until native Save", async () => {
    await flush();
    const nativeVolume = form.querySelector('[name="volume"]');
    assert.equal(editor.root.parentElement, form); assert.equal(editor.root.previousElementSibling.querySelector("select").name, "channel");
    edit("crossfadeSec", "1500"); edit("startSec", "0:02"); edit("loopStartSec", "0:04");
    assert.equal(flags, null); assert.deepEqual(calls, []);
    const input = field("crossfadeSec"); input.focus(); editor.refresh(); editor.refresh();
    assert.equal(field("crossfadeSec"), input); assert.equal(document.activeElement, input); assert.equal(input.value, "1500");
    await submit();
    assert.equal(flags.crossfadeSec, 1.5); assert.equal(flags.startSec, 2); assert.equal(flags.loopStartSec, 4);
    assert.deepEqual(calls.map(c => c[0]), ["end-preview", "prepare", "native-save"]);
    assert.equal(calls[2][1].name, "New native name"); assert.equal(calls[2][1].volume, .7);
    assert.equal(form.querySelector('[name="volume"]'), nativeVolume);
});

test("native name-only saves neither prepare nor restart the managed clip", async () => {
    await flush(); await submit();
    assert.deepEqual(calls.map(c => c[0]), ["native-save"]); assert.equal(flags, null);
});

test("trimming a default non-loop range moves its A/B edges so S/E can be edited directly", async () => {
    await flush();
    coordinator.clipSettings = async () => ({ durationSec: 24, settings: normalizeClipSettings({}, 24) });
    await editor.load();
    edit("startSec", "0:10"); edit("endSec", "0:14");
    const s = editor._settings();
    assert.equal(s.startSec, 10); assert.equal(s.loopStartSec, 10);
    assert.equal(s.endSec, 14); assert.equal(s.loopEndSec, 14);
    assert.equal(field("loopFadeSec").hasAttribute("max"), false);
});

test("first edits and preview retain exact decoded boundaries when the displayed duration rounds up", async () => {
    await flush();
    const durationSec = 159.24979591836734;
    coordinator.clipSettings = async () => ({ durationSec, settings: normalizeClipSettings({}, durationSec) });
    await editor.load();
    assert.equal(field("endSec").value, "2:39.250");
    assert.equal(field("loopEndSec").value, "2:39.250");
    assert.doesNotThrow(() => editor._settings());
    assert.equal(editor._settings().endSec, durationSec);
    assert.equal(editor._settings().loopEndSec, durationSec);
    for (const [key, value] of [["loopStartSec", 15], ["loopEndSec", 120], ["startSec", 10], ["endSec", 130]]) {
        const handle = editor.nodes.handles.get(key);
        handle.value = String(value); handle.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
        assert.equal(editor._settings()[key], value);
        assert.equal(Number(handle.value), value, `${key} must move on its first edit`);
        assert.equal(editor.nodes.message.hidden, true);
    }
    editor.root.querySelector('[data-at-clip-action="preview"]').click(); await flush();
    assert.equal(preview, true); assert.equal(calls.filter(call => call[0] === "preview").length, 1);
});

for (const loopEnabled of [false, true]) test(`trim edges reattach on contact and carry A/B with loop=${loopEnabled}`, async () => {
    await flush();
    edit("loopEnabled", loopEnabled);
    const drag = (key, value) => {
        const handle = editor.nodes.handles.get(key);
        handle.value = String(value); handle.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
        assert.equal(editor.nodes.message.hidden, true);
        assert.equal(Number(handle.value), value);
        assert.equal(parseAudioTime(field(key).value), value);
    };
    // Detached A/B are caught even when a pointer event jumps past the contact point.
    drag("startSec", 4); assert.equal(editor._settings().loopStartSec, 4);
    drag("startSec", 2); assert.equal(editor._settings().loopStartSec, 2);
    drag("loopStartSec", 3);
    drag("startSec", 3); drag("startSec", 4); assert.equal(editor._settings().loopStartSec, 4);
    drag("endSec", 6); assert.equal(editor._settings().loopEndSec, 6);
    drag("endSec", 10); assert.equal(editor._settings().loopEndSec, 10);
    drag("loopEndSec", 8);
    drag("endSec", 8); drag("endSec", 7); assert.equal(editor._settings().loopEndSec, 7);
    // Shrinking the loop carries the seam down to its new valid maximum.
    drag("startSec", 6); assert.equal(editor._settings().loopFadeSec, .5);
    drag("startSec", 5); assert.equal(editor._settings().loopFadeSec, .5);
    await submit(); assert.equal(flags.loopStartSec, 5); assert.equal(flags.loopEndSec, 7);
});

test("native ranges stop before an empty loop and text edits use the same contact rules", async () => {
    await flush();
    edit("startSec", "4"); edit("endSec", "6");
    assert.equal(editor._settings().loopStartSec, 4); assert.equal(editor._settings().loopEndSec, 6);
    for (const [key, value] of [["startSec", 24], ["loopStartSec", 24], ["loopEndSec", 0], ["endSec", 0]]) {
        const handle = editor.nodes.handles.get(key);
        handle.value = String(value); handle.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
        assert.equal(editor.nodes.message.hidden, true, key);
        assert.doesNotThrow(() => editor._settings());
    }
    edit("loopFadeSec", "60000"); assert.equal(editor.nodes.message.hidden, false);
});

test("opening and saving submillisecond boundaries does not quantize the native clip or reject a valid seam", async () => {
    await flush();
    const durationSec = 3.000631292517007;
    const settings = normalizeClipSettings({ startSec: .0004, endSec: durationSec, loopEnabled: true,
        loopStartSec: .0004, loopEndSec: durationSec, loopFadeSec: (durationSec - .0004) / 2 }, durationSec);
    coordinator.clipSettings = async (_uuid, input) => ({ durationSec, settings: normalizeClipSettings(input ?? settings, durationSec) });
    await editor.load();
    assert.deepEqual(editor._settings(), settings);
    edit("crossfadeSec", "1500"); await submit();
    assert.equal(flags.startSec, settings.startSec); assert.equal(flags.loopStartSec, settings.loopStartSec);
    assert.equal(flags.endSec, durationSec); assert.equal(flags.loopEndSec, durationSec);
});

test("invalid boundaries and preparation errors prevent all native form writes", async () => {
    await flush(); edit("loopStartSec", "0:09");
    await assert.rejects(submit(), /ErrorBounds/);
    assert.equal(calls.some(c => c[0] === "native-save"), false); assert.equal(flags, null);
    edit("loopStartSec", "0:03");
    coordinator.clipSettings = async () => { throw Error("A–B requires buffered audio; streaming is not converted"); };
    await assert.rejects(submit(), /ErrorStreamLoop/);
    assert.equal(calls.some(c => c[0] === "native-save"), false);
    assert.equal(editor.root.querySelector('[data-at-clip="message"]').textContent.includes("AUDIO_TAGGER.Player.ErrorStreamLoop"), true);
});

test("native write failure preserves stored settings and the editor draft", async () => {
    await flush(); edit("crossfadeSec", "1200");
    editor.originalHandler = async () => { throw Error("Native write failed"); };
    await assert.rejects(submit(), /AUDIO_TAGGER.Player.Error/);
    assert.equal(flags, null); assert.equal(editor.dirty, true);
});


test("timeline handles, current-position marks and fade bands are relative to S and E", async () => {
    await flush();
    const handle = editor.root.querySelector('[data-at-clip-handle="startSec"]');
    handle.value = "2"; handle.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    assert.equal(field("startSec").value, "0:02.000");
    editor.root.querySelector('[data-at-clip-action="mark:loopStartSec"]').click(); await flush();
    assert.equal(field("loopStartSec").value, "0:04.000");
    edit("fadeInSec", "1500"); edit("fadeOutSec", "2000");
    assert.equal(editor.root.querySelector(".at-clip-in").style.left, `${2 / 24 * 100}%`);
    assert.equal(editor.root.querySelector(".at-clip-out").style.left, `${10 / 24 * 100}%`);
    assert.equal(editor.root.querySelector(".at-clip-out").style.width, `${2 / 24 * 100}%`);
    assert.equal(editor.root.querySelector(".at-clip-cross-in").style.left, `${2 / 24 * 100}%`);
    assert.equal(editor.root.querySelector(".at-clip-cross-out").style.left, `${11.8 / 24 * 100}%`);
});

test("invalid raw drafts survive native part rerenders and handlers are restored on close", async () => {
    await flush(); edit("startSec", "bad time");
    const replacement = makeForm(); editor.mount(replacement); form = replacement;
    assert.equal(field("startSec").value, "bad time");
    assert.equal(form.querySelectorAll(".at-clip-editor").length, 1);
    await assert.rejects(submit(), /ErrorTime/);
    editor.destroy(); assert.equal(app.options.form.handler, nativeHandler); assert.equal(form.querySelector(".at-clip-editor"), null);
});

test("preview requires an explicit local action; closing releases preparation", async () => {
    await flush(); assert.deepEqual(calls, []);
    editor.root.querySelector('[data-at-clip-action="preview"]').click(); await flush();
    assert.equal(preview, true); assert.equal(calls[0][0], "preview");
    editor.destroy(); await flush();
    assert.equal(preview, false); assert.ok(calls.some(c => c[0] === "release-editor"));
});

test("changing source saves natively without applying an old range draft to a new file", async () => {
    await flush(); edit("crossfadeSec", "1000"); form.querySelector('[name="path"]').value = "different.wav";
    flags = structuredClone(coordinator.clip.settings);
    await submit();
    assert.deepEqual(calls.map(c => c[0]), ["native-save"]);
    assert.equal(calls[0][1]["flags.audio-tagger.-=playbackClip"], null);
    assert.equal(calls[0][1]["flags.audio-tagger.playbackClip"], undefined);
});

test("disabled and unsaved sheets explain availability without loading audio or intercepting native saves", async () => {
    await flush(); editor.destroy(); await flush(); calls.length = 0;
    coordinator.isEnabled = false; editor = new ClipSettingsEditor(coordinator, app); editor.mount(form);
    assert.equal(field("startSec").disabled, true);
    assert.ok(editor.root.querySelector('[data-at-clip="message"]').textContent.includes("SheetEnableHint"));
    await submit(); assert.deepEqual(calls.map(c => c[0]), ["native-save"]);
});

test("revoked GM permission cannot save a stale advanced draft", async () => {
    await flush(); edit("crossfadeSec", "1800"); game.user.isGM = false;
    await assert.rejects(submit(), /ErrorPermission/); assert.equal(calls.length, 0);
});
