import { readFile, writeFile } from "node:fs/promises";
import { resolve, dirname } from "node:path";
const url = source => "data:text/javascript;base64," + Buffer.from(source).toString("base64");
const modules = new Map();
async function bundle(file) {
    file = resolve(file);
    if (modules.has(file)) return modules.get(file);
    let source = await readFile(file, "utf8");
    for (const match of [...source.matchAll(/(?:from\s*|import\s*\()(["'])(\.[^"']+)\1/g)]) {
        source = source.replaceAll(match[1] + match[2] + match[1], JSON.stringify(await bundle(resolve(dirname(file), match[2]))));
    }
    const result = url(source); modules.set(file, result); return result;
}
const urls = await Promise.all(["scripts/audio/NativeClipSound.js", "tests/live-native-ownership.js"].map(bundle));
await writeFile("dist/native-ownership-macro.js", `const [renderer,qa]=await Promise.all(${JSON.stringify(urls)}.map(u=>import(u)));await qa.run(renderer);`);
console.log("Built isolated native renderer QA macro");
