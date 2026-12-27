/** Candidate TagManager gets isolated in-memory settings; the editor uses native DialogV2. */
import { readFile, writeFile } from "node:fs/promises";
import { resolve, dirname } from "node:path";
const url = text => "data:text/javascript;base64," + Buffer.from(text).toString("base64");
const env = url(`const values = new Map(), definitions = new Map();
export const game = {user:{isGM:true},i18n:globalThis.game.i18n,settings:{
register(module,key,config){definitions.set(key,config);values.set(key,structuredClone(config.default));},registerMenu(){},
get(module,key){return values.get(key);},async set(module,key,value){values.set(key,structuredClone(value));definitions.get(key)?.onChange?.(value);return value;}}};
export const Hooks={callAll(){}};`);
const cache = new Map();
async function bundle(file) {
    file = resolve(file);
    if (cache.has(file)) return cache.get(file);
    let text = await readFile(file, "utf8");
    for (const match of [...text.matchAll(/(?:from\s*|import\s*\()(["'])(\.[^"']+)\1/g)]) {
        text = text.replaceAll(match[1] + match[2] + match[1], JSON.stringify(await bundle(resolve(dirname(file), match[2]))));
    }
    if (file.startsWith(resolve("scripts/core"))) text = `import {game,Hooks} from ${JSON.stringify(env)};\n` + text;
    const result = url(text); cache.set(file, result); return result;
}
const manager = await bundle("scripts/core/TagManager.js");
const editor = await bundle("scripts/ui/TagEditorDialog.js");
const qa = url(await readFile("tests/live-palette-placements.js", "utf8"));
await writeFile("dist/palette-placements-macro.js", `const {TagManager}=await import(${JSON.stringify(manager)});\nconst {TagEditorDialog}=await import(${JSON.stringify(editor)});\nconst qa=await import(${JSON.stringify(qa)});\nawait qa.run(TagManager,TagEditorDialog);`);
console.log("Prepared isolated native palette QA");
