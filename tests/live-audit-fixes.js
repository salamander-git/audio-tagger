/** Native DialogV2 + PlaylistSoundConfig verification; fixture writes remain in memory. */
export async function run({ TagEditor, PaletteEditor, SmartPlaylist, Editor, TagManager,
    normalizeClipSettings, verifyClipClock, ClipVoice, buildLoopBuffer, validateClipForBuffer, css, translations }) {
    await globalThis.__atAuditQA?.cleanup?.();
    TagManager.saves = 0; TagManager.tags = {}; TagManager.failNext = false;
    const report = { version: "1.6.16", foundry: game.version, checks: [], errors: [], widths: [] };
    const output = document.createElement("pre"); output.id = "at-audit-result"; output.hidden = true;
    document.body.append(output);
    const publish = () => { output.textContent = JSON.stringify(report); };
    const check = (name, value, details) => {
        report.checks.push({ name, passed: !!value, details });
        publish();
        if (!value) throw Error(name);
    };
    const wait = async predicate => {
        for (let i = 0; i < 200; i++) { if (predicate()) return; await new Promise(resolve => setTimeout(resolve, 20)); }
        throw Error("Native QA wait timed out");
    };
    const frame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const settled = async promise => {
        let timer;
        try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(Error("Native dialog result timed out")), 5000); })]); }
        finally { clearTimeout(timer); }
    };
    const originalTranslations = game.i18n.translations.AUDIO_TAGGER;
    game.i18n.translations.AUDIO_TAGGER = translations;
    const style = document.createElement("style"); style.id = "at-audit-candidate-style"; style.textContent = css; document.head.append(style);
    const owned = new Set(); let editor;
    const saved = JSON.stringify(game.playlists.contents.map(playlist => playlist.toObject()));
    const cleanup = async () => {
        editor?.destroy();
        for (const app of owned) await app.close();
        style.remove(); document.getElementById("at-audit-result")?.remove();
        document.getElementById("at-fractional-loop-probe")?.remove();
        if (originalTranslations === undefined) delete game.i18n.translations.AUDIO_TAGGER;
        else game.i18n.translations.AUDIO_TAGGER = originalTranslations;
        if (state.originalBodyClass) document.body.className = state.originalBodyClass;
        delete globalThis.__atAuditQA;
    };
    const state = globalThis.__atAuditQA = { cleanup, report, TagEditor, PaletteEditor, owned };
    const findDialog = selector => [...foundry.applications.api.DialogV2.instances()].find(app => app.rendered && app.element?.isConnected && app.element.querySelector(selector));
    try {
        let resolved = false;
        const pending = TagEditor.open().then(value => { resolved = true; return value; });
        await wait(() => findDialog("#tagName"));
        let dialog = findDialog("#tagName"); owned.add(dialog);
        dialog.element.querySelector('[data-action="save"]').click(); await frame();
        check("Empty tag stays open and editable", dialog.rendered && !resolved);
        dialog.element.querySelector("#tagName").value = "Ночной лес";
        TagManager.failNext = true;
        dialog.element.querySelector('[data-action="save"]').click(); await frame();
        check("Save failure keeps tag draft", dialog.rendered && !resolved && dialog.element.querySelector("#tagName").value === "Ночной лес");
        dialog.element.querySelector('[data-action="save"]').click();
        const tag = await settled(pending);
        check("Successful tag save settles once", tag.name === "Ночной лес" && TagManager.saves === 1);
        await wait(() => !dialog.rendered);
        const dismissed = TagEditor.open(); await wait(() => findDialog("#tagName"));
        dialog = findDialog("#tagName"); owned.add(dialog);
        dialog.element.querySelector('[data-action="close"]').click();
        check("Native tag header close settles promise", await settled(dismissed) === null);
        const paletteResult = PaletteEditor.open(); await wait(() => findDialog("#paletteList"));
        dialog = findDialog("#paletteList"); owned.add(dialog);
        dialog.element.querySelector('[data-action="close"]').click();
        check("Native palette header close settles promise", await settled(paletteResult) === null);
        const hostileId = 'qa"><img data-audit-injected="true"><span data-x="';
        TagManager.tags = { [hostileId]: { uuid: hostileId, name: "Безопасный импорт", backgroundColor: "#376E94", textColor: "#FFFFFF" } };
        const container = document.createElement("div"); container.innerHTML = SmartPlaylist._buildSectionHTML(new Set([hostileId]));
        check("Imported ID remains a literal attribute", !container.querySelector("img") && container.querySelector(".at-smart-tag").dataset.uuid === hostileId);
        check("Smart tag has native keyboard and pressed semantics", container.querySelector("button.at-smart-tag")?.getAttribute("aria-pressed") === "true");

        report.audio = await verifyClipClock({ ClipVoice, buildLoopBuffer, validateClipForBuffer, normalizeClipSettings });
        check("Native offline audio: all sample rates and loop modes", report.audio.passed, { checks: report.audio.checks });

        const playlist = new CONFIG.Playlist.documentClass({ _id: foundry.utils.randomID(), name: "Audio Tagger QA", sounds: [
            { _id: foundry.utils.randomID(), name: "Проверка редактора · 1.6.16", path: "audio/qa-in-memory.wav" }
        ] });
        const sound = playlist.sounds.contents[0], sheet = sound.sheet; owned.add(sheet);
        const pcm = new AudioBuffer({ length: 8000 * 89, sampleRate: 8000, numberOfChannels: 1 });
        const samples = pcm.getChannelData(0);
        for (let i = 0; i < samples.length; i++) samples[i] = Math.sin(i * .17) * (.12 + .65 * Math.abs(Math.sin(i / 29000)));
        let preview = false, position = 7;
        const coordinator = { isEnabled: true, supportsClips: true, state: null,
            waveformSource: () => pcm, clipSettings: async () => ({ durationSec: 89, settings: normalizeClipSettings({ startSec: 7, endSec: 80, loopStartSec: 14, loopEndSec: 69, loopEnabled: true, loopFadeSec: 2, crossfadeSec: 5 }, 89) }),
            playbackStatus: () => ({ player: { preview, sourcePositions: [position] } }),
            diagnostics() { return this.playbackStatus(); },
            preview: async () => { preview = true; }, endPreview: async () => { preview = false; },
            updatePreview: async (_uuid, _settings, options) => { if (Number.isFinite(options?.positionSec)) position = options.positionSec; },
            ownsPreview: () => preview, releaseEditorPreparation: async () => {} };
        editor = state.editor = new Editor(coordinator, sheet); state.sheet = sheet;
        await sheet.render({ force: true }); editor.mount(sheet.element);
        await wait(() => editor.peaks?.length); await frame();
        for (const width of [520, 620, 800]) {
            sheet.setPosition({ width }); await frame();
            const geometry = [...editor.root.querySelectorAll(".at-clip-row")].map(row => [...row.querySelectorAll(".at-clip-fields > label")].map(label => {
                const rect = label.getBoundingClientRect(), input = label.querySelector("input").getBoundingClientRect();
                return { left: rect.left, width: rect.width, inputLeft: input.left, inputWidth: input.width };
            }));
            const aligned = geometry.length === 4 && geometry.every(row => row.length === 2 && row.every((cell, i) => Math.abs(cell.left - geometry[0][i].left) < .5 && Math.abs(cell.inputLeft - geometry[0][i].inputLeft) < .5 && cell.inputWidth > 20));
            report.widths.push({ width, aligned, geometry }); check(`Native sheet aligned at ${width}px`, aligned);
        }
        sheet.setPosition({ width: 620, left: 260, top: 70 }); await frame();
        check("Waveform path visible", editor.nodes.wavePath.getAttribute("d")?.length > 100 && getComputedStyle(editor.nodes.waveform).display !== "none");
        const before = JSON.stringify(editor.clip.settings), rect = editor.nodes.timeline.getBoundingClientRect();
        editor.nodes.timeline.dispatchEvent(new WheelEvent("wheel", { ctrlKey: true, deltaY: -700, clientX: rect.left + rect.width / 2, bubbles: true, cancelable: true }));
        await frame();
        check("Zoom preserves assigned time values", JSON.stringify(editor.clip.settings) === before && editor._viewport().span < 89);
        editor.nodes.timeline.dispatchEvent(new WheelEvent("wheel", { ctrlKey: true, deltaY: 2000, clientX: rect.left + rect.width / 2, bubbles: true, cancelable: true }));
        await wait(() => editor._viewport().span === 89); await frame();
        check("Zoom out retains waveform", editor.nodes.wavePath.getAttribute("d")?.length > 100 && getComputedStyle(editor.nodes.waveform).display !== "none");
        check("Saved playlists unchanged", JSON.stringify(game.playlists.contents.map(playlist => playlist.toObject())) === saved);
    } catch (error) { report.errors.push(String(error)); }
    report.passed = !report.errors.length && report.checks.every(item => item.passed);
    publish();
    return report;
}
