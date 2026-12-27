/** Build an isolated native QA macro. Candidate code runs only in the invoking browser. */
import { readFile, writeFile } from "node:fs/promises";
import { resolve, dirname } from "node:path";

const url = source => "data:text/javascript;base64," + Buffer.from(source).toString("base64");
const fixture = url(`export const TagManager = {
    failNext: false, saves: 0, tags: {}, presets: ["#8A365A", "#376E94", "#547D4B"],
    getColorPresets() { return this.presets; }, getSortedTags() { return Object.values(this.tags); },
    getTags() { return this.tags; }, getTagFolders() { return []; }, getTagParent() { return null; },
    getPalettePlacements() { return {}; },
    areNotificationsEnabled() { return false; }, requestRender() {},
    async savePaletteTag(data) { if(this.failNext) {this.failNext=false;throw Error("Intentional QA persistence failure");}this.saves++;return {...data,uuid:"qa-tag"}; },
    async saveColorPresets(data) {if(this.failNext){this.failNext=false;throw Error("Intentional QA persistence failure");}this.presets=data;return data;}
};`);
const modules = new Map([[resolve("scripts/core/TagManager.js"), fixture],
    [resolve("scripts/features/TagAssignmentManager.js"), url("export const TagAssignmentManager = {};")]]);
async function bundle(file) {
    file = resolve(file);
    if (modules.has(file)) return modules.get(file);
    let source = await readFile(file, "utf8");
    const imports = [...source.matchAll(/(?:from\s*|import\s*\()(["'])(\.[^"']+)\1/g)];
    for (const match of imports) {
        const target = await bundle(resolve(dirname(file), match[2]));
        source = source.replaceAll(match[1] + match[2] + match[1], JSON.stringify(target));
    }
    const result = url(source); modules.set(file, result); return result;
}
const files = ["scripts/ui/TagEditorDialog.js", "scripts/ui/PaletteEditorDialog.js",
    "scripts/features/SmartPlaylistInjector.js", "scripts/ui/ClipSettingsEditor.js",
    "scripts/audio/ClipTimeline.js", "scripts/audio/ClipVoice.js", "tests/live-clip-clock.js"];
const urls = await Promise.all(files.map(bundle));
const qa = url(await readFile("tests/live-audit-fixes.js", "utf8"));
const payload = `const [tag,palette,smart,editor,timeline,voice,clock] = await Promise.all(${JSON.stringify(urls)}.map(value=>import(value)));
const {TagManager}=await import(${JSON.stringify(fixture)});
const qa=await import(${JSON.stringify(qa)});
await qa.run({TagEditor:tag.TagEditorDialog,PaletteEditor:palette.PaletteEditorDialog,SmartPlaylist:smart.SmartPlaylistInjector,Editor:editor.ClipSettingsEditor,TagManager,...timeline,...voice,...clock,css:${JSON.stringify(await readFile("styles/style.css", "utf8"))},translations:${JSON.stringify(JSON.parse(await readFile("lang/ru.json", "utf8")).AUDIO_TAGGER)}});`;
await writeFile("dist/native-audit-fixes-macro.js", payload);
console.log(`Prepared isolated native QA macro: ${Buffer.byteLength(payload)} bytes`);
