/** Opt-in native GM visual QA; only the unsaved crossfade draft is enlarged. */
let context;
export async function run({ candidate = false } = {}) {
    const sound = game.playlists.contents.flatMap(p => p.sounds.contents).find(s => s.name === "Fearless Warriors");
    if (!game.user.isGM || !sound) throw Error("Native GM QA source required");
    const saved = JSON.stringify(sound.toObject()), sheet = sound.sheet;
    await sheet.render({ force: true });
    for (let i = 0; i < 400 && !sheet.element?.querySelector(".at-clip-waveform path")?.getAttribute("d"); i++) {
        await new Promise(r => setTimeout(r, 40));
    }
    const root = sheet.element.querySelector(".at-clip-editor"), field = root.querySelector('[data-at-clip-field="crossfadeSec"]');
    field.value = "20000"; field.dispatchEvent(new Event("change", { bubbles: true }));
    const incoming = root.querySelector(".at-clip-cross-in path"), outgoing = root.querySelector(".at-clip-cross-out path");
    const corrected = "M0 0 Q65 0 100 24 L0 24 Z";
    if (candidate) outgoing.setAttribute("d", corrected);
    let comparisons = 0, differences = 0;
    for (const x of [5, 20, 40, 60, 80, 95]) for (const y of [2, 6, 11, 16, 20, 23]) {
        comparisons++;
        if (incoming.isPointInFill(new DOMPoint(x, y)) !== outgoing.isPointInFill(new DOMPoint(100 - x, y))) differences++;
    }
    const bottomFilled = [10, 30, 50, 70, 90].every(x => outgoing.isPointInFill(new DOMPoint(x, 23.9)));
    const report = { foundry: game.version, candidate, installedRuntime: !candidate,
        version: (await (await fetch("/modules/audio-tagger/module.json")).json()).version,
        incoming: incoming.getAttribute("d"), outgoing: outgoing.getAttribute("d"), comparisons, differences, bottomFilled,
        equalBandWidths: Math.abs(root.querySelector(".at-clip-cross-in").getBoundingClientRect().width
            - root.querySelector(".at-clip-cross-out").getBoundingClientRect().width) < .5,
        savedSoundUnchanged: JSON.stringify(sound.toObject()) === saved };
    report.passed = differences === 0 && bottomFilled && report.equalBandWidths && report.savedSoundUnchanged && report.outgoing === corrected;
    context = { sound, saved, sheet, report };
    const output = document.createElement("pre"); output.id = "at-crossfade-fill-report"; output.hidden = true;
    output.textContent = JSON.stringify(report); root.append(output); return report;
}
export async function finish() {
    if (!context) return;
    const { sound, saved, sheet, report } = context;
    await sheet.close(); report.savedSoundUnchanged = JSON.stringify(sound.toObject()) === saved;
    report.passed &&= report.savedSoundUnchanged;
    const output = document.createElement("pre"); output.id = "at-crossfade-fill-cleanup"; output.hidden = true;
    output.textContent = JSON.stringify(report); document.body.append(output); context = null; return report;
}
