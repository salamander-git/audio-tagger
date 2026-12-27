/** Native read-only document checks. Only the disposable QA macro is persisted by the caller. */
export async function run(Compat, Player) {
    const report = { foundry: game.version, sessionDeclaredVersion: game.modules.get("audio-tagger").version,
        installedManifestVersion: (await (await fetch("/modules/audio-tagger/module.json")).json()).version,
        candidateVersion: "1.7.0", checks: [], errors: [], testedTags: 0, testedDocuments: 0 };
    const check = (name, condition, details) => { report.checks.push({ name, passed: !!condition, details }); if (!condition) throw Error(name); };
    const documents = game.playlists.contents.flatMap(playlist => playlist.sounds.contents);
    const snapshot = JSON.stringify(documents.map(doc => doc.toObject()));
    try {
        check("native AudioHelper and Sound public APIs are available", typeof game.audio.create === "function"
            && typeof foundry.audio.Sound.prototype.load === "function" && "failed" in foundry.audio.Sound.prototype);
        const Directory = foundry.applications.sidebar.tabs.PlaylistDirectory;
        check("native directory search integration points are available", ["_onSearchFilter", "_matchSearchEntries"]
            .every(method => typeof Directory.prototype[method] === "function"));
        check("native documents are available", documents.length > 0);
        for (const doc of documents.slice(0, 10)) {
            const original = doc.toObject(), data = Compat.playlistSoundData(doc);
            const copy = new doc.constructor(foundry.utils.deepClone(data), { parent: doc.parent });
            const details = { valid: !copy.invalid, newIdentity: copy.id !== doc.id,
                notPersisted: doc.parent.sounds.get(copy.id) !== copy,
                stateRemoved: !["_id", "_stats", "sort", "playing", "pausedTime"].some(key => key in data),
                channelRetained: data.channel === original.channel, flagsRetained: JSON.stringify(data.flags) === JSON.stringify(original.flags),
                publicLoader: typeof doc.load === "function" };
            check(`native document ${++report.testedDocuments}: serialization and schema round-trip`, Object.values(details).every(Boolean), details);
        }
        const { AudioPlaybackManager: Previous } = await import("/modules/audio-tagger/scripts/features/AudioPlaybackManager.js");
        const { TagManager } = await import("/modules/audio-tagger/scripts/core/TagManager.js");
        let chosen;
        Player.playSound = async doc => { chosen = doc; };
        for (const tag of TagManager.getSortedTags().slice(0, 25)) {
            const before = Previous.getSoundsMatchingTagHierarchy(tag.uuid);
            const after = Player.getSoundsMatchingTagHierarchy(tag.uuid);
            check(`native tag ${++report.testedTags}: same matches in native order`, JSON.stringify(after.map(doc => doc.uuid)) === JSON.stringify(before.map(doc => doc.uuid)));
            if (!before.length) continue;
            await Player.playByMode(tag.uuid, "first");
            check(`native tag ${report.testedTags}: first selection`, chosen === before[0]);
            await Player.playByMode(tag.uuid, "last");
            check(`native tag ${report.testedTags}: last selection`, chosen === before.at(-1));
        }
    } catch (error) { report.errors.push(error.message); }
    check("saved audio documents are unchanged", JSON.stringify(documents.map(doc => doc.toObject())) === snapshot);
    report.passed = !report.errors.length && report.checks.every(check => check.passed);
    const panel = document.createElement("section"); panel.id = "at-compat-optimization-panel";
    panel.style.cssText = "position:fixed;inset:100px 24px auto auto;width:520px;max-height:75vh;overflow:auto;background:#151b25;color:#ecf1fc;padding:24px;border:1px solid #598987;border-radius:12px;z-index:99999;font:16px system-ui";
    const title = document.createElement("h2"); title.textContent = "Проверка совместимости 1.7.0";
    const outcome = document.createElement("p"); outcome.textContent = `${report.passed ? "Пройдены" : "Ошибка:"} ${report.checks.filter(check => check.passed).length}/${report.checks.length} проверок · Foundry ${report.foundry}`;
    const scope = document.createElement("p"); scope.textContent = `${report.testedDocuments} нативных документов · ${report.testedTags} тегов. Сохранённые данные и общее воспроизведение не изменены.`;
    const details = document.createElement("details"), summary = document.createElement("summary"); summary.textContent = "Подробный отчёт";
    const result = document.createElement("pre"); result.id = "at-compat-optimization-result";
    result.style.cssText = "white-space:pre-wrap;font-size:12px"; result.textContent = JSON.stringify(report, null, 2);
    details.append(summary, result); panel.append(title, outcome, scope, details); document.body.append(panel);
    return report;
}
