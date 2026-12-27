/** Browser QA uses unsaved documents and muted sources; never changes a world playlist. */
export async function run({ NativeClipSound }) {
    await globalThis.__atOwnershipQA?.cleanup();
    const report = { version: "1.6.20", foundry: game.version, world: game.world.id, checks: [], timings: {} };
    const output = document.createElement("pre"); output.id = "at-ownership-report"; output.hidden = true; document.body.append(output);
    const adapters = [];
    const before = JSON.stringify(game.playlists.contents.map(p => p.toObject()));
    const cleanup = async () => { adapters.forEach(a => a.destroy()); output.remove(); delete globalThis.__atOwnershipQA; };
    globalThis.__atOwnershipQA = { cleanup, report };
    const check = (name, passed) => { report.checks.push({ name, passed: !!passed }); output.textContent = JSON.stringify(report); if (!passed) throw Error(name); };
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    const make = (source, settings) => {
        const raw = game.audio.create({ src: source.path, context: source.context, singleton: false });
        const doc = { name: source.name, playing: true, pausedTime: null, repeat: false, volume: 0,
            getFlag: () => settings, parent: { mode: -1, sounds: [] }, _onEnd() { this.ends = (this.ends ?? 0) + 1; } };
        const adapter = new NativeClipSound(doc, raw); doc.sound = adapter.proxy; doc.parent.sounds = [doc];
        adapters.push(adapter); return adapter;
    };
    try {
        const sounds = game.playlists.contents.flatMap(p => p.sounds.contents);
        const athenian = sounds.find(s => s.name === "Athenian Fighters");
        const legends = sounds.find(s => s.name === "Legends Of Ancient Times");
        check("Requested real audio assets exist", athenian?.path && legends?.path);
        const settings = { schemaVersion: 1, startSec: 19, endSec: 23, loopStartSec: 19.5, loopEndSec: 21,
            loopEnabled: true, loopFadeSec: .2, crossfadeSec: .2, fadeInSec: 0, fadeOutSec: 0 };
        const first = make(athenian, settings);
        let started = performance.now(); await first.sync(); report.timings.firstLoadMs = performance.now() - started;
        check("Native source starts at trim S with A–B enabled", first.proxy.playing && Math.abs(first.proxy.currentTime - 19) < .5);
        check("No second native voice", !first.raw.playing && first.voice.sources.size <= 2);
        await wait(2500);
        check("Actual Web Audio passes B and loops within A–B", first.voice.measure().phase === "loop"
            && first.proxy.currentTime >= 19.5 && first.proxy.currentTime < 21);
        const second = make(legends, { ...settings, startSec: 1, endSec: 5, loopStartSec: 1, loopEndSec: 5, loopEnabled: false });
        await second.sync();
        check("Independent clips can coexist", first.proxy.playing && second.proxy.playing);
        first.doc.playing = false; started = performance.now(); await first.sync();
        report.timings.stopMs = performance.now() - started;
        check("Stop disposes only the selected voice immediately", !first.proxy.playing && second.proxy.playing && report.timings.stopMs < 100);
        first.doc.playing = true; started = performance.now(); await first.sync(); report.timings.warmStartMs = performance.now() - started;
        check("Warm restart uses native loader cache without transport lead", first.proxy.playing && report.timings.warmStartMs < 450);
        second.doc.playing = false; await second.sync();
        const ending = make(athenian, { ...settings, startSec: 19, endSec: 19.2,
            loopStartSec: 19, loopEndSec: 19.2, loopEnabled: false, loopFadeSec: 0, crossfadeSec: 0 });
        await ending.sync(); await wait(400);
        check("Trim E triggers native end once", ending.doc.ends === 1);
        for (const adapter of adapters) adapter.destroy();
        check("All owned voices released", adapters.every(a => !a.proxy.playing && a.retiring.size === 0));
        check("World playlists and saved settings unchanged", before === JSON.stringify(game.playlists.contents.map(p => p.toObject())));
        report.passed = true;
    } catch (error) { report.error = String(error?.stack ?? error); report.passed = false; adapters.forEach(a => a.destroy()); }
    output.textContent = JSON.stringify(report);
    return report;
}
