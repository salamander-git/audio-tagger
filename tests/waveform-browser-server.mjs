/** Temporary loopback-only browser harness. Serves synthetic fixtures and waveform modules. */
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { resolve, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const modules = new Set(["WaveformSource.js", "WaveformData.js", "AudioWaveform.js", "AudioMetadata.js"]);
createServer(async (request, response) => {
    try {
        const path = new URL(request.url, "http://localhost").pathname;
        let file;
        if (path === "/") file = resolve(root, "tests/waveform-browser.html");
        else if (path.startsWith("/scripts/ui/") && modules.has(path.slice(12))) file = resolve(root, "scripts/ui", basename(path));
        else if (path.startsWith("/fixtures/") && /^[-a-z0-9.]+$/.test(path.slice(10))) file = resolve(root, "dist/waveform-audit", basename(path));
        else { response.writeHead(404); response.end(); return; }
        const info = await stat(file);
        response.writeHead(200, { "content-length": info.size, "last-modified": info.mtime.toUTCString(),
            "content-type": file.endsWith(".js") ? "text/javascript" : file.endsWith(".json") ? "application/json" : file.endsWith(".html") ? "text/html; charset=utf-8" : "application/octet-stream" });
        response.end(request.method === "HEAD" ? undefined : await readFile(file));
    } catch { response.writeHead(404); response.end(); }
}).listen(42114, "127.0.0.1", () => console.log("Waveform QA http://127.0.0.1:42114"));
