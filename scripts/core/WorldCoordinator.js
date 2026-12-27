import { MODULE_ID } from "./constants.js";
import { TagManager } from "./TagManager.js";
import { TagAssignmentManager } from "../features/TagAssignmentManager.js";

/** Serialize GM commands at the active GM. User documents are the transport:
 * Foundry checks document permissions, unlike sender IDs in module sockets.
 * Players cannot forge a request on a GM's User document.
 */
export class WorldCoordinator {
    static _pending = new Map();
    static _queue = Promise.resolve();
    static _playbackSubmissions = Promise.resolve();
    static _seen = new Set();
    static _completed = new Map();
    static _installed = false;
    static _playbackIntent = 0;
    static _methods = new Map();

    static init(playback) {
        if (this._installed || !game.user?.setFlag || !game.users?.get) return;
        this._installed = true;
        const methods = ["createTag", "updateTag", "deleteTag", "saveTag", "reorderTags", "resetToDefaults",
            "setTagFolders", "removeTagFromFolder", "transferTagPlacement", "saveLayout", "setTagParent", "setTagHierarchy",
            "savePaletteTag", "transferPalettePlacement", "removePalettePlacement"];
        for (const name of methods) this._wrap(TagManager, name, name);
        this._coordinateAssignments();
        this._wrap(playback, "playByMode", "playByMode", false);
        Hooks.on("updateUser", user => this._onUser(user));
    }

    static _coordinateAssignments() {
        const original = TagAssignmentManager.applySelection.bind(TagAssignmentManager);
        this._methods.set("applySelection", { structural: false, original: async (uuid, selected, baseline, options) => {
            const document = fromUuidSync(uuid);
            if (!document || !["Playlist", "PlaylistSound"].includes(document.documentName) || document.isOwner === false) {
                throw new Error("Document unavailable or permission denied");
            }
            await original(document, selected, baseline, options);
            return null;
        }});
        TagAssignmentManager.applySelection = async (document, selected, baseline, options) => {
            if (!game.user.isGM) throw new Error("GM permission required");
            const gm = game.users.activeGM;
            if (!gm || gm.id === game.user.id) return original(document, selected, baseline, options);
            await this._request("applySelection", [document.uuid, [...selected], [...baseline], options || {}], gm.id, false);
            return document;
        };
    }

    static _wrap(owner, method, name, structural = true) {
        const original = owner[method].bind(owner);
        this._methods.set(name, { original, structural });
        owner[method] = (...args) => {
            const gm = game.users.activeGM;
            if (!game.user.isGM) return Promise.reject(new Error("GM permission required"));
            if (!gm || gm.id === game.user.id) return original(...args);
            // Local revision counters differ between clients. Send a world version instead.
            if (["saveLayout", "transferTagPlacement", "transferPalettePlacement"].includes(name) && args[1] !== undefined) {
                if (args[1] !== TagManager.revision) return Promise.reject(new Error(game.i18n.localize("AUDIO_TAGGER.ConcurrentChange")));
                args = [args[0]];
            }
            return this._request(name, args, gm.id, structural);
        };
    }

    static async _request(method, args, target, structural) {
        // Edits await their reply. Playback has a separate flag and only serializes
        // delivery, allowing a newer intent to cancel an in-flight preload.
        const intent = method === "playByMode" ? ++this._playbackIntent : null;
        const playback = intent !== null;
        const commandKey = playback ? "playbackCommand" : "command";
        const version = structural ? TagManager.getWorldState().version : null;
        const run = async () => {
            if (playback && intent !== this._playbackIntent) return { result: Promise.resolve() };
            const id = foundry.utils.randomID();
            const result = new Promise((resolve, reject) => {
                const timer = setTimeout(() => {
                    this._pending.delete(id);
                    reject(new Error(game.i18n.localize("AUDIO_TAGGER.CoordinatorTimeout")));
                }, playback ? 30000 : 45000);
                this._pending.set(id, { resolve, reject, timer });
            });
            try {
                const sent = game.user.setFlag(MODULE_ID, commandKey, { id, method, args, target,
                    at: game.time.serverTime, version });
                // A reply or deadline also releases delivery if the native write never resolves.
                await Promise.race([sent, result]);
            } catch (error) {
                const pending = this._pending.get(id);
                if (pending) { clearTimeout(pending.timer); this._pending.delete(id); pending.reject(error); }
            }
            return { result };
        };
        const submitted = (playback ? this._playbackSubmissions : this._queue).catch(() => {}).then(run);
        const result = submitted.then(value => value.result);
        if (playback) this._playbackSubmissions = submitted.then(() => {});
        else this._queue = result;
        return result;
    }

    static _onUser(user) {
        for (const playback of [false, true]) this._onCommand(user, playback);
    }

    static _onCommand(user, playback) {
        const commandKey = playback ? "playbackCommand" : "command";
        const replyKey = playback ? "playbackCommandResult" : "commandResult";
        if (user.id === game.user.id) {
            const reply = user.getFlag(MODULE_ID, replyKey);
            const pending = this._pending.get(reply?.id);
            if (pending) {
                clearTimeout(pending.timer); this._pending.delete(reply.id);
                if (reply.error) pending.reject(new Error(reply.error));
                else pending.resolve(reply.result);
            }
        }
        if (!user.isGM || game.users.activeGM?.id !== game.user.id) return;
        const incoming = user.getFlag(MODULE_ID, commandKey);
        if (!incoming || typeof incoming.id !== "string" || !Number.isFinite(incoming.at)
            || incoming.target !== game.user.id || user.getFlag(MODULE_ID, replyKey)?.id === incoming.id) return;
        // Foundry may merge the next flag update into the same object in place.
        const command = foundry.utils.deepClone(incoming);
        const key = user.id + ":" + command.id;
        if (this._seen.has(key)) {
            const completed = this._completed.get(key);
            if (completed) user.setFlag(MODULE_ID, replyKey, completed).catch(console.error);
            return;
        }
        const handler = this._methods.get(command.method);
        if (!handler || !Array.isArray(command.args) || playback !== (command.method === "playByMode")) return;
        this._seen.add(key);
        // Bounded replay cache; persisted replies protect commands after reloads.
        if (this._seen.size > 500) {
            const oldest = this._seen.values().next().value;
            this._seen.delete(oldest); this._completed.delete(oldest);
        }
        const expired = () => {
            const age = game.time.serverTime - command.at;
            return age > 15000 || age < -5000;
        };
        const execute = async () => {
            // Foundry merges flag objects; explicitly clear fields from earlier replies.
            const reply = { id: command.id, error: null, result: null };
            try {
                if (!playback && !expired()) await TagManager._writes.catch(() => {});
                if (game.users.activeGM?.id !== game.user.id || expired()) throw new Error(game.i18n.localize("AUDIO_TAGGER.CoordinatorTimeout"));
                if (handler.structural && command.version !== TagManager.getWorldState().version) throw new Error(game.i18n.localize("AUDIO_TAGGER.ConcurrentChange"));
                reply.result = (await handler.original(...command.args)) ?? null;
            } catch (error) { reply.error = error.message; }
            this._completed.set(key, reply);
            if (this._completed.size > 500) this._completed.delete(this._completed.keys().next().value);
            await user.setFlag(MODULE_ID, replyKey, reply);
        };
        // Playback must reach the audio manager immediately so a new intent can
        // cancel its previous preload. Structural/document edits retain ordering.
        if (!playback && expired()) void execute().catch(console.error);
        else if (playback) this._playbackExecution = execute().catch(console.error);
        else this._authorityQueue = (this._authorityQueue || Promise.resolve()).catch(() => {}).then(execute).catch(console.error);
    }
}
