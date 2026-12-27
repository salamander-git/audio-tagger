export async function verifyInstalled() {
    const sound = game.playlists.contents.flatMap(p => p.sounds.contents).find(s => s.name === "Fearless Warriors");
    if (!sound) throw Error("Visual QA source missing");
    const before = JSON.stringify(sound.toObject()), sheet = sound.sheet;
    await sheet.render({ force: true });
    for (let i = 0; i < 400 && sheet.element?.querySelector('[data-at-clip-field="startSec"]')?.disabled !== false; i++) {
        await new Promise(r => setTimeout(r, 40));
    }
    const root = sheet.element.querySelector(".at-clip-editor"), rows = [...root.querySelectorAll(".at-clip-row")];
    const report = { foundry: game.version, version: (await (await fetch("/modules/audio-tagger/module.json")).json()).version,
        installedRuntime: true, widths: [] };
    for (const width of [520, 620, 800]) {
        sheet.setPosition({ width }); await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        const geometry = rows.map(row => [...row.querySelectorAll(".at-clip-fields > label")].map(label => {
            const input = label.querySelector("input"), box = label.getBoundingClientRect(), value = input.getBoundingClientRect();
            return { left: box.left, width: box.width, inputLeft: value.left, inputWidth: value.width };
        }));
        const aligned = rows.length === 4 && geometry.every(row => row.length === 2 && row.every((cell, i) =>
            Math.abs(cell.left - geometry[0][i].left) < .5 && Math.abs(cell.width - geometry[0][i].width) < .5
            && Math.abs(cell.inputLeft - geometry[0][i].inputLeft) < .5));
        report.widths.push({ requested: width, actual: sheet.element.getBoundingClientRect().width, aligned, geometry });
    }
    sheet.setPosition({ width: 620 });
    report.rowTitles = rows.map(row => row.querySelector(".at-clip-row-label").textContent);
    report.noDisclosure = !root.querySelector("details, summary");
    report.loopCheckboxInTitle = !!rows[1]?.querySelector('.at-clip-row-label [data-at-clip-field="loopEnabled"]');
    report.valuesUnchanged = JSON.stringify(sound.toObject()) === before;
    report.passed = report.widths.every(w => w.aligned) && report.noDisclosure && report.loopCheckboxInTitle && report.valuesUnchanged
        && report.rowTitles.join("|") === "Обрезка|A–B|Затухание (мс)|Кроссфэйд (мс)";
    const output = document.createElement("pre"); output.id = "at-layout-installed-report"; output.hidden = true;
    output.textContent = JSON.stringify(report); root.append(output);
    return report;
}
