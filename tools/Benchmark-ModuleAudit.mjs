/** Isolated synthetic benchmark: node tools/Benchmark-ModuleAudit.mjs [baseline module directory]. */
import { performance } from "node:perf_hooks";
import { resolve, join, dirname } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

async function measure(directory) {
    const read = path => import(pathToFileURL(join(directory, "scripts", path)).href);
    const [{ SearchIntegration }, { TagManager }, { TagAssignmentManager }] = await Promise.all([
        read("features/SearchIntegration.js"), read("core/TagManager.js"),
        read("features/TagAssignmentManager.js")
    ]);
    // Only this benchmark process receives fixture data. No Foundry server or settings are written.
    const user = { id: "gm", name: "GM", isGM: true, active: true };
    globalThis.game = { user, users: { activeGM: user, get: () => user }, settings: { get: () => true } };
    globalThis.Hooks = { callAll() {} };
    TagManager.getTag = () => ({ name: "Battle" });
    TagManager.revision = 0;
    let normalizedStrings = 0;
    const clean = text => { normalizedStrings++; return text.toLowerCase(); };
    const docs = Array.from({ length: 10000 }, (_, index) => ({ name: `Track ${index}`,
        assignments: [{ uuid: "battle" }], getFlag() { return this.assignments; } }));
    const query = () => docs.reduce((hits, doc) => hits + Number(SearchIntegration._documentMatchesAllTerms(doc, ["battle"], clean)), 0);
    query(); normalizedStrings = 0;
    docs[0].assignments = [];
    TagAssignmentManager.invalidateIndex(); SearchIntegration.invalidateDocument(docs[0]);
    const started = performance.now();
    const hits = query(), searchMs = performance.now() - started;
    if (hits !== 9999) throw Error("Search results changed");

    globalThis.foundry = { utils: { deepClone: structuredClone } };
    const tags = {}, palettePlacements = {};
    for (let i = 0; i < 2000; i++) {
        const id = "tag" + i;
        tags[id] = { uuid: id, name: id };
        palettePlacements[id] = { id, tagUuid: id, parentId: i ? "tag0" : "", isFolder: !i, order: i };
    }
    const state = { schema: 1, version: "benchmark", tags, palettePlacements };
    game.settings.get = () => state;
    const samples = [];
    for (let pass = 0; pass < 5; pass++) {
        TagManager._invalidateCache();
        const start = performance.now();
        const result = TagManager.getTagHierarchy();
        samples.push(performance.now() - start);
        if (Object.keys(result).length !== 1999 || result.tag1999 !== "tag0") throw Error("Hierarchy changed");
    }
    return { hierarchy: { tags: 2000, medianMs: samples.sort((a,b) => a-b)[2] }, search: { documents: docs.length, hits, normalizedStrings, elapsedMs: searchMs } };

}

const result = {};
if (process.argv[2]) result.baseline = await measure(resolve(process.argv[2]));
result.current = await measure(resolve(dirname(fileURLToPath(import.meta.url)), ".."));
console.log(JSON.stringify(result, null, 2));
