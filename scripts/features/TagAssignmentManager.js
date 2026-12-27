import { TagManager } from "../core/TagManager.js";
import { MODULE_ID, FLAG_TAGS, FLAG_SEARCH, log } from "../core/constants.js";
import { normalizeTagData, validTagId } from "../core/TagData.js";
import { FoundryCompat } from "../core/FoundryCompat.js";

/**
 * Manages tag assignments to Playlist and PlaylistSound documents.
 * Stores assignments in document flags and maintains search index.
 */
export class TagAssignmentManager {
    // Tag index: tagUuid -> Set<documentUuid>
    static _tagIndex = new Map();
    static _indexBuilt = false;
    static _emptyAssignments = Object.freeze([]);

    /**
     * Rebuild the tag index by scanning all playlists and sounds.
     * Called lazily on first getDocumentsWithTag call.
     */
    static rebuildIndex() {
        this._tagIndex.clear();

        for (const playlist of game.playlists) {
            for (const assignment of this.getAssignedTags(playlist)) {
                this._addToIndex(assignment.uuid, playlist.uuid);
            }
            for (const sound of playlist.sounds) {
                for (const assignment of this.getAssignedTags(sound)) {
                    this._addToIndex(assignment.uuid, sound.uuid);
                }
            }
        }

        this._indexBuilt = true;
    }

    /**
     * Add a document to the tag index.
     * @param {string} tagUuid 
     * @param {string} documentUuid 
     * @private
     */
    static _addToIndex(tagUuid, documentUuid) {
        if (!this._tagIndex.has(tagUuid)) {
            this._tagIndex.set(tagUuid, new Set());
        }
        this._tagIndex.get(tagUuid).add(documentUuid);
    }

    /**
     * Assign a tag to a document.
     * @param {Document} document - Playlist or PlaylistSound
     * @param {string} tagUuid - Tag UUID
     * @returns {Promise<Document|void>}
     */
    static _documentWrites = new Map();
    static revision = 0;

    static invalidateIndex() {
        this._indexBuilt = false;
        this.revision++;
    }

    static _enqueueDocument(document, operation) {
        const previous = this._documentWrites.get(document.uuid) || Promise.resolve();
        const result = previous.catch(() => {}).then(operation);
        this._documentWrites.set(document.uuid, result);
        const cleanup = () => {
            if (this._documentWrites.get(document.uuid) === result) this._documentWrites.delete(document.uuid);
        };
        result.then(cleanup, cleanup);
        return result;
    }

    static _snapshot(tag) {
        return { name: tag.name, icon: tag.icon || "", isFolder: Boolean(tag.isFolder),
            backgroundColor: tag.backgroundColor, textColor: tag.textColor };
    }

    static async _writeAssignments(document, assignments) {
        const current = document.getFlag(MODULE_ID, FLAG_TAGS) || [];
        const search = assignments.map(a => {
            const name = TagManager.getTag(a.uuid)?.name || a.snapshot?.name;
            return typeof name === "string" ? name.toLowerCase() : "";
        })
            .filter(Boolean).join(" ");
        const changes = {};
        const prefix = "flags." + MODULE_ID + ".";
        if (JSON.stringify(current) !== JSON.stringify(assignments)) {
            Object.assign(changes, assignments.length ? { [prefix + FLAG_TAGS]: assignments } : FoundryCompat.unsetFlagUpdate(FLAG_TAGS));
        }
        // Retain the serialized flag for older compendiums and external consumers.
        // Runtime search reads live assignments, so no separate updater is needed.
        if (document.getFlag(MODULE_ID, FLAG_SEARCH) !== (search || undefined)) {
            Object.assign(changes, search ? { [prefix + FLAG_SEARCH]: search } : FoundryCompat.unsetFlagUpdate(FLAG_SEARCH));
        }
        if (Object.keys(changes).length) {
            await document.update(changes);
            this.invalidateIndex();
            TagManager.requestRender();
        }
        return document;
    }

    /** Merge only the user's changes into the latest flags. */
    static applySelection(document, selected, baseline, { emitRemoved = true } = {}) {
        if (!document || document.isOwner === false) return Promise.reject(new Error("Document unavailable or permission denied"));
        if (![selected, baseline].every(value => Array.isArray(value) || value instanceof Set)
            || ![...selected, ...baseline].every(validTagId)) return Promise.reject(new TypeError("Invalid tag selection"));
        const desired = new Set(selected);
        const initial = new Set(baseline);
        return this._enqueueDocument(document, async () => {
            const current = this.getAssignedTags(document);
            const remove = new Set([...initial].filter(uuid => !desired.has(uuid)));
            const next = current.filter(a => !remove.has(a.uuid));
            const added = [];
            for (const uuid of desired) {
                if (initial.has(uuid) || next.some(a => a.uuid === uuid)) continue;
                const tag = TagManager.getTag(uuid);
                if (!tag) continue;
                next.push({ uuid, assignedAt: Date.now(), snapshot: this._snapshot(tag) });
                added.push(tag);
            }
            await this._writeAssignments(document, next);
            if (emitRemoved) for (const assignment of current) {
                if (remove.has(assignment.uuid)) Hooks.callAll("audioTaggerTagUnassigned", document, assignment.uuid);
            }
            for (const tag of added) Hooks.callAll("audioTaggerTagAssigned", document, tag);
            return document;
        });
    }

    static async assignTag(document, tagUuid) {
        if (!document || !tagUuid || !TagManager.getTag(tagUuid)) return;
        if (this.getAssignedTags(document).some(a => a.uuid === tagUuid) && TagManager.areNotificationsEnabled()) {
            ui.notifications.warn(game.i18n.localize("AUDIO_TAGGER.TagAlreadyAssigned"));
        }
        return this.applySelection(document, [tagUuid], []);
    }

    static async unassignTag(document, tagUuid, skipRender = false) {
        if (!document || !tagUuid) return document;
        return this.applySelection(document, [], [tagUuid], { emitRemoved: !skipRender });
    }

    /**
     * Get all tags assigned to a document.
     * @param {Document} document
     * @returns {Array}
     */
    static getAssignedTags(document) {
        if (!document) return this._emptyAssignments;
        const assignments = document.getFlag(MODULE_ID, FLAG_TAGS);
        if (!Array.isArray(assignments)) return this._emptyAssignments;
        // Preserve identity for search caches when data already passes validation.
        const valid = a => a && validTagId(a.uuid);
        return assignments.every(valid) ? assignments : assignments.filter(valid);
    }

    /**
     * Get all documents with a specific tag.
     * Uses index for O(1) lookup instead of scanning all documents.
     * @param {string} tagUuid
     * @returns {Array<Document>}
     */
    static getDocumentsWithTag(tagUuid) {
        // Lazy index build
        if (!this._indexBuilt) {
            this.rebuildIndex();
        }

        const documentUuids = this._tagIndex.get(tagUuid);
        if (!documentUuids || documentUuids.size === 0) {
            return [];
        }

        const results = [];
        for (const uuid of documentUuids) {
            const doc = fromUuidSync(uuid);
            if (doc) results.push(doc);
        }
        return results;
    }

    static async syncTagSnapshots(tagUuid) {
        const documents = this.getDocumentsWithTag(tagUuid);
        await this._visitDocuments(documents, doc => this._enqueueDocument(doc, async () => {
            const tag = TagManager.getTag(tagUuid);
            if (!tag) return;
            const assignments = foundry.utils.deepClone(this.getAssignedTags(doc));
            for (const assignment of assignments) {
                if (assignment.uuid === tagUuid) assignment.snapshot = this._snapshot(tag);
            }
            await this._writeAssignments(doc, assignments);
        }));
    }

    static async cleanupReset(ids) {
        const affected = [];
        for (const playlist of game.playlists) {
            for (const doc of [playlist, ...playlist.sounds]) {
                if (this.getAssignedTags(doc).some(a => ids.has(a.uuid)) || this._documentWrites.has(doc.uuid)) affected.push(doc);
            }
        }
        await this._visitDocuments(affected, doc => this._enqueueDocument(doc, () =>
            this._writeAssignments(doc, this.getAssignedTags(doc).filter(a => !ids.has(a.uuid)))));
    }

    static async cleanupDeletedTag(tagUuid) {
        await this._visitDocuments(this.getDocumentsWithTag(tagUuid), doc => this.unassignTag(doc, tagUuid, true));
    }

    /** Bound socket traffic while attempting every document, even after errors. */
    static async _visitDocuments(documents, operation) {
        const iterator = documents.values(), errors = [];
        const worker = async () => {
            for (const doc of iterator) {
                try { await operation(doc); }
                catch (error) { errors.push(error); }
            }
        };
        await Promise.all(Array.from({ length: Math.min(4, documents.length) }, worker));
        if (errors.length) throw new AggregateError(errors, "Some tag documents could not be updated");
    }

    /**
     * Recover tags from imported documents.
     * @param {Document} document
     */
    static recoverTags(document) {
        this.invalidateIndex();
        return this._enqueueDocument(document, () => this._recoverTags(document));
    }

    static async _recoverTags(document) {
        const assignments = this.getAssignedTags(document);

        let changed = JSON.stringify(assignments) !== JSON.stringify(document.getFlag(MODULE_ID, FLAG_TAGS) || []);
        const newAssignments = [];

        for (const assignment of assignments) {
            if (TagManager.isTagDeleted(assignment.uuid)) { changed = true; continue; }
            const allTags = TagManager.getTags();
            if (allTags[assignment.uuid]) {
                const snapshot = this._snapshot(allTags[assignment.uuid]);
                if (JSON.stringify(assignment.snapshot) !== JSON.stringify(snapshot)) changed = true;
                newAssignments.push({ ...assignment, snapshot });
                continue;
            }

            let snapshot;
            try { snapshot = normalizeTagData(assignment.snapshot); }
            catch {
                console.warn("Audio Tagger | Skipping invalid imported tag", document.uuid, assignment.uuid);
                changed = true;
                continue;
            }

            const existingTag = Object.values(allTags).find(
                t => typeof t.name === "string" && t.name.toLowerCase() === snapshot.name.toLowerCase()
            );

            if (existingTag) {
                log(`Audio Tagger | Merging tag '${snapshot.name}' to existing '${existingTag.name}'`);
                newAssignments.push({
                    uuid: existingTag.uuid,
                    assignedAt: assignment.assignedAt,
                    snapshot: this._snapshot(existingTag)
                });
                changed = true;
            } else {
                log(`Audio Tagger | Importing new tag '${snapshot.name}'`);
                try {
                    await TagManager.createTag({
                        uuid: assignment.uuid,
                        name: snapshot.name,
                        icon: snapshot.icon,
                        isFolder: snapshot.isFolder,
                        backgroundColor: snapshot.backgroundColor,
                        textColor: snapshot.textColor
                    });
                    changed = true;
                    newAssignments.push(assignment);
                } catch (error) {
                    console.error(`Audio Tagger | Failed to import tag '${snapshot.name}':`, error);
                    // Keep original assignment with snapshot for display fallback
                    newAssignments.push(assignment);
                }
            }
        }

        if (changed) {
            const unique = [...new Map(newAssignments.map(a => [a.uuid, a])).values()];
            await this._writeAssignments(document, unique);
        }
    }
}
