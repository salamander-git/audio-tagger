import { normalizeHexColor, DEFAULT_BG_COLOR, DEFAULT_TEXT_COLOR } from "./constants.js";

/** Validate data at storage/import boundaries, independently of the editor UI. */
export function validTagId(value) {
    return typeof value === "string" && value.length > 0 && value.length <= 256
        && value !== "prototype" && !Object.hasOwn(Object.prototype, value);
}

export function normalizeTagData(data) {
    if (!data || typeof data.name !== "string" || !data.name.trim() || data.name.length > 256) {
        throw new TypeError("Invalid tag name");
    }
    return {
        name: data.name.trim(),
        icon: typeof data.icon === "string" ? data.icon.slice(0, 128) : "",
        isFolder: Boolean(data.isFolder),
        backgroundColor: normalizeHexColor(data.backgroundColor, DEFAULT_BG_COLOR),
        textColor: normalizeHexColor(data.textColor, DEFAULT_TEXT_COLOR)
    };
}
