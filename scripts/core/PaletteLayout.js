import { validTagId } from "./TagData.js";
import { normalizeHierarchy } from "./TagLayout.js";

/** Placement identity is separate from tag identity. Old layouts are projected
 * without writing until the next atomic tagState edit. */
export function palettePlacements(state, tags) {
    const nodes = {};
    if (state.palettePlacements) {
        for (const [id, value] of Object.entries(state.palettePlacements)) {
            if (!validTagId(id) || !value || !validTagId(value.tagUuid) || !Object.hasOwn(tags, value.tagUuid)) continue;
            nodes[id] = { id, tagUuid: value.tagUuid, parentId: validTagId(value.parentId) ? value.parentId : "",
                isFolder: !!value.isFolder, order: Number.isFinite(value.order) ? value.order : 0 };
        }
    } else {
        const hierarchy = normalizeHierarchy(state.tagHierarchy, tags);
        const layout = state.folderLayout || {};
        const groups = new Map();
        for (const [uuid, parent] of Object.entries(hierarchy)) {
            if (!groups.has(parent)) groups.set(parent, []);
            groups.get(parent).push(uuid);
        }
        for (const children of groups.values()) children.sort((a, b) =>
            Number.isFinite(tags[a].siblingOrder) && Number.isFinite(tags[b].siblingOrder)
                ? tags[a].siblingOrder - tags[b].siblingOrder : 0);
        const tagCount = Object.keys(tags).length;
        for (const tag of Object.values(tags)) {
            const parentId = hierarchy[tag.uuid] || "";
            nodes[tag.uuid] = { id: tag.uuid, tagUuid: tag.uuid, parentId, isFolder: !!tag.isFolder,
                order: (parentId ? tag.siblingOrder ?? tag.order : tag.order) || 0 };
        }
        let aliasIndex = 0;
        for (const [uuid, parents] of Object.entries(layout.links || {})) {
            if (!Object.hasOwn(tags, uuid) || !Array.isArray(parents)) continue;
            for (const parent of new Set(parents)) {
                if (!tags[parent]?.isFolder || parent === hierarchy[uuid] || parent === uuid) continue;
                let id;
                do { id = `Placement.legacy.${aliasIndex++}`; } while (nodes[id] || tags[id]);
                nodes[id] = { id, tagUuid: uuid, parentId: parent, isFolder: false,
                    order: tagCount };
                if (!groups.has(parent)) groups.set(parent, []);
                groups.get(parent).push(id);
            }
        }
        for (const [parent, children] of groups) {
            const ranks = new Map((layout.order?.[parent] || []).map((uuid, index) => [uuid, index]));
            children.sort((a, b) => (ranks.get(nodes[a].tagUuid) ?? Infinity) - (ranks.get(nodes[b].tagUuid) ?? Infinity));
            children.forEach((id, order) => { nodes[id].order = order; });
        }
    }
    const represented = new Set(Object.values(nodes).map(node => node.tagUuid));
    for (const tag of Object.values(tags)) if (!represented.has(tag.uuid)) {
        nodes[tag.uuid] = { id: tag.uuid, tagUuid: tag.uuid, parentId: "", isFolder: !!tag.isFolder, order: tag.order || 0 };
    }
    const checked = new Set();
    for (const node of Object.values(nodes)) {
        if (checked.has(node.id)) continue;
        const seen = new Set([node.id]);
        for (let parent = node.parentId; parent; parent = nodes[parent]?.parentId) {
            if (seen.has(parent) || !nodes[parent]?.isFolder) { node.parentId = ""; break; }
            if (checked.has(parent)) break;
            seen.add(parent);
        }
        // Only cache the whole chain when it was valid. A repaired root is safe on its own.
        if (node.parentId) for (const id of seen) checked.add(id);
        else checked.add(node.id);
    }
    return nodes;
}

export function placementChildren(nodes, parentId = "") {
    return Object.values(nodes).filter(node => node.parentId === parentId).sort((a, b) => a.order - b.order);
}

/** Turning a folder off releases only its children, preserving their identities. */
export function releasePlacementChildren(nodes, id) {
    const node = nodes[id];
    const siblings = placementChildren(nodes, node.parentId);
    const children = placementChildren(nodes, id);
    siblings.splice(siblings.findIndex(item => item.id === id) + 1, 0, ...children);
    for (const child of children) child.parentId = node.parentId;
    siblings.forEach((item, order) => { item.order = order; });
}
