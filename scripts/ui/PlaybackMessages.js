/** Localize interactive playback failures without exposing technical diagnostics in the form. */
export function playbackErrorText(error) {
    const message = String(error?.message ?? error);
    const patterns = [
        [/PCM budget/, "ErrorMemory"], [/A–B requires buffered/, "ErrorStreamLoop"],
        [/shorter than one decoded sample|too short at this sample rate/, "ErrorSampleRange"],
        [/Clip boundaries|Loop fade exceeds|Invalid clip |Invalid loop switch/, "ErrorBounds"],
        [/Seek must stay|Invalid seek position/, "ErrorSeek"],
        [/duration changed|duration is unavailable|duration unavailable|Sound unavailable|Playlist unavailable|no available sounds|sound.*(?:changed|available)/i, "ErrorUnavailable"],
        [/v14|permission|GM.*required/, "ErrorPermission"]
    ];
    const text = key => game.i18n.localize(`AUDIO_TAGGER.Player.${key}`);
    const local = ["Loading", "MarkUnavailable", "SaveSourceFirst", "SaveSoundFirst", "ErrorTime", "ErrorBusy", "ErrorSavedSuperseded", "ErrorPermission"]
        .find(key => text(key) === message);
    return text(local ?? patterns.find(([pattern]) => pattern.test(message))?.[1] ?? "Error");
}
