import { SETTING_TAG_HIERARCHY, SETTING_FOLDER_LAYOUT, log } from "./constants.js";
import { childrenOf, normalizeHierarchy, sameHierarchy } from "./TagLayout.js";
import { palettePlacements, placementChildren, releasePlacementChildren } from "./PaletteLayout.js";
import { TagStateStore } from "./TagStateStore.js";

/** Pure projections are cached per revision. Edits always receive private copies. */
export class TagHierarchy extends TagStateStore {
    static _placements() {
        if (this._placementIndex) return this._placementIndex;
        const nodes = palettePlacements(this._draft || this.getWorldState(), this.getTags());
        const byParent = new Map(), byTag = new Map(), hierarchy = {};
        for (const node of Object.values(nodes)) {
            if (!byParent.has(node.parentId)) byParent.set(node.parentId, []);
            if (!byTag.has(node.tagUuid)) byTag.set(node.tagUuid, []);
            byParent.get(node.parentId).push(node);
            byTag.get(node.tagUuid).push(node);
        }
        for (const children of byParent.values()) children.sort((a, b) => a.order - b.order);
        for (const [uuid, appearances] of byTag) {
            const primary = appearances.find(node => !node.parentId) || nodes[uuid] || appearances[0];
            const parent = nodes[primary.parentId]?.tagUuid;
            if (parent && parent !== uuid) hierarchy[uuid] = parent;
        }
        return this._placementIndex = { nodes, byParent, byTag, hierarchy };
    }

    static paletteSignature() {
        const index = this._placements();
        index.signature ??= JSON.stringify([this.getTags(), index.nodes]);
        return this.getSortMode() + ":" + index.signature;
    }

    static getPalettePlacements() { return foundry.utils.deepClone(this._placements().nodes); }
    static getPlacement(id) { return foundry.utils.deepClone(this._placements().nodes[id] || null); }

    static transferPalettePlacement({ placementId, toParent = "", index, copy = false }, expectedRevision) {
        return this._enqueue(async tx => {
            if (expectedRevision !== undefined && expectedRevision !== tx.revision) throw new Error("Tag layout changed during drag");
            const nodes = tx.getPalettePlacements(), source = nodes[placementId];
            if (!source || (toParent && !nodes[toParent]?.isFolder)) return false;
            for (let parent = toParent; parent; parent = nodes[parent]?.parentId) if (parent === placementId) return false;
            let moved = source;
            if (copy) {
                // Copy the finite subtree, keeping all tag UUIDs but giving every
                // appearance independent folder state, children and order.
                const { byParent } = tx._placements();
                const clone = (node, parentId) => {
                    const id = `Placement.${foundry.utils.randomID()}`;
                    const children = byParent.get(node.id) || [];
                    const result = nodes[id] = { ...node, id, parentId };
                    for (const child of children) clone(child, id);
                    return result;
                };
                moved = clone(source, toParent);
            }
            const siblings = placementChildren(nodes, toParent).filter(node => node.id !== moved.id);
            moved.parentId = toParent;
            siblings.splice(Number.isInteger(index) ? Math.max(0, Math.min(index, siblings.length)) : siblings.length, 0, moved);
            siblings.forEach((node, order) => { node.order = order; });
            await tx._setWorldValue("palettePlacements", nodes);
            return moved.id;
        });
    }

    static removePalettePlacement(id) {
        return this._enqueue(async tx => {
            const nodes = tx.getPalettePlacements(), node = nodes[id];
            if (!node) return false;
            releasePlacementChildren(nodes, id);
            if (Object.values(nodes).some(other => other.id !== id && other.tagUuid === node.tagUuid)) delete nodes[id];
            else node.parentId = ""; // Last appearance returns to the palette root.
            await tx._setWorldValue("palettePlacements", nodes);
            return true;
        });
    }

    static _applyPlacementMembership(nodes, uuid, parents, root) {
        const selected = new Set(parents.filter(id => nodes[id]?.isFolder && nodes[id].tagUuid !== uuid));
        if (root || !selected.size) selected.add("");
        const appearances = Object.values(nodes).filter(node => node.tagUuid === uuid);
        const retained = new Set();
        for (const node of appearances) {
            if (selected.has(node.parentId)) { retained.add(node.parentId); continue; }
            releasePlacementChildren(nodes, node.id);
            delete nodes[node.id];
        }
        for (const parentId of selected) {
            if (retained.has(parentId)) continue;
            const id = !nodes[uuid] ? uuid : `Placement.${foundry.utils.randomID()}`;
            nodes[id] = { id, tagUuid: uuid, parentId, isFolder: false, order: Object.keys(nodes).length };
        }
    }


    /**
     * Get the tag hierarchy (folder structure).
     * @returns {Object} Map of childUuid -> parentUuid
     */
    static getTagHierarchy() {
        if (this._getWorldValue("palettePlacements")) return { ...this._placements().hierarchy };
        try {
            return normalizeHierarchy(this._getWorldValue(SETTING_TAG_HIERARCHY), this.getTags());
        } catch (e) {
            return {};
        }
    }

    /**
     * Set the tag hierarchy.
     * @param {Object} hierarchy - Map of childUuid -> parentUuid
     */
    static setTagHierarchy(hierarchy) { return this._enqueue(tx => tx._setTagHierarchy(hierarchy)); }

    static async _setTagHierarchy(hierarchy) {
        if (this._getWorldValue("palettePlacements")) {
            const nodes = this.getPalettePlacements();
            for (const node of Object.values(nodes)) if (node.id === node.tagUuid) {
                const parent = hierarchy[node.tagUuid] || "";
                if (!parent || nodes[parent]?.isFolder) node.parentId = parent;
            }
            await this._setWorldValue("palettePlacements", palettePlacements({ palettePlacements: nodes }, this.getTags()));
            return;
        }
        hierarchy = normalizeHierarchy(hierarchy, this.getTags());
        const current = this._getWorldValue(SETTING_TAG_HIERARCHY) || {};
        if (sameHierarchy(current, hierarchy)) return;
        await this._setWorldValue(SETTING_TAG_HIERARCHY, hierarchy);
        this.requestRender();
        log("Audio Tagger | Tag hierarchy updated");
    }

    /**
     * Set a tag's parent folder.
     * @param {string} childUuid - UUID of the child tag
     * @param {string|null} parentUuid - UUID of the parent folder tag (null to unparent)
     */
    static setTagParent(childUuid, parentUuid) {
        return this._enqueue(tx => tx._setTagParent(childUuid, parentUuid));
    }

    static async _setTagParent(childUuid, parentUuid) {
        const hierarchy = foundry.utils.deepClone(this.getTagHierarchy());

        if (parentUuid) {
            hierarchy[childUuid] = parentUuid;
        } else {
            delete hierarchy[childUuid];
        }

        await this._setTagHierarchy(hierarchy);
    }

    /**
     * Get all children of a folder tag.
     * @param {string} parentUuid - UUID of the parent folder
     * @returns {string[]} Array of child tag UUIDs
     */
    static getTagChildren(parentUuid) {
        if (this._getWorldValue("palettePlacements")) {
            return (this._placements().byParent.get(parentUuid) || []).map(node => node.tagUuid);
        }
        if (!this._childrenCache) {
            const tags = this.getTags(), hierarchy = this.getTagHierarchy(), layout = this.getFolderLayout();
            const groups = new Map();
            for (const [uuid, parent] of Object.entries(hierarchy)) {
                if (!groups.has(parent)) groups.set(parent, []);
                groups.get(parent).push(uuid);
            }
            for (const children of groups.values()) children.sort((a, b) => {
                if (!Number.isFinite(tags[a].siblingOrder) || !Number.isFinite(tags[b].siblingOrder)) return 0;
                return tags[a].siblingOrder - tags[b].siblingOrder;
            });
            for (const [uuid, parents] of Object.entries(layout.links)) for (const parent of parents) {
                if (!groups.has(parent)) groups.set(parent, []);
                groups.get(parent).push(uuid);
            }
            for (const [parent, children] of groups) {
                const ranks = new Map((layout.order[parent] || []).map((uuid, index) => [uuid, index]));
                children.sort((a, b) => (ranks.get(a) ?? Infinity) - (ranks.get(b) ?? Infinity));
            }
            this._childrenCache = groups;
        }
        return [...(this._childrenCache.get(parentUuid) || [])];
    }

    /** Extra appearances reference the same tag UUID, never copies of tag data.
     * Folders themselves retain a single parent, keeping the tree acyclic. */
    static getFolderLayout() {
        const stored = this._getWorldValue(SETTING_FOLDER_LAYOUT) || {};
        const tags = this.getTags(), hierarchy = this.getTagHierarchy();
        const links = {}, order = {};
        for (const [uuid, parents] of Object.entries(stored.links || {})) {
            if (!tags[uuid] || tags[uuid].isFolder || !Array.isArray(parents)) continue;
            const valid = [...new Set(parents)].filter(parent => tags[parent]?.isFolder && hierarchy[uuid] !== parent);
            if (valid.length) links[uuid] = valid;
        }
        for (const [parent, uuids] of Object.entries(stored.order || {})) {
            if ((!parent || tags[parent]?.isFolder) && Array.isArray(uuids)) {
                order[parent] = [...new Set(uuids)].filter(uuid => tags[uuid]);
            }
        }
        return { links, order };
    }

    static async _setFolderLayout(layout) {
        const current = this._getWorldValue(SETTING_FOLDER_LAYOUT) || {};
        if (JSON.stringify({ links: current.links || {}, order: current.order || {} }) !== JSON.stringify(layout)) {
            await this._setWorldValue(SETTING_FOLDER_LAYOUT, layout);
        }
    }

    static getTagFolders(uuid) {
        if (this._getWorldValue("palettePlacements")) return [...new Set((this._placements().byTag.get(uuid) || [])
            .filter(node => node.parentId).map(node => node.parentId))];
        return [this.getTagParent(uuid), ...(this.getFolderLayout().links[uuid] || [])].filter(Boolean);
    }

    static setTagFolders(uuid, parents, showAtRoot = false) {
        return this._enqueue(tx => tx._setTagFolders(uuid, parents, showAtRoot));
    }

    static async _setTagFolders(uuid, parents, showAtRoot = false) {
            if (this._getWorldValue("palettePlacements")) {
                if (!this.getTag(uuid)) throw new Error("Unknown tag");
                const nodes = this.getPalettePlacements();
                this._applyPlacementMembership(nodes, uuid, parents, showAtRoot);
                await this._setWorldValue("palettePlacements", nodes);
                return;
            }
            const tag = this.getTag(uuid);
            if (!tag || tag.isFolder) throw new Error("Only regular tags may have multiple folder appearances");
            const selected = [...new Set(parents)].filter(parent => this.getTag(parent)?.isFolder);
            const hierarchy = this.getTagHierarchy(), layout = this.getFolderLayout();
            const primary = showAtRoot ? null : (selected.includes(hierarchy[uuid]) ? hierarchy[uuid] : selected[0]);
            if (primary) hierarchy[uuid] = primary;
            else delete hierarchy[uuid];
            const links = selected.filter(parent => parent !== primary);
            if (links.length) layout.links[uuid] = links;
            else delete layout.links[uuid];
            await this._setTagHierarchy(hierarchy);
            await this._setFolderLayout(layout);
    }

    static removeTagFromFolder(uuid, parent) {
        // Read inside the shared queue so concurrent membership edits are retained.
        return this._enqueue(async tx => {
            if (tx._getWorldValue("palettePlacements")) {
                const nodes = tx.getPalettePlacements();
                for (const node of Object.values(nodes).filter(node => node.tagUuid === uuid && node.parentId === parent)) {
                    releasePlacementChildren(nodes, node.id);
                    if (Object.values(nodes).some(other => other.id !== node.id && other.tagUuid === uuid)) delete nodes[node.id];
                    else node.parentId = "";
                }
                await tx._setWorldValue("palettePlacements", nodes);
                return;
            }
            const hierarchy = tx.getTagHierarchy(), layout = tx.getFolderLayout();
            if (hierarchy[uuid] === parent) {
                const remaining = layout.links[uuid] || [];
                if (remaining.length) hierarchy[uuid] = remaining.shift();
                else delete hierarchy[uuid];
            }
            if (layout.links[uuid]) {
                layout.links[uuid] = layout.links[uuid].filter(id => id !== parent);
                if (!layout.links[uuid].length) delete layout.links[uuid];
            }
            await tx._setTagHierarchy(hierarchy);
            await tx._setFolderLayout(layout);
        });
    }


    /**
     * Get the parent of a tag.
     * @param {string} childUuid - UUID of the child tag
     * @returns {string|null} UUID of the parent or null if top-level
     */
    static getTagParent(childUuid) {
        const hierarchy = this._getWorldValue("palettePlacements") ? this._placements().hierarchy : this.getTagHierarchy();
        return hierarchy[childUuid] || null;
    }

    /** Save one completed drag; never read a live DOM after an await. */
    static saveLayout({ hierarchy, groups, links, placements }, expectedRevision) {
        return this._enqueue(tx => {
            if (placements) {
                if (expectedRevision !== undefined && expectedRevision !== tx.revision) throw new Error("Tag layout changed during drag");
                const nodes = foundry.utils.deepClone(placements), seen = new Set();
                for (const [parentId, ids] of Object.entries(groups || {})) ids.forEach((id, order) => {
                    if (!nodes[id] || seen.has(id)) throw new Error("Invalid or duplicate placement");
                    seen.add(id);
                    Object.assign(nodes[id], { parentId, order });
                });
                return tx._setWorldValue("palettePlacements", palettePlacements({ palettePlacements: nodes }, tx.getTags()));
            }
            return tx._saveLayout({ hierarchy, groups, links }, expectedRevision);
        });
    }

    /** Move/copy one appearance, preserving all other appearances and tag data. */
    static transferTagPlacement({ uuid, fromParent = "", toParent = "", index, copy = false }, expectedRevision) {
        if (this._getWorldValue("palettePlacements")) {
            const node = Object.values(this.getPalettePlacements()).find(node => node.tagUuid === uuid && node.parentId === fromParent);
            return this.transferPalettePlacement({ placementId: node?.id, toParent, index, copy }, expectedRevision);
        }
        return this._enqueue(async tx => {
            if (expectedRevision !== undefined && expectedRevision !== tx.revision) {
                throw new Error("Tag layout changed during drag. Please try again.");
            }
            const tag = tx.getTag(uuid);
            if (!tag || (copy && tag.isFolder)) return false;
            if (toParent && !tx.getTag(toParent)?.isFolder) return false;
            const hierarchy = tx.getTagHierarchy();
            for (let parent = toParent; parent; parent = hierarchy[parent]) if (parent === uuid) return false;
            const groups = { "": tx.getSortedTags("order").filter(t => !hierarchy[t.uuid]).map(t => t.uuid) };
            for (const folder of Object.values(tx.getTags()).filter(t => t.isFolder)) groups[folder.uuid] = tx.getTagChildren(folder.uuid);
            if (!groups[fromParent]?.includes(uuid) || !groups[toParent]) return false;
            if ((copy || fromParent !== toParent) && groups[toParent].includes(uuid)) return false;
            if (!copy) groups[fromParent] = groups[fromParent].filter(id => id !== uuid);
            const target = groups[toParent];
            target.splice(Number.isInteger(index) ? Math.max(0, Math.min(index, target.length)) : target.length, 0, uuid);
            const parents = Object.entries(groups).filter(([, ids]) => ids.includes(uuid)).map(([parent]) => parent);
            const primary = parents.includes("") ? "" : (parents.includes(hierarchy[uuid]) ? hierarchy[uuid] : parents[0]);
            if (primary) hierarchy[uuid] = primary;
            else delete hierarchy[uuid];
            const links = tx.getFolderLayout().links;
            const extras = parents.filter(parent => parent && parent !== primary);
            if (extras.length) links[uuid] = extras;
            else delete links[uuid];
            await tx._saveLayout({ hierarchy, groups, links }, expectedRevision);
            return true;
        });
    }

    static async _saveLayout({ hierarchy, groups, links }, expectedRevision) {
        if (expectedRevision !== undefined && expectedRevision !== this.revision) {
            throw new Error("Tag layout changed during drag. Please try again.");
        }
        if (Object.values(groups).some(uuids => new Set(uuids).size !== uuids.length)) {
            throw new Error("A tag can only appear once in each folder");
        }
        const tags = foundry.utils.deepClone(this.getTags());
        let changed = false;
        for (const [parent, uuids] of Object.entries(groups)) {
            const field = parent ? "siblingOrder" : "order";
            uuids.forEach((uuid, index) => {
                if (!tags[uuid] || tags[uuid][field] === index) return;
                tags[uuid][field] = index;
                changed = true;
            });
        }
        // All values are staged and committed as one world document.
        if (changed) await this._writeTags(tags);
        await this._setTagHierarchy(hierarchy);
        const layout = this.getFolderLayout();
        if (links !== undefined) layout.links = links;
        layout.order = Object.fromEntries(Object.entries(groups).filter(([parent]) => parent));
        await this._setFolderLayout(layout);
    }

    static async _releaseChildren(uuid, tags, remove = false) {
        const hierarchy = this.getTagHierarchy();
        const layout = this.getFolderLayout();
        const parent = hierarchy[uuid];
        const childOrder = this.getTagChildren(uuid);
        const children = childrenOf(uuid, hierarchy, tags)
            .sort((a, b) => childOrder.indexOf(a.uuid) - childOrder.indexOf(b.uuid));
        const siblings = parent
            ? this.getTagChildren(parent).map(id => tags[id])
            : this.getSortedTags("order").filter(tag => !hierarchy[tag.uuid]);
        const position = siblings.findIndex(tag => tag.uuid === uuid);
        if (position >= 0) siblings.splice(position + 1, 0, ...children);
        for (const child of children) {
            if (parent) hierarchy[child.uuid] = parent;
            else delete hierarchy[child.uuid];
        }
        if (remove) delete hierarchy[uuid];
        const uniqueSiblings = [...new Map(siblings.filter(tag => !remove || tag.uuid !== uuid).map(tag => [tag.uuid, tag])).values()];
        uniqueSiblings.forEach((tag, index) => {
            tags[tag.uuid][parent ? "siblingOrder" : "order"] = index;
        });
        await this._setTagHierarchy(hierarchy);
        for (const [child, parents] of Object.entries(layout.links)) {
            layout.links[child] = parents.filter(parentId => parentId !== uuid && parentId !== hierarchy[child]);
            if (!layout.links[child].length || (remove && child === uuid)) delete layout.links[child];
        }
        delete layout.order[uuid];
        if (remove) for (const group of Object.values(layout.order)) {
            const index = group.indexOf(uuid);
            if (index >= 0) group.splice(index, 1);
        }
        if (parent) layout.order[parent] = uniqueSiblings.map(tag => tag.uuid);
        else delete layout.order[""];
        await this._setFolderLayout(layout);
    }
}
