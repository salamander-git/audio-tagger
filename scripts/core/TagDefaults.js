import { normalizeTagData, validTagId } from "./TagData.js";

export const DEFAULT_PRESETS = [
    "#ff595e", "#ffca3a", "#8ac926", "#1982c4",
    "#6a4c93", "#ff924c", "#e76f51", "#2a9d8f",
    "#264653", "#f4a261", "#e9c46a", "#a8dadc"
];

export const DEFAULT_TAGS = [
    { name: "Ambient", icon: "🎵", backgroundColor: "#E1E7EF", textColor: "#1A1F26" },
    { name: "Exploration", icon: "🏃", backgroundColor: "#D9E8C8", textColor: "#2B3D1F" },
    { name: "Tension", icon: "😤", backgroundColor: "#F6D9C5", textColor: "#3A1C14" },
    { name: "Danger", icon: "⚠️", backgroundColor: "#B83E3E", textColor: "#FFFFFF" },
    { name: "Mystery", icon: "🤔", backgroundColor: "#5C5A7A", textColor: "#F4F1FA" },
    { name: "Dark", icon: "🌙", backgroundColor: "#1B1B1B", textColor: "#E5E5E5" },
    { name: "Battle", icon: "⚔️", backgroundColor: "#8B1A1A", textColor: "#FFFFFF" },
    { name: "Chase", icon: "💨", backgroundColor: "#F0B429", textColor: "#2C1A00" },
    { name: "Stealth", icon: "👤", backgroundColor: "#2E3A3F", textColor: "#D7E5EA" },
    { name: "Investigation", icon: "🔍", backgroundColor: "#C9D3E7", textColor: "#1C2633" },
    { name: "Ritual", icon: "🔮", backgroundColor: "#6A2E6A", textColor: "#F9EAFE" },
    { name: "Epic", icon: "🏆", backgroundColor: "#F7E7A1", textColor: "#3C3300" },
    { name: "Forest", icon: "🌲", backgroundColor: "#3E6B47", textColor: "#E6F5E9" },
    { name: "Dungeon", icon: "🗿", backgroundColor: "#2A2A33", textColor: "#CFCFE1" },
    { name: "City", icon: "🏠", backgroundColor: "#D6CEC2", textColor: "#2C2622" },
    { name: "Tavern", icon: "🍺", backgroundColor: "#A57A52", textColor: "#F3EDE6" },
    { name: "Wilderness", icon: "🌳", backgroundColor: "#6E8F4C", textColor: "#F0F7E8" },
    { name: "Ruins", icon: "🏚️", backgroundColor: "#7A7169", textColor: "#F3F1EE" },
    { name: "Mountains", icon: "⛰️", backgroundColor: "#8DA3B8", textColor: "#1F2A33" },
    { name: "Desert", icon: "🏜️", backgroundColor: "#E4C289", textColor: "#3C2D14" },
    { name: "Ocean", icon: "🌊", backgroundColor: "#2C587C", textColor: "#D4EAF8" },
    { name: "Arcane", icon: "✨", backgroundColor: "#5F4DA8", textColor: "#EFEAFE" },
    { name: "Divine", icon: "☀️", backgroundColor: "#FFF2D9", textColor: "#3C3010" },
    { name: "Eldritch", icon: "👁️", backgroundColor: "#1A2632", textColor: "#BFD6E8" },
    { name: "Dream", icon: "💭", backgroundColor: "#B9A9E6", textColor: "#2A1F47" },
    { name: "Calm", icon: "😌", backgroundColor: "#DFF4F2", textColor: "#153C39" },
    { name: "Hopeful", icon: "🌈", backgroundColor: "#F5F0C6", textColor: "#3A3A10" },
    { name: "Sad", icon: "😢", backgroundColor: "#93A2B8", textColor: "#1F272F" },
    { name: "Suspense", icon: "😱", backgroundColor: "#EFE3B8", textColor: "#332B0F" },
    { name: "Heroic", icon: "🦸", backgroundColor: "#FFD66B", textColor: "#3C2E00" },
    { name: "Horror", icon: "💀", backgroundColor: "#1A0D0D", textColor: "#FBEAEA" }
];

export function needsMigration(tags) {
    if (Array.isArray(tags)) return true;
    return Object.values(tags).some(tag =>
        tag.text !== undefined || tag.bg !== undefined || tag.color !== undefined
    );
}

export function migrateTags(tags) {
    const newTags = {};
    const source = Array.isArray(tags) ? tags : Object.values(tags);

    source.forEach((tag, index) => {
        const uuid = validTagId(tag.uuid) ? tag.uuid : `Tag.${foundry.utils.randomID()}`;
        newTags[uuid] = {
            uuid,
            ...normalizeTagData({ ...tag, name: tag.name || tag.text || "Unnamed",
                backgroundColor: tag.backgroundColor || tag.bg, textColor: tag.textColor || tag.color }),
            order: tag.order ?? index,
            createdAt: tag.createdAt || Date.now(),
            updatedAt: Date.now()
        };
    });

    return newTags;
}
