/** Version-dependent DOM/API access stays here rather than in interaction code. */
export class FoundryCompat {
    static _wrappers = new WeakMap();
    /** Match nested/flattened updates and ancestor deletions across Foundry v13/v14. */
    static affectsField(changes, path) {
        const wanted = path.split(".");
        const visits = (update, remaining) => Object.entries(update || {}).some(([key, value]) => {
            const parts = key.split(".");
            for (let i = 0; i < Math.min(parts.length, remaining.length); i++) {
                const deleted = parts[i].startsWith("-=");
                if ((deleted ? parts[i].slice(2) : parts[i]) !== remaining[i]) return false;
                if (deleted) return true;
            }
            if (parts.length >= remaining.length) return true;
            const operators = globalThis.foundry?.data?.operators;
            const operator = [operators?.DataFieldOperator, operators?.ForcedDeletion]
                .some(Type => typeof Type === "function" && value instanceof Type);
            return !value || typeof value !== "object" || Array.isArray(value) || operator
                || visits(value, remaining.slice(parts.length));
        });
        return visits(changes, wanted);
    }

    static unsetFlagUpdate(key) {
        const ForcedDeletion = globalThis.foundry?.data?.operators?.ForcedDeletion;
        return typeof ForcedDeletion === "function"
            ? { [`flags.audio-tagger.${key}`]: new ForcedDeletion() }
            : { [`flags.audio-tagger.-=${key}`]: null };
    }

    /** Copy persisted native configuration, leaving identity and playback state to Foundry. */
    static playlistSoundData(sound) {
        const data = typeof sound.toObject === "function" ? sound.toObject() : {
            name: sound.name, path: sound.path, volume: sound.volume, repeat: sound.repeat,
            fade: sound.fade, description: sound.description || "", flags: foundry.utils.deepClone(sound.flags) || {}
        };
        for (const key of ["_id", "_stats", "sort", "playing", "pausedTime"]) delete data[key];
        return data;
    }

    static paletteAnchor(element) {
        return element.querySelector(":scope > .currently-playing.location-top")
            || element.querySelector(":scope > .global-volume")
            || element.querySelector(".global-volume")
            || element.querySelector(":scope > .directory-header");
    }

    static cleanQuery(value) {
        const filter = globalThis.foundry?.applications?.ux?.SearchFilter ?? globalThis.foundry?.utils?.SearchFilter;
        return filter?.cleanQuery ? filter.cleanQuery(value) : String(value).toLowerCase().trim();
    }

    static refreshAudioSearch(app, input, html) {
        // Chip changes do not change the native text input. Do not synthesize an
        // input event: that queues another debounced pass in SearchFilter.
        if (typeof app?._onSearchFilter !== "function") {
            input.dispatchEvent(new input.ownerDocument.defaultView.Event("input", { bubbles: true }));
            return;
        }
        try {
            const query = this.cleanQuery(input.value);
            const rgx = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
            app._onSearchFilter(null, query, rgx, html.querySelector(".directory-list") || html);
        } catch (error) {
            console.warn("Audio Tagger | Native search callback unavailable; using input handler", error);
            input.dispatchEvent(new input.ownerDocument.defaultView.Event("input", { bubbles: true }));
        }
    }

    static wrap(owner, method, wrapper) {
        if (!owner || typeof owner[method] !== "function") return false;
        if (this._wrappers.get(owner)?.has(method)) return true;
        const original = owner[method];
        // Detect our wrapper even when another module wraps it afterwards.
        if (original._audioTaggerPatched) return true;
        const replacement = wrapper(original);
        Object.defineProperty(replacement, "_audioTaggerPatched", { value: true });
        const libWrapper = globalThis.libWrapper;
        if (libWrapper?.register) {
            try {
                libWrapper.register("audio-tagger", `foundry.applications.sidebar.tabs.PlaylistDirectory.prototype.${method}`,
                    function(wrapped, ...args) { return wrapper(wrapped).apply(this, args); }, "WRAPPER");
            } catch (error) {
                console.warn("Audio Tagger | libWrapper registration failed; using chained wrapper", error);
                owner[method] = replacement;
            }
        } else owner[method] = replacement;
        let methods = this._wrappers.get(owner);
        if (!methods) this._wrappers.set(owner, methods = new Set());
        methods.add(method);
        return true;
    }
}
