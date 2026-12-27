import { TagManager } from "../core/TagManager.js";
import { TagAssignmentManager } from "./TagAssignmentManager.js";
import { FLAG_SEARCH, FLAG_TAGS, MODULE_ID, log } from "../core/constants.js";
import { FoundryCompat } from "../core/FoundryCompat.js";

/**
 * SearchIntegration - Hooks into Foundry's native search mechanism.
 * Patches PlaylistDirectory._matchSearchEntries to include tag-based matching
 * with multi-word AND logic and partial matching support.
 */
export class SearchIntegration {
    static _initialized = false;
    static available = null;
    static _patched = new WeakSet();
    static _documents = new WeakMap();
    static _filters = new WeakMap();
    static _appliedSearch = new WeakMap();

    static _searchStamp(app) {
        return JSON.stringify([this.queryFor(app), TagManager.getWorldState().version, TagAssignmentManager.revision]);
    }

    static isSearchApplied(app, list) {
        const applied = list && this._appliedSearch.get(list);
        return applied?.app === app && applied.stamp === this._searchStamp(app);
    }

    /** Ignore audio profiles and unrelated module flags; only searchable data invalidates the index. */
    static affectsDocumentSearch(changes) {
        return Object.entries(changes || {}).some(([key, value]) => {
            if (key === "name" || key === "-=flags") return true;
            if (key === "flags") return this._affectsTagFlags(value);
            if (key.startsWith("flags.")) return this._affectsTagFlags({ [key.slice(6)]: value });
            if (key === "sounds") {
                return !Array.isArray(value) || value.some(change => this.affectsDocumentSearch(change));
            }
            if (key.startsWith("sounds.")) {
                const [, ...path] = key.slice(7).split(".");
                return this.affectsDocumentSearch(path.length ? { [path.join(".")]: value } : value);
            }
            return false;
        });
    }

    static _affectsTagFlags(flags) {
        return [FLAG_TAGS, FLAG_SEARCH].some(flag => FoundryCompat.affectsField({ flags }, `flags.${MODULE_ID}.${flag}`));
    }

    static setFilters(app, ids) {
        if (app && (typeof app === "object" || typeof app === "function")) this._filters.set(app, new Set(ids));
    }

    static clearFilters(app) {
        if (app) this._filters.delete(app);
    }

    static filterNames(app) {
        return [...(this._filters.get(app) || [])].map(uuid => TagManager.getTag(uuid)?.name).filter(Boolean);
    }

    static queryFor(app) {
        const raw = app.element?.querySelector('input[name="search"]')?.value || "";
        return [raw, ...this.filterNames(app)].filter(Boolean).join(" ").trim();
    }

    static invalidateDocument(doc, changes) {
        this._documents.delete(doc);
        if (!doc.sounds) return;
        // A playlist rename does not change any child's normalized name or tag list.
        if (changes && !Object.keys(changes).some(key => key === "sounds" || key.startsWith("sounds."))) return;
        if (Array.isArray(changes?.sounds) && changes.sounds.every(update => update?._id)
            && !Object.keys(changes).some(key => key.startsWith("sounds.")) && doc.sounds.get) {
            for (const update of changes.sounds) {
                if (this.affectsDocumentSearch(update)) this._documents.delete(doc.sounds.get(update._id));
            }
            return;
        }
        for (const sound of doc.sounds) this._documents.delete(sound);
    }

    /**
     * Initialize by patching PlaylistDirectory's search method.
     */
    static init() {
        if (this._initialized) return;

        log("Audio Tagger | Patching PlaylistDirectory search");

        // Wait for setup hook when PlaylistDirectory is available
        Hooks.once("setup", () => {
            this._patchSearch();
        });

        this._initialized = true;
    }

    /**
     * Patch the PlaylistDirectory._matchSearchEntries method.
     * @private
     */
    static _patchSearch() {
        const PlaylistDirectory = globalThis.foundry?.applications?.sidebar?.tabs?.PlaylistDirectory;
        const original = PlaylistDirectory?.prototype?._matchSearchEntries;
        if (typeof original !== "function") {
            this.available = false;
            console.warn("Audio Tagger | Playlist search extension unavailable");
            return;
        }
        if (this._patched.has(PlaylistDirectory.prototype)) return;
        this.available = true;

        const originalFilter = PlaylistDirectory.prototype._onSearchFilter;
        if (typeof originalFilter === "function") {
            FoundryCompat.wrap(PlaylistDirectory.prototype, "_onSearchFilter", originalFilter => function(event, query, rgx, html) {
                if (SearchIntegration.filterNames(this).length) {
                    query = SearchIntegration.queryFor(this);
                    const clean = FoundryCompat.cleanQuery;
                    query = clean(query);
                    rgx = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
                }
                const result = originalFilter.call(this, event, query, rgx, html);
                const list = html?.matches?.(".directory-list") ? html : html?.querySelector?.(".directory-list");
                if (list) SearchIntegration._appliedSearch.set(list, { app: this, stamp: SearchIntegration._searchStamp(this) });
                return result;
            });
        }

        const preSync = PlaylistDirectory.prototype._preSyncPartState;
        if (typeof preSync === "function" && typeof originalFilter === "function") {
            FoundryCompat.wrap(PlaylistDirectory.prototype, "_preSyncPartState", original => function(partId, newElement, priorElement, state) {
                const result = original.call(this, partId, newElement, priorElement, state);
                if (partId === "directory" && SearchIntegration.filterNames(this).length) {
                    const input = this.element?.querySelector('input[name="search"]');
                    if (input) FoundryCompat.refreshAudioSearch(this, input, newElement);
                }
                return result;
            });
        }

        FoundryCompat.wrap(PlaylistDirectory.prototype, "_matchSearchEntries", original => function (query, entryIds, folderIds, autoExpandIds, options = {}) {
            // Call original method first
            original.call(this, query, entryIds, folderIds, autoExpandIds, options);

            if (![entryIds, folderIds, autoExpandIds].every(set => set?.add && set?.clear)
                || !options || typeof options !== "object" || !this.collection?.[Symbol.iterator]) return;
            const hasFilters = SearchIntegration.filterNames(this).length > 0;
            if (!query && !hasFilters) return;
            const rawQuery = SearchIntegration.queryFor(this);
            if (!rawQuery) return;
            const snapshots = [entryIds, folderIds, autoExpandIds, options.soundIds, options.plNameHits]
                .map(set => set ? new Set(set) : null);
            try {

                if (hasFilters) {
                    // Native name/folder hits cannot bypass the combined AND query.
                    entryIds.clear(); folderIds.clear(); autoExpandIds.clear();
                    options.soundIds?.clear(); options.plNameHits?.clear();
                }

                const soundIds = options.soundIds ??= new Set();
                const plNameHits = options.plNameHits ??= new Set();

                // Resolve SearchFilter.cleanQuery across API versions (v13: ux, v14: may move)
                const clean = FoundryCompat.cleanQuery;

                // Split into individual search terms
                const searchTerms = clean(rawQuery).toLowerCase().split(/\s+/).filter(t => t);

                if (!searchTerms.length) return;

                // Check playlists and sounds for matches
                for (const pl of this.collection) {
                    // Resolve inherited playlist terms once, rather than once per sound and term.
                    const soundTerms = hasFilters ? searchTerms.filter(term =>
                        !SearchIntegration._documentMatchesAllTerms(pl, [term], clean)) : searchTerms;
                    // Check if playlist matches ALL search terms
                    const plMatches = hasFilters ? !soundTerms.length : SearchIntegration._documentMatchesAllTerms(pl, searchTerms, clean);
                    if (plMatches) {
                        plNameHits.add(pl.id);
                        entryIds.add(pl.id);

                        // Add all sounds from matching playlist
                        pl.sounds.forEach(s => soundIds.add(s.id));

                        // Expand parent folders
                        for (let f = pl.folder; f; f = f.folder) {
                            folderIds.add(f.id);
                            autoExpandIds.add(f.id);
                        }
                        continue;
                    }

                    // Check individual sounds
                    let soundTagHit = false;
                    for (const s of pl.sounds) {
                        if (SearchIntegration._documentMatchesAllTerms(s, soundTerms, clean)) {
                            soundIds.add(s.id);
                            soundTagHit = true;
                        }
                    }

                    // If any sound matched by tag, show the playlist
                    if (soundTagHit && !entryIds.has(pl.id)) {
                        entryIds.add(pl.id);
                        for (let f = pl.folder; f; f = f.folder) {
                            folderIds.add(f.id);
                            autoExpandIds.add(f.id);
                        }
                    }
                }
            } catch (error) {
                [entryIds, folderIds, autoExpandIds, options.soundIds, options.plNameHits].forEach((set, i) => {
                    if (!set?.clear) return;
                    set.clear(); snapshots[i]?.forEach(id => set.add(id));
                });
                console.error("Audio Tagger | Tag search failed; native results restored", error);
            }
        });
        this._patched.add(PlaylistDirectory.prototype);
    }

    /**
     * Check if a document matches ALL search terms.
     * Each term can match either in the document name or in its tags.
     * Supports partial matching (e.g., "bear prayer" matches "Bear Mccreary A Giants Prayer").
     * @param {Document} doc - Playlist or PlaylistSound
     * @param {string[]} searchTerms - Array of search terms (all lowercase)
     * @param {Function} clean - The query cleaning function
     * @returns {boolean}
     * @private
     */
    static _documentMatchesAllTerms(doc, searchTerms, clean) {
        let cached = this._documents.get(doc);
        const assignments = TagAssignmentManager.getAssignedTags(doc);
        if (!cached || cached.name !== doc.name || cached.assignments !== assignments
            || cached.revision !== TagManager.revision || cached.clean !== clean) {
            const docName = clean(doc.name || "").toLowerCase();
            const tagNames = assignments.map(assignment => {
                const tag = TagManager.getTag(assignment.uuid);
                const name = tag?.name || assignment.snapshot?.name || "";
                return clean(typeof name === "string" ? name : "").toLowerCase();
            }).filter(Boolean);
            cached = { name: doc.name, assignments, revision: TagManager.revision, clean, docName, tagNames };
            this._documents.set(doc, cached);
        }

        // Check if ALL search terms match (in name OR tags)
        return searchTerms.every(term => {
            // Check if term is in document name
            if (cached.docName.includes(term)) return true;

            // Check if term matches any tag
            return cached.tagNames.some(tagName => tagName.includes(term));
        });
    }
}
