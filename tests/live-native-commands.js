/** Installed integration QA: genuine Playlist methods, with database writes
 * replaced only on these unsaved fixtures. All playback is muted.
 */
await (async () => {
    const report = { version: "1.6.20", foundry: game.version, checks: [], timings: {} };
    const output = document.createElement("pre"); output.id = "at-native-commands"; output.hidden = true; document.body.append(output);
    const before = JSON.stringify(game.playlists.contents.map(p => p.toObject()));
    const fixtures = [];
    const check = (name, passed) => { report.checks.push({ name, passed: !!passed }); output.textContent = JSON.stringify(report); if (!passed) throw Error(name); };
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    const wait = async predicate => { for (let i = 0; i < 400; i++) { if (predicate()) return; await sleep(20); } throw Error("Sound readiness timeout"); };
    const sources = game.playlists.contents.flatMap(p => p.sounds.contents);
    const a = sources.find(s => s.name === "Athenian Fighters"), l = sources.find(s => s.name === "Legends Of Ancient Times");
    const profile = { schemaVersion: 1, startSec: 19, endSec: 23, loopStartSec: 19.5, loopEndSec: 21,
        loopEnabled: true, loopFadeSec: .2, crossfadeSec: .2, fadeInSec: 0, fadeOutSec: 0 };
    const make = mode => {
        const p = new CONFIG.Playlist.documentClass({ _id: foundry.utils.randomID(), name: "Unsaved native QA", mode,
            sounds: [l, a, a].map((source, i) => ({ _id: foundry.utils.randomID(), name: `QA ${i}`, path: source.path,
                volume: 0, repeat: false, sort: i, flags: i ? { "audio-tagger": { playbackClip: profile } } : {} })) });
        p.update = async function (changes) {
            for (const update of changes.sounds ?? []) this.sounds.get(update._id).updateSource(update);
            this.prepareDerivedData();
            await Promise.all(this.sounds.map(s => s.sync()));
            return this;
        };
        fixtures.push(p); return p;
    };
    const cleanup = async () => {
        for (const p of fixtures) {
            await p.stopAll();
            for (const s of p.sounds) { clearTimeout(s._preloadTimer); Hooks.callAll("deletePlaylistSound", s); }
        }
        output.remove(); delete globalThis.__atNativeCommands;
    };
    globalThis.__atNativeCommands = { report, cleanup };
    try {
        check("Requested assets exist", a && l);
        for (const mode of [0, 1, 2, -1]) {
            const p = make(mode), [plain, clip, other] = p.sounds.contents;
            await p.playSound(plain); await wait(() => plain.sound?.playing);
            await p.playSound(clip); await wait(() => clip.sound?.playing); await sleep(250);
            const exclusive = [0, 1].includes(mode);
            check(`Mode ${mode}: plain → clip follows Foundry`, plain.playing === !exclusive && !!plain.sound?.playing === !exclusive && clip.playing && clip.sound.playing);
            await p.playSound(other); await sleep(250);
            check(`Mode ${mode}: clip → clip follows Foundry`, !!clip.sound.playing === !exclusive && other.sound.playing);
            await p.playSound(plain); await wait(() => plain.sound.playing); await sleep(250);
            check(`Mode ${mode}: clip → plain follows Foundry`, !!other.sound.playing === !exclusive && plain.sound.playing);
            const started = performance.now(); await p.stopAll(); report.timings[`stopMode${mode}Ms`] = performance.now() - started;
            check(`Mode ${mode}: Stop All releases all voices`, p.sounds.every(s => !s.playing && !s.sound?.playing));
        }
        const first = make(0), second = make(0);
        await first.playSound(first.sounds.contents[1]); await second.playSound(second.sounds.contents[1]);
        check("Direct play in another playlist preserves the first", first.sounds.contents[1].sound.playing && second.sounds.contents[1].sound.playing);
        await first.stopAll(); await second.stopAll();
        const p = make(0), [, ending, next] = p.sounds.contents;
        ending.updateSource({ flags: { "audio-tagger": { playbackClip: { ...profile, endSec: 19.5,
            loopStartSec: 19, loopEndSec: 19.5, loopEnabled: false, loopFadeSec: 0, crossfadeSec: .1 } } } });
        await p.playSound(ending); await wait(() => next.playing && next.sound?.playing);
        check("Trim end advances through native playlist order", !ending.playing && next.playing);
        await p.stopAll();
        check("Persisted world playlists unchanged", before === JSON.stringify(game.playlists.contents.map(p => p.toObject())));
        report.passed = true;
    } catch (error) { report.error = String(error?.stack ?? error); report.passed = false; }
    for (const p of fixtures) await p.stopAll();
    output.textContent = JSON.stringify(report);
})();
