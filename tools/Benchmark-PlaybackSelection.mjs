/** Synthetic native-ordered library; no server or settings are modified. */
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";

async function measure(directory) {
    const read = file => import(pathToFileURL(join(directory, "scripts", file)).href);
    const [{ AudioPlaybackManager: Player }, { TagAssignmentManager: Assignments }] = await Promise.all([
        read("features/AudioPlaybackManager.js"), read("features/TagAssignmentManager.js")
    ]);
    let assignmentReads = 0;
    Assignments.getAssignedTags = doc => { assignmentReads++; return doc.assignments; };
    let selected;
    Player.playSound = async sound => { selected = sound; };
    const playlists = Array.from({ length: 200 }, (_, index) => ({ id: index, assignments: [], sounds:
        Array.from({ length: 100 }, (_, track) => ({ id: `${index}:${track}`, assignments: [{ uuid: "battle" }] })) }));
    globalThis.game = { playlists };
    const result = {};
    for (const inherited of [false, true]) {
        for (const playlist of playlists) playlist.assignments = inherited ? [{ uuid: "battle" }] : [];
        for (const mode of ["first", "last"]) {
            for (let warm = 0; warm < 4; warm++) await Player.playByMode("battle", mode, ["battle"]);
            assignmentReads = 0;
            const started = performance.now(), repetitions = 20;
            for (let run = 0; run < repetitions; run++) await Player.playByMode("battle", mode, ["battle"]);
            const expected = mode === "first" ? "0:0" : "199:99";
            if (selected.id !== expected) throw Error("Native selection order changed");
            result[`${inherited ? "inherited" : "direct"}-${mode}`] = {
                tracks: 20000, assignmentReadsPerSelection: assignmentReads / repetitions,
                averageMs: (performance.now() - started) / repetitions, selected: selected.id
            };
        }
    }
    return result;
}
const report = {};
if (process.argv[2]) report.baseline = await measure(resolve(process.argv[2]));
report.current = await measure(resolve("."));
console.log(JSON.stringify(report, null, 2));
