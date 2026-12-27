import { tagBadge } from "./TagBadge.js";
import { TagAssignmentManager } from "../features/TagAssignmentManager.js";
import { TagManager } from "../core/TagManager.js";
import { TagWizard } from "../features/TagWizard.js";
import { toElement } from "../core/constants.js";

/**
 * Renders assigned tags for playlists and sounds in PlaylistDirectory.
 * Retains unchanged tag nodes across Foundry's partial renders.
 */
export class DirectoryTagRenderer {
    /**
     * Render tags for all playlists and sounds.
     * Called from renderPlaylistDirectory hook.
     * @param {HTMLElement} html - Directory container
     */
    static render(html) {
        const element = toElement(html);

        // Render tags in playlist directory
        for (const playlistEl of element.querySelectorAll(".playlist")) {
            const playlistId = playlistEl.dataset.entryId;
            const playlist = game.playlists.get(playlistId);
            if (!playlist) continue;

            this._renderTags(playlistEl, playlist, ":scope > .playlist-header");

            for (const soundEl of playlistEl.querySelectorAll(".sound")) {
                const soundId = soundEl.dataset.soundId;
                const sound = playlist.sounds.get(soundId);
                if (sound) {
                    this._renderTags(soundEl, sound, ":scope > header");
                }
            }
        }

        // Render tags in currently-playing section
        this._renderPlayingSection(element);
    }

    /**
     * Render tags for currently playing sounds.
     * Shows both sound tags and parent playlist tags.
     * @param {HTMLElement} element - Directory container
     * @private
     */
    static _renderPlayingSection(element) {
        const playingSection = element.querySelector(".currently-playing");
        if (!playingSection) return;

        for (const soundEl of playingSection.querySelectorAll(".sound")) {
            const soundUuid = soundEl.dataset.soundUuid;
            if (!soundUuid) continue;

            const sound = fromUuidSync(soundUuid);
            if (!sound) continue;

            // Get tags from both sound and parent playlist
            const soundTags = TagAssignmentManager.getAssignedTags(sound);
            const playlistTags = TagAssignmentManager.getAssignedTags(sound.parent);
            const allTags = [...playlistTags, ...soundTags];

            // Remove duplicates by UUID
            const seen = new Set();
            const uniqueTags = allTags.filter(tag => !seen.has(tag.uuid) && seen.add(tag.uuid));

            // Try .sound-playback first (Foundry v13), fallback to .sound-name
            this._renderTagsSimple(soundEl, uniqueTags, ".sound-playback");
        }
    }

    /**
     * Render tags for a single document.
     * Uses differential updates to minimize DOM operations.
     * @param {HTMLElement} element - DOM element
     * @param {Document} doc - Playlist or PlaylistSound
     * @param {string} anchorSelector - Where to insert
     * @private
     */
    static _renderTags(element, doc, anchorSelector) {
        const assignments = TagAssignmentManager.getAssignedTags(doc);
        let container = element.querySelector(":scope > .audio-tagger-assigned-tags");

        // Skip containers managed by Tag Wizard (have document-uuid attribute)
        // They will be handled by TagAutocomplete
        if (container && container.dataset.documentUuid && TagWizard.isWizardActive()) {
            return;
        }

        // If no assignments, remove container and exit
        if (assignments.length === 0) {
            if (container) container.remove();
            return;
        }

        const anchor = element.querySelector(anchorSelector);
        if (!anchor) return;

        // Create container if it doesn't exist
        if (!container) {
            container = element.ownerDocument.createElement("div");
            container.className = "audio-tagger-assigned-tags";
            anchor.insertAdjacentElement("afterend", container);
        }

        const signature = JSON.stringify(assignments.map(a => {
            const data = TagManager.getTag(a.uuid) || a.snapshot;
            return [a.uuid, data?.name, data?.icon, data?.backgroundColor, data?.textColor];
        }));
        if (container.dataset.signature === signature) return;
        container.dataset.signature = signature;
        container.replaceChildren();
        for (const assignment of assignments) {
            const tagEl = this._createTagElement(assignment, doc, element.ownerDocument);
            if (tagEl) container.appendChild(tagEl);
        }
    }

    /**
     * Render tags without remove buttons (for currently-playing section).
     * @param {HTMLElement} element - DOM element
     * @param {Array} assignments - Tag assignments
     * @param {string} anchorSelector - Where to insert
     * @private
     */
    static _renderTagsSimple(element, assignments, anchorSelector) {
        let container = element.querySelector(":scope > .audio-tagger-assigned-tags");
        if (!assignments?.length) { container?.remove(); return; }

        const anchor = element.querySelector(anchorSelector) || element.querySelector(".sound-name");
        if (!anchor) return;

        if (!container) {
            container = element.ownerDocument.createElement("div");
            container.className = "audio-tagger-assigned-tags";
        }
        if (anchor.nextElementSibling !== container) anchor.after(container);
        const signature = JSON.stringify(assignments.map(assignment => {
            const data = TagManager.getTag(assignment.uuid) || assignment.snapshot;
            return [assignment.uuid, data?.name, data?.icon, data?.backgroundColor, data?.textColor];
        }));
        if (container.dataset.signature === signature) return;
        container.dataset.signature = signature;
        container.replaceChildren();

        for (const assignment of assignments) {
            const tag = TagManager.getTag(assignment.uuid);
            const data = tag || assignment.snapshot;
            if (!data) continue;

            container.appendChild(tagBadge(element.ownerDocument, data, assignment.uuid));
        }

    }

    /**
     * Create a single tag element (for use by TagAutocomplete).
     * @param {object} assignment - Tag assignment with uuid
     * @param {Document} [doc] - Optional document for remove button
     * @returns {HTMLElement|null}
     */
    static _createTagElement(assignment, doc = null, ownerDocument = document) {
        const tag = TagManager.getTag(assignment.uuid);
        const data = tag || assignment.snapshot;
        if (!data) return null;

        const span = tagBadge(ownerDocument, data, assignment.uuid);

        // Remove button (GM only, if document provided)
        if (doc && game.user.isGM) {
            const btn = ownerDocument.createElement("i");
            btn.className = "fas fa-times remove-tag";
            btn.title = game.i18n.localize("AUDIO_TAGGER.RemoveAssignment");
            btn.addEventListener("click", async (e) => {
                e.preventDefault();
                e.stopPropagation();
                // If Tag Wizard is active, use its method to avoid re-render
                if (TagWizard.isWizardActive()) {
                    TagWizard.removeTagFromDocument(doc.uuid, assignment.uuid);
                } else {
                    await TagAssignmentManager.unassignTag(doc, assignment.uuid);
                }
                // Show notification
                if (TagManager.areNotificationsEnabled()) {
                    ui.notifications.info(game.i18n.format("AUDIO_TAGGER.TagRemovedFromDocument", {
                        tag: data.name,
                        document: doc.name
                    }));
                }
            });
            span.appendChild(btn);
        }

        return span;
    }
}
