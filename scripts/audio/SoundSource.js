// Match PlaylistSound.context, including an inherited Playlist channel.
export const getSoundChannel = doc => (doc.channel || doc.parent?.channel) ?? "music";
export const soundSource = doc => ({ path: doc.path, channel: getSoundChannel(doc), context: doc.context });
export const matchesSoundSource = (doc, source) => !!doc?.path && doc.path === source.path
    && getSoundChannel(doc) === source.channel && doc.context === source.context;
