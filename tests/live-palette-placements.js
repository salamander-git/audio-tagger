export async function run(TagManager, Editor) {
    const saved = JSON.stringify(game.settings.get("audio-tagger", "tagState"));
    const report = { version: "1.6.21", foundry: game.version, world: game.world.id, checks: [] };
    const output = document.createElement("pre"); output.id = "at-placement-qa"; output.hidden = true; document.body.append(output);
    const publish = () => { output.textContent = JSON.stringify(report); };
    const check = (name, passed) => { report.checks.push({ name, passed: !!passed }); publish(); if (!passed) throw Error(name); };
    const wait = async predicate => {
        for (let i = 0; i < 200; i++) { if (predicate()) return; await new Promise(resolve => setTimeout(resolve, 20)); }
        throw Error("Native editor timeout");
    };
    const owned = new Set();
    const find = () => [...foundry.applications.api.DialogV2.instances()].find(app => app.rendered && app.element?.querySelector('#tagName')?.value === "QA Shared");
    try {
        TagManager.registerSettings();
        await TagManager.createTag({ uuid: "QA.Shared", name: "QA Shared", isFolder: false });
        await TagManager.createTag({ uuid: "QA.Child", name: "QA Child" });
        const copy = await TagManager.transferPalettePlacement({ placementId: "QA.Shared", copy: true });
        const pending = Editor.open(TagManager.getTag("QA.Shared"), copy);
        await wait(find); const dialog = find(); owned.add(dialog);
        check("Native editor shows selected copy as regular tag", !dialog.element.querySelector('#tagIsFolder').checked);
        dialog.element.querySelector('#tagIsFolder').click();
        dialog.element.querySelector('[data-action="save"]').click();
        await pending;
        check("Native save changes only selected placement", TagManager.getPlacement(copy).isFolder && !TagManager.getPlacement("QA.Shared").isFolder);
        await TagManager.transferPalettePlacement({ placementId: "QA.Child", toParent: copy });
        const original = Editor.open(TagManager.getTag("QA.Shared"), "QA.Shared");
        await wait(find); const originalDialog = find(); owned.add(originalDialog);
        check("Opening original still shows folder mode off", !originalDialog.element.querySelector('#tagIsFolder').checked);
        await originalDialog.close(); await original;
        const folder = Editor.open(TagManager.getTag("QA.Shared"), copy);
        await wait(find); const folderDialog = find(); owned.add(folderDialog);
        check("Reopening copy preserves folder mode", folderDialog.element.querySelector('#tagIsFolder').checked);
        check("Folder copy retains its own child", TagManager.getPlacement("QA.Child").parentId === copy);
        await folderDialog.close(); await folder;
        check("World tag settings unchanged by isolated QA", saved === JSON.stringify(game.settings.get("audio-tagger", "tagState")));
        report.passed = true;
    } catch (error) { report.error = error.message; report.passed = false; }
    finally { for (const app of owned) await app.close(); publish(); }
}
