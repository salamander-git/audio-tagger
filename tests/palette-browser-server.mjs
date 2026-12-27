import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve, relative } from "node:path";
const root = process.cwd();
createServer(async (request, response) => {
    try {
        const pathname = new URL(request.url, "http://localhost").pathname;
        if (!/^\/(scripts\/.*\.js|styles\/style\.css|lang\/(en|ru)\.json|tests\/browser-navigation\.html)$/.test(pathname)) throw new Error();
        const file = resolve(root, "." + pathname);
        if (relative(root, file).startsWith("..")) throw new Error();
        response.setHeader("Content-Type", file.endsWith(".js") ? "text/javascript" : file.endsWith(".css") ? "text/css" : file.endsWith(".json") ? "application/json" : "text/html; charset=utf-8");
        response.setHeader("Cache-Control", "no-store");
        response.end(await readFile(file));
    } catch { response.writeHead(404); response.end(); }
}).listen(42115, "127.0.0.1", () => console.log("Palette QA http://127.0.0.1:42115/tests/browser-navigation.html"));
