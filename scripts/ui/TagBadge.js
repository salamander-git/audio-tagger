/** Shared tag label for saved assignments, the playing section and Wizard drafts. */
export function tagBadge(ownerDocument, data, uuid) {
    const span = ownerDocument.createElement("span");
    span.className = "audio-tagger-assigned-tag";
    span.style.backgroundColor = data.backgroundColor;
    span.style.color = data.textColor;
    span.title = data.name;
    span.dataset.tagUuid = uuid;

    // Add icon if present
    if (data.icon) {
        const iconSpan = ownerDocument.createElement("span");
        iconSpan.className = "at-tag-icon";
        iconSpan.textContent = data.icon;
        span.appendChild(iconSpan);
    }

    const nameSpan = ownerDocument.createElement("span");
    nameSpan.textContent = data.name;
    span.appendChild(nameSpan);

    return span;
}
