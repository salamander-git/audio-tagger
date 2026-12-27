import { TagManager } from "../core/TagManager.js";
import { TagAssignmentManager } from "../features/TagAssignmentManager.js";
import { SearchIntegration } from "../features/SearchIntegration.js";
import { FoundryCompat } from "../core/FoundryCompat.js";

/** Persist a directory's search across replacement of the native header or list. */
export class AudioSearchChips {
    filters = new Set();
    _audioFilterSignature = null;
    _audioFilterBar = null;
    _audioSearchInput = null;
    _audioSearchText = "";
    _audioInputListener = null;
    _audioSearchRevision = null;
    _audioSearchList = null;

    destroy() {
        this._audioSearchInput?.removeEventListener("input", this._audioInputListener);
        this._audioSearchInput = null;
        this.html?.querySelector(".at-audio-filters")?.remove();
        SearchIntegration.clearFilters(this._app);
        this.html = null;
        this._audioFilterBar = null;
        this._audioSearchList = null;
    }

    render(app, html) {
        this._app = app;
        this.html = html;
        for (const uuid of this.filters) if (!TagManager.getTag(uuid)) this.filters.delete(uuid);
        SearchIntegration.setFilters(this._app, this.filters);
        const input = html.querySelector('input[name="search"]');
        if (!input) return;
        const inputChanged = input !== this._audioSearchInput;
        if (inputChanged) {
            if (this._audioSearchInput) {
                this._audioSearchText = this._audioSearchInput.value;
                this._audioSearchInput.removeEventListener("input", this._audioInputListener);
                input.value = this._audioSearchText;
            } else this._audioSearchText = input.value;
            this._audioSearchInput = input;
            this._audioInputListener = () => { this._audioSearchText = input.value; };
            input.addEventListener("input", this._audioInputListener);
        }
        const tags = [...this.filters].map(uuid => TagManager.getTag(uuid));
        const signature = JSON.stringify(tags.map(tag => [tag.uuid, tag.name, tag.backgroundColor, tag.textColor]));
        const changed = signature !== this._audioFilterSignature;
        let bar = html.querySelector(".at-audio-filters");
        // Foundry may preserve markup by cloning it, which does not preserve
        // our event listeners. Rebind cloned bars instead of keeping inert chips.
        const missing = tags.length > 0 && (!bar || bar !== this._audioFilterBar);
        if (!tags.length) { bar?.remove(); this._audioFilterBar = null; }
        else {
            if (!bar) {
                bar = html.ownerDocument.createElement("div");
                bar.className = "at-audio-filters";
            }
            if (changed || missing) {
                bar.replaceChildren();
                for (const tag of tags) {
                    const chip = html.ownerDocument.createElement("button");
                    chip.type = "button";
                    chip.className = "at-audio-filter";
                    chip.textContent = tag.name + " ×";
                    chip.title = game.i18n.localize("AUDIO_TAGGER.RemoveAudioFilter");
                    chip.style.backgroundColor = tag.backgroundColor;
                    chip.style.color = tag.textColor;
                    chip.addEventListener("click", event => {
                        event.stopPropagation(); this.filters.delete(tag.uuid); this.render(this._app, this.html);
                    });
                    bar.append(chip);
                }
                const clear = html.ownerDocument.createElement("button");
                clear.type = "button"; clear.className = "at-clear-audio-filters";
                clear.textContent = game.i18n.localize("AUDIO_TAGGER.ClearAudioFilters");
                clear.addEventListener("click", event => {
                    event.stopPropagation(); this.filters.clear(); this.render(this._app, this.html);
                });
                bar.append(clear);
            }
            // Keep filters outside Foundry's replaceable header part.
            const anchor = input.closest(".directory-header") || input.closest("search, .header-search")
                || (input.parentElement === html ? input : input.parentElement);
            if (anchor.nextElementSibling !== bar) anchor.after(bar);
            this._audioFilterBar = bar;
        }
        const revision = JSON.stringify([TagManager.getWorldState().version, TagAssignmentManager.revision]);
        const list = html.querySelector(".directory-list");
        const needsSearch = (changed || inputChanged || list !== this._audioSearchList || revision !== this._audioSearchRevision)
            && !SearchIntegration.isSearchApplied(this._app, list);
        const hadFilters = this._audioFilterSignature && this._audioFilterSignature !== "[]";
        this._audioFilterSignature = signature;
        this._audioSearchRevision = revision;
        this._audioSearchList = list;
        if (needsSearch && (input.value || tags.length || hadFilters)) this._refreshAudioSearch();
    }

    _refreshAudioSearch() {
        const input = this.html.querySelector('input[name="search"]');
        if (input) FoundryCompat.refreshAudioSearch(this._app, input, this.html);
    }
}
