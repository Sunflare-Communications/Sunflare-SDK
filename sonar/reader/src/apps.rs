//! The players' ids (Windows' app user model ids, MPRIS bus names, Android packages) as names people know. The rules are
//! the page's (33-linked-services.js), one for one: the switches in Settings -> Media Presence -> Apps go by them.

/// resolveMediaSourceLabel: the player behind a session id, on every platform's id shape; "Music" for one unknown.
pub fn resolve_label(app_id: &str) -> &'static str {
    let s = app_id.to_lowercase();
    let has = |n: &str| s.contains(n);
    if has("spotify") {
        "Spotify"
    } else if has("music.youtube") || has("youtubemusic") || has("youtube.music") {
        "YouTube Music"
    } else if has("soundcloud") {
        "SoundCloud"
    } else if has("amazonmusic") || has("amazon.music") || has("amazon.mp3") {
        "Amazon Music"
    } else if has("tidal") {
        "Tidal"
    } else if has("deezer") {
        "Deezer"
    } else if has("pandora") {
        "Pandora"
    } else if has("chrome") {
        "Chrome"
    } else if has("msedge") || has("microsoftedge") || has("emmx") || has("edgemac") {
        "Edge"
    } else if has("firefox") {
        "Firefox"
    } else if has("sbrowser") {
        "Samsung Internet"
    } else if has("safari") {
        "Safari"
    } else if has("vlc") {
        "VLC"
    } else if has("apple.music") || has("applemusic") || has("apple.android.music") {
        "Apple Music"
    } else if has("wmplayer") || has("windowsmediaplayer") || has("groove") {
        "Windows Media Player"
    } else if has("hulu") {
        "Hulu"
    } else if has("disneyplus") || has("disney.plus") || has("disney+") {
        "Disney+"
    } else if has("crunchyroll") {
        "Crunchyroll"
    } else {
        "Music"
    }
}

/// richPresenceAppId: an MPRIS player's per-run ".instance..." ending dropped.
pub fn app_id_clean(app_id: &str) -> String {
    // the first ".instance" whose ending is all [\w.-], like the page's /\.instance[\w.-]*$/i
    let lower = app_id.to_ascii_lowercase();
    for (i, _) in lower.match_indices(".instance") {
        if lower[i + ".instance".len()..].chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '.' || c == '-') {
            return app_id[..i].to_string();
        }
    }
    app_id.to_string()
}

/// richPresenceAppName: what an unknown app is called in the list (a Store app's id is Package_publisher!App).
pub fn app_name(id: &str) -> String {
    let s = id.rsplit('!').next().unwrap_or(id);
    // (one without it can end anywhere in a letter: "electron.app.\u{6d1b}\u{96ea}")
    let s = match s.len().checked_sub(4).and_then(|at| s.split_at_checked(at)) {
        Some((stem, end)) if !stem.is_empty() && end.eq_ignore_ascii_case(".exe") => stem,
        _ => s,
    };
    if s.is_empty() { "An app".into() } else { s.to_string() }
}

/// A player's name to show: the one people know, else what its id says.
pub fn name(app_id: &str) -> String {
    match resolve_label(app_id) {
        "Music" => app_name(&app_id_clean(app_id)),
        label => label.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_people_know() {
        assert_eq!(name("SpotifyAB.SpotifyMusic_zpdnekdrzrea0!Spotify"), "Spotify");
        assert_eq!(name("firefox.instance_1_29"), "Firefox");
        assert_eq!(name("foobar2000.exe"), "foobar2000");
        for other in ["electron.app.\u{6d1b}\u{96ea}\u{97f3}\u{4e50}", "\u{97f3}\u{4e50}", "\u{e9}xe", ".exe"] {
            assert_eq!(name(other), other);
        }
        assert_eq!(name("\u{97f3}\u{4e50}.EXE"), "\u{97f3}\u{4e50}");
        assert_eq!(name("mpv.instance42"), "mpv");
    }
}
