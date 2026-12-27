import { TagManager } from "../core/TagManager.js";
import Sortable from "../vendor/sortable.complete.esm.js";

/** Per-directory drag lifecycle. The view supplies the list and render callbacks. */
export class PaletteDrag {
    _isSaving = false; // Flag to prevent re-renders during drag-drop save
    _dragContext = null; // Spatial zone tracking during drag
    _sortables = new Set();
    _pendingRender = null;
    _destroying = false;
    _dragController = null;
    _suppressClickUntil = 0;

    /**
     * Initialize SortableJS for drag-and-drop tag reordering.
     * @private
     */
    _initSortable() {
        // Only GMs can reorder tags
        if (!game.user.isGM) return;

        const list = this._elements.list;
        if (!list || typeof Sortable === "undefined") return;

        this._destroySortables();

        // Initialize main list sortable
        this._createSortable(list, true);

        // Initialize sortables for all folder children containers
        list.querySelectorAll(".at-folder-children").forEach(container => {
            this._createSortable(container, false);
        });
    }

    /**
     * Create a Sortable instance for a container.
     * @param {HTMLElement} container - The container element
     * @param {boolean} isRoot - Whether this is the root list
     * @private
     */
    _createSortable(container, isRoot) {
        const config = {
            animation: 150,
            fallbackOnBody: true,
            forceFallback: true, // Keep tag drags out of Foundry's native document DnD.
            fallbackTolerance: 4,
            group: {
                name: "audio-tagger-tags",
                // A sidebar and its popout have separate, equivalent views.
                // Do not physically move their DOM elements between views.
                put: (to, from, item) => this._elements.list.contains(from.el)
                    && !item.contains(to.el)
            },
            draggable: ".audio-tagger-item",
            filter: ".audio-tagger-btn, .at-folder-toggle-button",
            preventOnFilter: false,
            ghostClass: "audio-tagger-ghost",
            chosenClass: "audio-tagger-chosen",
            dragClass: "audio-tagger-drag",
            fallbackClass: "audio-tagger-fallback",
            invertedSwapThreshold: 1,
            invertSwap: true,
            disabled: this._isSaving || !!this._paletteQuery.trim(),
            // Avoid native Foundry document drag data.
            setData: dataTransfer => dataTransfer.setData("application/x-audio-tagger", "tag"),

            onStart: (evt) => {
                const list = this._elements.list;
                list.classList.add("is-dragging");

                // Anti-shift mechanism: freeze container sizes
                this._toggleContainerSizes(true);

                // Spatial zone tracking: remember the parent folder if dragging from one
                this._dragContext = {
                    item: evt.item,
                    fromFolder: evt.from.closest(".at-folder"),
                    originalParent: evt.from,
                    uuid: evt.item.dataset.uuid,
                    placementId: evt.item.dataset.placementId,
                    ctrlKey: !!evt.originalEvent?.ctrlKey,
                    lastMousePos: null,
                    before: this._orderSignature(),
                    revision: TagManager.revision
                };

                const ownerDocument = list.ownerDocument;
                this._dragBadge = ownerDocument.createElement("div");
                this._dragBadge.className = "at-drag-badge";
                ownerDocument.body.append(this._dragBadge);
                this._suppressClickUntil = Infinity;
                this._dragController = new ownerDocument.defaultView.AbortController();
                for (const type of ["dragover", "pointermove", "mousemove", "touchmove"]) {
                    ownerDocument.addEventListener(type, e => this._trackDragPosition(e),
                        { capture: true, passive: true, signal: this._dragController.signal });
                }
                ownerDocument.addEventListener("keydown", e => {
                    if (e.key === "Control") { this._dragContext.ctrlKey = true; this._updateDragFeedback(); }
                    if (e.key !== "Escape") return;
                    e.stopPropagation();
                    this._cancelDrag();
                }, { capture: true, signal: this._dragController.signal });
                ownerDocument.addEventListener("keyup", e => {
                    if (e.key === "Control" && this._dragContext) { this._dragContext.ctrlKey = false; this._updateDragFeedback(); }
                }, { capture: true, signal: this._dragController.signal });
                this._trackDragPosition(evt.originalEvent);
                this._updateDragFeedback();
                ownerDocument.addEventListener("pointercancel", () => this._cancelDrag(),
                    { capture: true, signal: this._dragController.signal });
            },

            onEnd: async (evt) => {
                if (this._destroying || !this._dragContext) return;
                const context = this._dragContext;
                try {
                    if (evt.originalEvent?.type === "touchcancel") {
                        this._renderedRevision = -1;
                        return;
                    }
                    this._trackDragPosition(evt.originalEvent);
                    const dropFolder = context.dropFolder;
                    if (!dropFolder) this._applySpatialZonePosition(evt);
                    if (!context.ctrlKey && !dropFolder && context.before === this._orderSignature()) return;
                    const targetContainer = evt.item.parentElement;
                    const toParent = dropFolder?.dataset.placementId
                        ?? (targetContainer === this._elements.list ? "" : targetContainer.closest(".at-folder")?.dataset.placementId);
                    if (toParent === undefined || !this._elements.list.contains(targetContainer)) { this._renderedRevision = -1; return; }
                    const index = dropFolder ? undefined : [...targetContainer.children]
                        .filter(el => el.classList.contains("audio-tagger-item")).indexOf(evt.item);
                    this._isSaving = true;
                    this._sortables.forEach(sortable => sortable.option("disabled", true));
                    await TagManager.transferPalettePlacement({ placementId: context.placementId,
                        toParent, index, copy: context.ctrlKey }, context.revision);
                    // Copy/duplicate/no-op drops must rebuild the physically moved Sortable DOM too.
                    this._renderedRevision = -1;
                } catch (error) {
                    console.error("Audio Tagger | Could not save tag layout", error);
                    ui.notifications.error(game.i18n.localize("AUDIO_TAGGER.ErrorSaving"));
                    this._renderedRevision = -1;
                } finally {
                    this._isSaving = false;
                    this._cleanupDrag();
                    this._sortables.forEach(sortable => sortable.option("disabled", !!this._paletteQuery.trim()));
                    const pending = this._pendingRender;
                    this._pendingRender = null;
                    const html = pending || this._elements?.html;
                    // Sortable's onEnd callback isn't awaited by the library.
                    // Let it finish its own drop cleanup before replacing DOM.
                    queueMicrotask(() => {
                        if (this._elements && html?.isConnected) this._render(html);
                    });
                }
            }
        };

        config.onMove = (evt, originalEvent) => {
                this._trackDragPosition(originalEvent);
                this._clearDropIndicators();
                if (this._dragContext?.dropFolder) {
                    this._dragContext.dropFolder.classList.add("at-drop-target");
                    return false;
                }
                if (evt.dragged.contains(evt.to)) return false;
                const related = evt.related;
                // If moving over a folder
                if (related && related.classList.contains("at-folder")) {
                    const header = related.querySelector(".at-item-content");
                    if (header) {
                        const headerRect = header.getBoundingClientRect();
                        const mouseY = this._dragContext?.lastMousePos?.y;

                        // If mouse is below the header, we are targeting the children area.
                        // Prevent the folder swap to allow nested sortable to handle insertion.
                        if (mouseY > headerRect.bottom) {
                            return false;
                        }
                    }
                }
                evt.related?.classList.add(evt.willInsertAfter ? "at-insert-after" : "at-insert-before");
                evt.to.closest(".at-folder")?.classList.add("at-drop-target");
                return true;
        };
        if (!isRoot) {
            // Folder children: easier empty insertion
            config.emptyInsertThreshold = 8;
        }

        this._sortables.add(Sortable.create(container, config));
    }

    _cleanupDrag() {
        if (this._dragContext) this._suppressClickUntil = Date.now() + 350;
        this._dragBadge?.remove();
        this._dragBadge = null;
        this._clearDropIndicators();
        this._dragController?.abort();
        this._dragController = null;
        this._elements?.list?.classList.remove("is-dragging");
        this._toggleContainerSizes(false);
        this._dragContext = null;
    }

    _clearDropIndicators() {
        this._elements?.list?.querySelectorAll(".at-drop-target, .at-insert-before, .at-insert-after")
            .forEach(el => el.classList.remove("at-drop-target", "at-insert-before", "at-insert-after"));
    }

    _updateDragFeedback() {
        const ctx = this._dragContext;
        if (!ctx) return;
        if (this._dragBadge) {
            this._dragBadge.textContent = game.i18n.localize(ctx.ctrlKey ? "AUDIO_TAGGER.DragCopy" : "AUDIO_TAGGER.DragMove");
            const { x = 0, y = 0 } = ctx.lastMousePos || {};
            this._dragBadge.style.left = `${x + 14}px`;
            this._dragBadge.style.top = `${y + 14}px`;
        }
    }

    _cancelDrag() {
        const html = this._elements?.html;
        this._destroySortables();
        this._renderedRevision = -1;
        if (html?.isConnected) this._render(html);
    }

    _destroySortables() {
        this._destroying = true;
        // Sortable.destroy() ends without an event and leaves its body-level
        // fallback behind. Keep only this view's active clone for cancellation.
        const fallback = this._dragContext ? Sortable.ghost : null;
        try {
            this._cleanupDrag();
            for (const sortable of this._sortables) sortable.destroy();
            this._sortables.clear();
        } finally {
            fallback?.remove();
            this._destroying = false;
        }
    }

    /**
     * Toggle container sizes to freeze/unfreeze during drag.
     * @param {boolean} freeze - Whether to freeze (true) or unfreeze (false)
     * @private
     */
    _toggleContainerSizes(freeze) {
        if (freeze) {
            const containers = [this._elements.list, ...this._elements.list.querySelectorAll(".at-folder-children")];
            const measurements = containers.map(container => ({ container, rect: container.getBoundingClientRect() }));
            this._containerSizes.clear();
            measurements.forEach(({ container, rect }) => {
                this._containerSizes.set(container, {
                    minWidth: container.style.minWidth,
                    minHeight: container.style.minHeight
                });
                container.style.minWidth = `${rect.width}px`;
                container.style.minHeight = `${rect.height}px`;
            });
        } else {
            this._containerSizes.forEach((original, container) => {
                container.style.minWidth = original.minWidth || "";
                container.style.minHeight = original.minHeight || "";
            });
            this._containerSizes.clear();
        }
    }

    /**
     * Track mouse position during drag for spatial zone detection.
     * @param {MouseEvent} e - Mouse event
     * @private
     */
    _trackDragPosition(e) {
        if (!this._dragContext || !e) return;
        if (typeof e.ctrlKey === "boolean") this._dragContext.ctrlKey = e.ctrlKey;
        const pointer = e.touches?.[0] || e.changedTouches?.[0] || e;
        if (!Number.isFinite(pointer.clientX) || !Number.isFinite(pointer.clientY)) return;
        // Some native dragend events report a synthetic (0,0).
        if (e.type === "dragend" && !pointer.clientX && !pointer.clientY) return;
        this._dragContext.lastMousePos = { x: pointer.clientX, y: pointer.clientY };
        this._dragContext.dropFolder = null;
        const list = this._elements.list;
        for (const hit of list.ownerDocument.elementsFromPoint?.(pointer.clientX, pointer.clientY) || []) {
            const header = hit.closest(".at-item-content");
            const folder = header?.parentElement?.classList.contains("at-folder") ? header.parentElement
                : hit.closest(".at-folder-compact");
            if (folder && list.contains(folder) && !this._dragContext.item.contains(folder)) {
                this._dragContext.dropFolder = folder;
                break;
            }
        }
        this._clearDropIndicators();
        this._dragContext.dropFolder?.classList.add("at-drop-target");
        this._updateDragFeedback();
    }

    /**
     * Apply spatial zone positioning when element is dropped outside its parent folder.
     * Determines which zone (left/right/top/bottom) the element was dropped in
     * relative to the parent folder and repositions accordingly.
     * @param {Object} evt - SortableJS end event
     * @returns {Object|null} - Repositioning result or null if not applicable
     * @private
     */
    _applySpatialZonePosition(evt) {
        const ctx = this._dragContext;
        if (!ctx || !ctx.fromFolder) return null;

        const draggedItem = evt.item;
        const parentFolder = ctx.fromFolder;
        const mousePos = ctx.lastMousePos;
        if (!mousePos) return null;

        // Check if the item was dropped to the root level (outside folder)
        const currentParent = draggedItem.parentElement;
        const isNowInRoot = currentParent === this._elements.list;

        // Only apply spatial positioning if element moved from folder to root
        if (!isNowInRoot) return null;

        const folderRect = parentFolder.getBoundingClientRect();

        // Determine spatial zone based on mouse position relative to folder
        const zone = this._determineSpatialZone(mousePos, folderRect);

        if (!zone) return null;

        // Get root list for repositioning
        const list = this._elements.list;

        // Find position of parent folder in root list
        const rootItems = Array.from(list.querySelectorAll(":scope > .audio-tagger-item"))
            .filter(item => item !== draggedItem);
        const folderIndex = rootItems.indexOf(parentFolder);

        if (folderIndex === -1) return null;

        let targetPosition;

        switch (zone) {
            case "left":
            case "top":
                // Insert before parent folder
                targetPosition = folderIndex;
                break;
            case "right":
            case "bottom":
                // Insert after parent folder
                targetPosition = folderIndex + 1;
                break;
        }

        // For top/bottom zones, refine position based on horizontal alignment
        if (zone === "top" || zone === "bottom") {
            targetPosition = this._findBestHorizontalPosition(
                mousePos.x,
                rootItems,
                zone === "top" ? folderIndex : folderIndex + 1,
                zone === "top" ? "before" : "after",
                parentFolder
            );
        }

        // Perform the DOM move
        if (targetPosition >= rootItems.length) {
            list.appendChild(draggedItem);
        } else {
            const targetElement = rootItems[targetPosition];
            if (targetElement && targetElement !== draggedItem) {
                list.insertBefore(draggedItem, targetElement);
            }
        }

        return { zone, targetPosition };
    }

    /**
     * Determine which spatial zone the mouse is in relative to a folder.
     * @param {Object} mousePos - { x, y } mouse position
     * @param {DOMRect} folderRect - Folder bounding rect
     * @returns {string|null} - "left", "right", "top", "bottom", or null
     * @private
     */
    _determineSpatialZone(mousePos, folderRect) {
        const { x, y } = mousePos;

        // Check if mouse is inside the folder (no spatial zone applies)
        if (x >= folderRect.left && x <= folderRect.right &&
            y >= folderRect.top && y <= folderRect.bottom) {
            return null;
        }

        // Calculate distances to each edge
        const distLeft = folderRect.left - x;
        const distRight = x - folderRect.right;
        const distTop = folderRect.top - y;
        const distBottom = y - folderRect.bottom;

        // Determine dominant direction
        const maxHorizontal = Math.max(distLeft, distRight);
        const maxVertical = Math.max(distTop, distBottom);

        if (maxHorizontal > maxVertical) {
            // Horizontal dominates
            return distLeft > distRight ? "left" : "right";
        } else {
            // Vertical dominates
            return distTop > distBottom ? "top" : "bottom";
        }
    }

    /**
     * Find the best horizontal position for top/bottom zone drops.
     * Looks at elements in the row and finds the closest gap.
     * @param {number} mouseX - Mouse X position
     * @param {Array} rootItems - Array of root level items
     * @param {number} baseIndex - Starting index based on before/after parent
     * @param {string} direction - "before" or "after" parent folder
     * @param {HTMLElement} parentFolder - The parent folder being exited
     * @returns {number} - Target index for insertion
     * @private
     */
    _findBestHorizontalPosition(mouseX, rootItems, baseIndex, direction, parentFolder) {
        const folderIndex = rootItems.indexOf(parentFolder);
        const neighborIndex = direction === "before" ? folderIndex - 1 : folderIndex + 1;
        const neighbor = rootItems[neighborIndex];
        if (!neighbor || neighbor.classList.contains("at-folder")) return baseIndex;
        const rowTop = neighbor.getBoundingClientRect().top;
        const targetItems = [];
        const step = direction === "before" ? -1 : 1;
        for (let i = neighborIndex; i >= 0 && i < rootItems.length; i += step) {
            const item = rootItems[i];
            const rect = item.getBoundingClientRect();
            if (item.classList.contains("at-folder") || Math.abs(rect.top - rowTop) >= 20) break;
            targetItems.push({ item, rect, index: i });
        }
        targetItems.sort((a, b) => a.index - b.index);

        if (targetItems.length === 0) return baseIndex;

        // Find the gap closest to mouseX
        let bestIndex = baseIndex;
        let minDistance = Infinity;

        for (let i = 0; i <= targetItems.length; i++) {
            let gapX;
            if (i === 0) {
                // Before first item
                gapX = targetItems[0].rect.left;
            } else if (i === targetItems.length) {
                // After last item
                gapX = targetItems[targetItems.length - 1].rect.right;
            } else {
                // Between items
                gapX = (targetItems[i - 1].rect.right + targetItems[i].rect.left) / 2;
            }

            const distance = Math.abs(mouseX - gapX);
            if (distance < minDistance) {
                minDistance = distance;
                if (i === 0) {
                    bestIndex = targetItems[0].index;
                } else {
                    bestIndex = targetItems[i - 1].index + 1;
                }
            }
        }

        // Ensure we respect the direction constraint
        if (direction === "before" && bestIndex > folderIndex) {
            bestIndex = folderIndex;
        } else if (direction === "after" && bestIndex <= folderIndex) {
            bestIndex = folderIndex + 1;
        }

        return bestIndex;
    }

    _orderSignature() {
        const list = this._elements.list;
        return JSON.stringify([...list.querySelectorAll(".audio-tagger-item")].map(item =>
            [item.dataset.placementId, item.parentElement.closest(".at-folder")?.dataset.placementId]));
    }

    /**
     * Save the current DOM hierarchy to settings.
     * @private
     */
    _readLayout() {
        const groups = {}, placements = TagManager.getPalettePlacements();
        const list = this._elements.list;
        for (const container of [list, ...list.querySelectorAll(".at-folder-children")]) {
            const parentId = container === list ? "" : container.closest(".at-folder").dataset.placementId;
            groups[parentId] = [...container.children].filter(child => child.classList.contains("audio-tagger-item"))
                .map(child => child.dataset.placementId);
            groups[parentId].forEach((id, order) => {
                if (placements[id]) Object.assign(placements[id], { parentId, order });
            });
        }
        return { groups, placements };
    }
}
