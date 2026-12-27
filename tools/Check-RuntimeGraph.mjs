/** Verify the release's local import graph without starting a Foundry runtime. */
import { readFile, readdir } from "node:fs/promises";
import { resolve, dirname, relative } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), ".."), visited = new Set();
async function visit(file) {
    file = resolve(file);
    if (visited.has(file)) return;
    visited.add(file);
    const source = await readFile(file, "utf8");
    if (/syncPrototype|syncPlaybackState|enableSynchronizedPlayback|syncPolicy|SyncedAudioPlayer|SyncStateStore|game\.socket\b/.test(source)
        || (dirname(file) === resolve(root, "scripts/audio") && /serverTime|startAtServerMs|sessionId|game\.time\b/.test(source))) {
        throw new Error("Obsolete audio synchronization in " + relative(root, file));
    }
    execFileSync(process.execPath, ["--check", file], { stdio: "pipe" });
    for (const match of source.matchAll(/^\s*import\b[^;]*?["']([^"']+)["']\s*;/gm)) {
        if (match[1].startsWith(".")) await visit(resolve(dirname(file), match[1]));
    }
}
async function scripts(directory) {
    const result = [];
    for (const item of await readdir(directory, { withFileTypes: true })) {
        const file = resolve(directory, item.name);
        if (item.isDirectory() && item.name !== "vendor") result.push(...await scripts(file));
        else if (item.isFile() && item.name.endsWith(".js")) result.push(file);
    }
    return result;
}
const manifest = JSON.parse(await readFile(resolve(root, "module.json"), "utf8"));
for (const entry of manifest.esmodules) await visit(resolve(root, entry));
function keys(value, prefix = "") {
    if (typeof value === "string") return [prefix];
    return Object.entries(value).flatMap(([key, child]) => keys(child, prefix ? prefix + "." + key : key));
}
const locales = await Promise.all(manifest.languages.map(async lang =>
    keys(JSON.parse(await readFile(resolve(root, lang.path), "utf8"))).sort()));
for (const locale of locales) {
    if (locale.some(key => key.startsWith("AUDIO_TAGGER.Sync.")) || JSON.stringify(locale) !== JSON.stringify(locales[0])) {
        throw new Error("Obsolete or inconsistent language keys");
    }
}
const known = new Set(locales[0]);
for (const file of visited) {
    const code = await readFile(file, "utf8");
    for (const [, key] of code.matchAll(/["'](AUDIO_TAGGER\.[\w.]+)["']/g)) {
        if (!known.has(key)) throw new Error("Missing translation: " + key);
    }
}
const production = await scripts(resolve(root, "scripts"));
const unreachable = production.filter(file => !visited.has(file)).map(file => relative(root, file));
console.log(JSON.stringify({ version: manifest.version, productionModules: production.length,
    reachableImportsIncludingVendor: visited.size, syntaxChecked: visited.size, localeKeys: known.size, unreachable }, null, 2));
if (unreachable.length) process.exitCode = 1;
