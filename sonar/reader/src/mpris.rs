//! Linux's reader: the media players on the session bus (MPRIS), listened to straight from here. A player says itself
//! what changed (PropertiesChanged, Seeked), so a new song, play or pause and a seek arrive at once; between changes the
//! only traffic is one question a beat, for the place of the one that plays and what else it says by then. Main asks playerctl instead, about ten
//! programs started every 5 seconds, and has the news up to 5 seconds late.
//!
//! Which player is shown is main's rule (pick_best_player): the first that plays, else the first that's paused, passing
//! over the apps switched off; and, as on Windows, one without a title.

use web_time::Instant;

use super::{Controls, Media};

const ART_MAX: u64 = 8 * 1024 * 1024;

/// A player and what it last said of itself.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Player {
    /// Its name on the bus after org.mpris.MediaPlayer2. (playerctl's name for it), and the connection that has it.
    pub name: String,
    pub owner: String,
    pub status: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub art: String,
    pub length_us: i64,
    pub rate: f64,
    pub shuffle: Option<bool>,
    pub repeat: Option<String>,
    /// CanPause, CanPlay, CanGoNext, CanGoPrevious (a player that doesn't say may).
    pub can: [Option<bool>; 4],
    /// Its place, and when that was true.
    pub place: Option<(i64, Instant)>,
}

impl Player {
    fn playing(&self) -> bool {
        self.status == "Playing"
    }

    /// Its place now, in microseconds, and how long ago it gave it.
    fn place_now(&self, now: Instant) -> i64 {
        let Some((at, then)) = self.place else { return 0 };
        if !self.playing() {
            return at;
        }
        let rate = if self.rate > 0. { self.rate } else { 1. };
        at + (now.saturating_duration_since(then).as_micros() as f64 * rate) as i64
    }

    pub fn media(&self, now: Instant) -> Media {
        let can = |i: usize| self.can[i].unwrap_or(true);
        Media {
            playing: self.playing(),
            title: self.title.clone(),
            artist: self.artist.clone(),
            album: self.album.clone(),
            app_id: self.name.clone(),
            position_ms: (self.place_now(now) as f64 / 1000.).round() as i64,
            // worked out for now
            position_age_ms: 0,
            duration_ms: (self.length_us as f64 / 1000.).round() as i64,
            rate: if self.rate > 0. { self.rate } else { 1. },
            controls: Controls {
                shuffle_active: self.shuffle == Some(true),
                repeat: self.repeat.clone().unwrap_or_else(|| "None".into()),
                pause: can(0),
                play: can(1),
                next: can(2),
                previous: can(3),
                shuffle: self.shuffle.is_some(),
                repeat_enabled: self.repeat.is_some(),
            },
        }
    }

    /// It stops, or starts: its place is counted from where it is now.
    pub fn set_status(&mut self, status: String, now: Instant) {
        if self.place.is_some() {
            self.place = Some((self.place_now(now), now));
        }
        self.status = status;
    }
}

/// Whether an app is switched off, by its name without the per-run .instance ending, any case.
fn skipped(name: &str, skip: &[String]) -> bool {
    let base = name.split(".instance").next().unwrap_or(name).to_lowercase();
    skip.iter().any(|s| s.to_lowercase() == base)
}

pub fn best<'a>(players: &'a [Player], skip: &[String]) -> Option<&'a Player> {
    let mut of = players.iter().filter(|p| !p.title.is_empty() && !skipped(&p.name, skip));
    of.clone().find(|p| p.playing()).or_else(|| of.find(|p| p.status == "Paused"))
}

/// The art when the player names a picture file (file://, its %-escapes undone) of a type the page shows.
pub fn art(url: &str) -> Option<(String, Vec<u8>)> {
    let path = url.strip_prefix("file://")?;
    let b = path.as_bytes();
    let mut raw = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        let hex = |c: u8| (c as char).to_digit(16).map(|d| d as u8);
        match (b[i], b.get(i + 1).copied().and_then(hex), b.get(i + 2).copied().and_then(hex)) {
            (b'%', Some(h), Some(l)) => {
                raw.push(h * 16 + l);
                i += 3;
            }
            (c, _, _) => {
                raw.push(c);
                i += 1;
            }
        }
    }
    let path = String::from_utf8(raw).ok()?;
    let size = std::fs::metadata(&path).ok().filter(|m| m.is_file())?.len();
    if size == 0 || size > ART_MAX {
        return None;
    }
    let bytes = std::fs::read(&path).ok()?;
    // by its name, else by what it is (Firefox and others name theirs without an ending)
    let ext = path.rsplit('/').next().and_then(|f| f.rsplit_once('.')).map(|e| e.1.to_ascii_lowercase());
    let mime = match ext.as_deref() {
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        _ if bytes.starts_with(b"\x89PNG\r\n") => "image/png",
        _ if bytes.starts_with(&[0xff, 0xd8, 0xff]) => "image/jpeg",
        _ if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") => "image/webp",
        _ => return None,
    };
    Some((mime.to_string(), bytes))
}

#[cfg(target_os = "linux")]
pub use bus::{control, start};

#[cfg(target_os = "linux")]
mod bus {
    use std::collections::HashMap;
    use std::time::{Duration, Instant};

    use futures::channel::mpsc as fmpsc;
    use futures::{FutureExt, StreamExt as _};
    use zbus::message::Type;
    use zbus::zvariant::{OwnedValue, Value};
    use zbus::{Connection, MatchRule, MessageStream, fdo};

    use super::super::{Media, Msg, Report};
    use super::{Player, art, best};

    const PREFIX: &str = "org.mpris.MediaPlayer2.";
    const PATH: &str = "/org/mpris/MediaPlayer2";
    const PLAYER: &str = "org.mpris.MediaPlayer2.Player";
    const PROPS: &str = "org.freedesktop.DBus.Properties";
    /// Reports of a burst (a track change says several things) go out as one, this soon after the first.
    const SOON: Duration = Duration::from_millis(15);
    /// A new song's player is asked again this soon: VLC guesses the length of some files, and puts it right within
    /// moments without a word.
    const AGAIN: Duration = Duration::from_millis(1000);
    /// ... and then goes on by a hair for as long as it plays: a length this close to the one it gave is the same.
    const HAIR_US: i64 = 1_000_000;
    /// A song without a cover is said to have none after this long, as on Windows: Chrome names it a moment later.
    const COVER: Duration = Duration::from_millis(2500);
    /// An end or a pause has to last this long: between two songs some players stop for a moment.
    const SURE: Duration = Duration::from_millis(40);

    pub fn start(beat: Duration, skip: Vec<String>, rx: fmpsc::UnboundedReceiver<Msg>, out: fmpsc::UnboundedSender<Report>) -> Option<()> {
        std::thread::Builder::new()
            .name("sonar".into())
            .spawn(move || {
                if let Err(e) = async_io::block_on(run(beat, skip, rx, out)) {
                    log::warn!("sonar: the media players can't be listened to ({e})");
                }
            })
            .ok()
            .map(|_| ())
    }

    fn text(v: &Value) -> String {
        match v {
            Value::Value(v) => text(v),
            Value::Str(s) => s.to_string(),
            Value::ObjectPath(s) => s.to_string(),
            // the artists: one after another
            Value::Array(a) => a.iter().map(text).filter(|s| !s.is_empty()).collect::<Vec<_>>().join(", "),
            _ => String::new(),
        }
    }

    fn whole(v: &Value) -> i64 {
        match v {
            Value::Value(v) => whole(v),
            Value::I64(n) => *n,
            Value::U64(n) => *n as i64,
            Value::I32(n) => *n as i64,
            Value::U32(n) => *n as i64,
            Value::F64(n) if n.is_finite() => *n as i64,
            // (some players give the length as text)
            Value::Str(s) => s.parse().unwrap_or(0),
            _ => 0,
        }
    }

    fn flag(v: &Value) -> Option<bool> {
        match v {
            Value::Value(v) => flag(v),
            Value::Bool(b) => Some(*b),
            _ => None,
        }
    }

    /// What a player says of itself, or has changed. Whether its song is another one (its place then starts anew).
    pub(super) fn take(p: &mut Player, said: &HashMap<String, OwnedValue>, now: Instant) -> bool {
        let mut another = false;
        for (k, v) in said {
            match k.as_str() {
                "PlaybackStatus" => p.set_status(text(v), now),
                "Metadata" => {
                    let Value::Dict(d) = &**v else { continue };
                    let was = (std::mem::take(&mut p.title), std::mem::take(&mut p.artist));
                    let length = p.length_us;
                    p.album.clear();
                    p.art.clear();
                    p.length_us = 0;
                    for (k, v) in d.iter() {
                        match text(k).as_str() {
                            "xesam:title" => p.title = text(v),
                            "xesam:artist" => p.artist = text(v),
                            "xesam:album" => p.album = text(v),
                            "mpris:artUrl" => p.art = text(v),
                            "mpris:length" => p.length_us = whole(v).max(0),
                            _ => {}
                        }
                    }
                    let new = was != (p.title.clone(), p.artist.clone());
                    if !new && length > 0 && p.length_us > 0 && (p.length_us - length).abs() < HAIR_US {
                        p.length_us = length;
                    }
                    another |= new;
                }
                "Shuffle" => p.shuffle = flag(v),
                "LoopStatus" => p.repeat = Some(text(v)).filter(|s| !s.is_empty()),
                "Rate" => {
                    if let Value::F64(r) = &**v {
                        p.rate = *r;
                    }
                }
                "CanPause" => p.can[0] = flag(v),
                "CanPlay" => p.can[1] = flag(v),
                "CanGoNext" => p.can[2] = flag(v),
                "CanGoPrevious" => p.can[3] = flag(v),
                "Position" => p.place = Some((whole(v), now)),
                _ => {}
            }
        }
        another
    }

    /// A player's answer, waited for at most a second.
    async fn ask<B: serde::Serialize + zbus::zvariant::DynamicType>(conn: &Connection, to: &str, what: &str, body: &B) -> Option<zbus::Message> {
        let mut answer = std::pin::pin!(conn.call_method(Some(to), PATH, Some(PROPS), what, body).fuse());
        let mut late = std::pin::pin!(FutureExt::fuse(async_io::Timer::after(Duration::from_secs(1))));
        futures::select! {
            m = answer => m.ok(),
            _ = late => None,
        }
    }

    async fn place(conn: &Connection, p: &mut Player) {
        if let Some(m) = ask(conn, &p.owner, "Get", &(PLAYER, "Position")).await {
            if let Ok(v) = m.body().deserialize::<OwnedValue>() {
                p.place = Some((whole(&v), Instant::now()));
            }
        }
    }

    /// Its place, which it doesn't tell of itself, and the rest with it.
    async fn look(conn: &Connection, p: &mut Player) {
        if let Some(m) = ask(conn, &p.owner, "GetAll", &(PLAYER,)).await {
            if let Ok(said) = m.body().deserialize::<HashMap<String, OwnedValue>>() {
                take(p, &said, Instant::now());
                if said.contains_key("Position") {
                    return;
                }
            }
        }
        place(conn, p).await;
    }

    /// Everything a player says of itself.
    async fn meet(conn: &Connection, name: &str, owner: &str) -> Option<Player> {
        let name = name.strip_prefix(PREFIX)?;
        // (playerctld speaks for the others)
        if name == "playerctld" || owner.is_empty() {
            return None;
        }
        let mut p = Player { name: name.into(), owner: owner.into(), rate: 1., ..Default::default() };
        if let Some(m) = ask(conn, owner, "GetAll", &(PLAYER,)).await {
            if let Ok(said) = m.body().deserialize::<HashMap<String, OwnedValue>>() {
                take(&mut p, &said, Instant::now());
            }
        }
        Some(p)
    }

    /// The players there are, in the bus' order.
    async fn all(conn: &Connection) -> zbus::Result<Vec<Player>> {
        let dbus = fdo::DBusProxy::new(conn).await?;
        let mut players = Vec::new();
        for name in dbus.list_names().await?.iter().filter(|n| n.starts_with(PREFIX)) {
            let Ok(owner) = dbus.get_name_owner(name.as_ref()).await else { continue };
            players.extend(meet(conn, name.as_str(), owner.as_str()).await);
        }
        Ok(players)
    }

    struct Told {
        what: Option<Media>,
        at: Instant,
        art: Option<String>,
    }

    async fn run(beat: Duration, mut skip: Vec<String>, mut rx: fmpsc::UnboundedReceiver<Msg>, out: fmpsc::UnboundedSender<Report>) -> zbus::Result<()> {
        let conn = Connection::session().await?;
        let of = |interface: &'static str, member: &'static str| MatchRule::builder().msg_type(Type::Signal).interface(interface)?.member(member).map(|r| r.build());
        let mut changes = MessageStream::for_match_rule(MatchRule::builder().msg_type(Type::Signal).interface(PROPS)?.member("PropertiesChanged")?.path(PATH)?.build(), &conn, Some(256)).await?;
        let mut seeks = MessageStream::for_match_rule(of(PLAYER, "Seeked")?, &conn, Some(64)).await?;
        let mut names = MessageStream::for_match_rule(of("org.freedesktop.DBus", "NameOwnerChanged")?, &conn, Some(256)).await?;
        let mut players = all(&conn).await?;
        let mut told: Option<Told> = None;
        let mut beat_at = Instant::now();
        let mut soon: Option<Instant> = None;
        let mut stopped: Option<Instant> = None;
        // the song that has no cover so far, and until when that's waited for
        let mut bare: Option<(String, Instant)> = None;
        loop {
            let next = [soon, bare.as_ref().map(|b| b.1)].into_iter().flatten().fold(beat_at, Instant::min);
            let mut timer = std::pin::pin!(FutureExt::fuse(async_io::Timer::at(next)));
            let mut news = false;
            futures::select! {
                m = rx.next() => match m {
                    Some(Msg::Skip(ids)) => {
                        skip = ids;
                        news = true;
                    }
                    Some(Msg::Press(action, done)) => {
                        // on a thread of its own: the player can take seconds to answer, and the news goes on
                        if let Some(p) = best(&players, &skip).cloned() {
                            let conn = conn.clone();
                            std::thread::spawn(move || done.send(async_io::block_on(press(&conn, &p, action))));
                        }
                    }
                    Some(Msg::Stop) | None => return Ok(()),
                },
                m = changes.select_next_some() => {
                    let Ok(m) = m else { continue };
                    let header = m.header();
                    let Some(p) = header.sender().and_then(|s| players.iter_mut().find(|p| p.owner == s.as_str())) else { continue };
                    let body = m.body();
                    let Ok((of, said, gone)) = body.deserialize::<(String, HashMap<String, OwnedValue>, Vec<String>)>() else { continue };
                    if of != PLAYER {
                        continue;
                    }
                    let now = Instant::now();
                    let was = p.status.clone();
                    let another = take(p, &said, now);
                    if !gone.is_empty() {
                        // it says only that they changed, not to what
                        if let Some(q) = meet(&conn, &format!("{PREFIX}{}", p.name), &p.owner.clone()).await {
                            *p = q;
                        }
                    } else if another || was != p.status {
                        place(&conn, p).await;
                    }
                    news = true;
                }
                m = seeks.select_next_some() => {
                    let Ok(m) = m else { continue };
                    let header = m.header();
                    let Some(p) = header.sender().and_then(|s| players.iter_mut().find(|p| p.owner == s.as_str())) else { continue };
                    if let Ok(at) = m.body().deserialize::<i64>() {
                        p.place = Some((at, Instant::now()));
                        news = true;
                    }
                }
                m = names.select_next_some() => {
                    let Ok(m) = m else { continue };
                    let Ok((name, _, owner)) = m.body().deserialize::<(String, String, String)>() else { continue };
                    if !name.starts_with(PREFIX) {
                        continue;
                    }
                    players.retain(|p| p.name != name[PREFIX.len()..]);
                    players.extend(meet(&conn, &name, &owner).await);
                    news = true;
                }
                _ = timer => {}
            }
            let now = Instant::now();
            if news {
                soon.get_or_insert(now + SOON);
            }
            let is_beat = now >= beat_at;
            if !is_beat && soon.is_none_or(|s| now < s) && bare.as_ref().is_none_or(|b| now < b.1) {
                continue;
            }
            soon = None;
            if is_beat {
                let name = best(&players, &skip).map(|p| p.name.clone());
                if let Some(p) = players.iter_mut().find(|p| Some(&p.name) == name.as_ref()) {
                    look(&conn, p).await;
                }
            }
            let now = Instant::now();
            let player = best(&players, &skip);
            let media = player.map(|p| p.media(now));
            // an end or a pause that doesn't last isn't one
            let plays = |m: &Option<Media>| m.as_ref().is_some_and(|m| m.playing);
            if told.as_ref().is_some_and(|t| plays(&t.what)) && !plays(&media) {
                let since = *stopped.get_or_insert(now);
                if now < since + SURE {
                    soon = Some(since + SURE);
                    if is_beat {
                        beat_at = now + beat;
                    }
                    continue;
                }
            }
            stopped = None;
            let still = |m: &Option<Media>| m.clone().map(|m| Media { position_ms: 0, ..m });
            let same = told.as_ref().is_some_and(|t| {
                let on = |m: &Media| m.position_ms + m.moved(now.duration_since(t.at).as_millis() as i64);
                still(&t.what) == still(&media) && t.what.as_ref().zip(media.as_ref()).is_none_or(|(a, b)| (on(a) - b.position_ms).abs() <= super::super::JUMPED_MS)
            });
            let from = player.map(|p| (format!("{}::{}", p.title, p.artist), p.art.clone()));
            let mut arts = told.as_mut().and_then(|t| t.art.take());
            if is_beat || !same {
                let song = |m: &Option<Media>| m.as_ref().map(|m| (m.title.clone(), m.artist.clone()));
                let new = media.is_some() && told.as_ref().and_then(|t| song(&t.what)) != song(&media);
                beat_at = now + if new { beat.min(AGAIN) } else { beat };
                if out.unbounded_send(Report::Media(media.clone())).is_err() {
                    return Ok(());
                }
                told = Some(Told { what: media, at: now, art: None });
            }
            // the track's art, again when the player names another
            match from {
                Some((key, url)) => {
                    let id = format!("{key}\n{url}");
                    if arts.as_deref() != Some(id.as_str()) {
                        let art = art(&url);
                        // (a web address stays one: that song's cover isn't coming)
                        let until = match &bare {
                            _ if art.is_some() || url.starts_with("http") => now,
                            Some((song, until)) if *song == key => *until,
                            _ => now + COVER,
                        };
                        if now < until {
                            bare = Some((key, until));
                        } else {
                            let _ = out.unbounded_send(Report::Art { key, art });
                            (arts, bare) = (Some(id), None);
                        }
                    } else {
                        bare = None;
                    }
                }
                None => (arts, bare) = (None, None),
            }
            if let Some(t) = &mut told {
                t.art = arts;
            }
        }
    }

    /// Presses one of the buttons of the player that's shown.
    pub fn control(action: &str, skip: &[String]) -> bool {
        async_io::block_on(async {
            let conn = Connection::session().await.ok()?;
            let players = all(&conn).await.ok()?;
            Some(press(&conn, best(&players, skip)?, action).await)
        })
        .unwrap_or(false)
    }

    /// One of a player's buttons, its answer waited for at most 5 s.
    async fn press(conn: &Connection, p: &Player, action: &str) -> bool {
        let press = async |what: &str| conn.call_method(Some(p.owner.as_str()), PATH, Some(PLAYER), what, &()).await.is_ok();
        let set = async |what: &str, to: Value<'_>| conn.call_method(Some(p.owner.as_str()), PATH, Some(PROPS), "Set", &(PLAYER, what, to)).await.is_ok();
        let pressed = async {
            match action {
                "playpause" => press("PlayPause").await,
                "next" => press("Next").await,
                "previous" => press("Previous").await,
                "shuffle" => set("Shuffle", Value::from(p.shuffle != Some(true))).await,
                "repeat" => set("LoopStatus", Value::from(super::next_loop(p.repeat.as_deref()))).await,
                _ => false,
            }
        };
        let mut pressed = std::pin::pin!(pressed.fuse());
        let mut late = std::pin::pin!(FutureExt::fuse(async_io::Timer::after(Duration::from_secs(5))));
        futures::select! {
            took = pressed => took,
            _ = late => false,
        }
    }
}

/// Repeat goes round None, Track, Playlist.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn next_loop(now: Option<&str>) -> &'static str {
    match now {
        None | Some("None") => "Track",
        Some("Track") => "Playlist",
        _ => "None",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ::core::prelude::v1::test;
    use std::time::Duration;

    fn player(name: &str, status: &str, title: &str) -> Player {
        Player { name: name.into(), status: status.into(), title: title.into(), rate: 1., ..Default::default() }
    }

    #[test]
    fn picks_the_player_like_main() {
        let name = |list: &[Player], skip: &[&str]| best(list, &skip.iter().map(|s| s.to_string()).collect::<Vec<_>>()).map(|p| p.name.clone());
        // the one playing wins over an earlier paused one
        let two = [player("vlc", "Paused", "a"), player("spotify", "Playing", "b"), player("mpv", "Playing", "c")];
        assert_eq!(name(&two, &[]).as_deref(), Some("spotify"));
        assert_eq!(name(&two[..1], &[]).as_deref(), Some("vlc"));
        // a switched-off app is passed over, by name without .instance, any case; and one with nothing to show
        let fox = [player("firefox.instance_1_23", "Playing", "a"), player("mpv", "Playing", ""), player("vlc", "Paused", "b")];
        assert_eq!(name(&fox, &["Firefox"]).as_deref(), Some("vlc"));
        assert_eq!(name(&fox, &[]).as_deref(), Some("firefox.instance_1_23"));
        assert_eq!(name(&[player("vlc", "Stopped", "a")], &[]), None);
        assert_eq!(["None", "Track", "Playlist"].map(|l| next_loop(Some(l))), ["Track", "Playlist", "None"]);
    }

    #[test]
    fn the_place_moves_on_with_the_song() {
        let t = Instant::now();
        let after = |s: u64| t + Duration::from_secs(s);
        let mut p = Player { place: Some((12_345_600, t)), length_us: 215_000_000, artist: "A, B".into(), can: [None, Some(true), Some(false), None], ..player("spotify", "Playing", "Song") };
        let m = p.media(after(10));
        assert_eq!((m.playing, m.position_ms, m.position_age_ms, m.duration_ms, m.app_id.as_str()), (true, 22_346, 0, 215_000, "spotify"));
        assert!(m.controls.pause && m.controls.play && !m.controls.next && m.controls.previous && !m.controls.shuffle);
        // paused at 20 s for a minute, then on again
        p.set_status("Paused".into(), after(20));
        assert_eq!(p.media(after(80)).position_ms, 32_346);
        p.set_status("Playing".into(), after(80));
        assert_eq!(p.media(after(81)).position_ms, 33_346);
    }

    #[test]
    fn art_from_the_file_a_player_names() {
        let dir = std::env::temp_dir().join(format!("sf-mpris-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let url = |f: &str| format!("file://{}", dir.join(f).to_string_lossy().replace('\\', "/").replace(' ', "%20"));
        std::fs::write(dir.join("My Cover.PNG"), b"\x89PNG not really").unwrap();
        std::fs::write(dir.join("42_7"), [0xff, 0xd8, 0xff, 0xe0, 1]).unwrap();
        std::fs::write(dir.join("notes"), b"hello").unwrap();
        assert_eq!(art(&url("My Cover.PNG")), Some(("image/png".into(), b"\x89PNG not really".to_vec())));
        assert_eq!(art(&url("42_7")).unwrap().0, "image/jpeg");
        // not a picture, not there, or not a file at all: no art
        assert!([url("notes"), url("none.png"), "https://i.scdn.co/image/ab67".into()].iter().all(|u| art(u).is_none()));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// The real thing on a session bus, with a player of its own there: `dbus-run-session -- cargo test ... --ignored`.
    #[cfg(target_os = "linux")]
    #[test]
    #[ignore]
    fn hears_a_real_player_at_once() {
        use super::super::{Report, Watch};
        use std::collections::HashMap;
        use zbus::zvariant::{ObjectPath, OwnedValue, Value};
        struct Stand {
            status: String,
            song: u32,
            place: i64,
            length: i64,
            art: String,
        }
        #[zbus::interface(name = "org.mpris.MediaPlayer2.Player")]
        impl Stand {
            #[zbus(property)]
            fn playback_status(&self) -> String {
                self.status.clone()
            }
            #[zbus(property)]
            fn metadata(&self) -> HashMap<String, OwnedValue> {
                let v = |v: Value| v.try_to_owned().unwrap();
                let mut said = HashMap::from([
                    ("mpris:trackid".into(), v(ObjectPath::try_from("/t/1").unwrap().into())),
                    ("xesam:title".into(), v(format!("Song {}", self.song).into())),
                    ("xesam:artist".into(), v(vec!["A", "B"].into())),
                    ("xesam:album".into(), v("Album".into())),
                    ("mpris:length".into(), v(self.length.into())),
                ]);
                if !self.art.is_empty() {
                    said.insert("mpris:artUrl".into(), v(self.art.as_str().into()));
                }
                said
            }
            #[zbus(property(emits_changed_signal = "false"))]
            fn position(&self) -> i64 {
                self.place
            }
            async fn next(&mut self, #[zbus(signal_emitter)] to: zbus::object_server::SignalEmitter<'_>) {
                (self.song, self.place) = (self.song + 10, 0);
                self.metadata_changed(&to).await.unwrap();
            }
        }
        let conn = async_io::block_on(async {
            let stand = Stand { status: "Playing".into(), song: 1, place: 5_000_000, length: 200_000_000, art: String::new() };
            zbus::connection::Builder::session()?.name("org.mpris.MediaPlayer2.sfstand.instance9")?.serve_at("/org/mpris/MediaPlayer2", stand)?.build().await
        })
        .unwrap();
        let (watch, mut reports) = Watch::start(60_000, vec![]).unwrap();
        let mut next = |within: u64| {
            let t = Instant::now();
            loop {
                match reports.try_recv() {
                    Ok(Report::Media(m)) => return (m, t.elapsed()),
                    Ok(Report::Art { .. }) => {}
                    Err(_) => assert!(t.elapsed() < Duration::from_millis(within), "a report within {within} ms"),
                }
                std::thread::sleep(Duration::from_millis(1));
            }
        };
        let m = next(2000).0.unwrap();
        assert_eq!((m.title.as_str(), m.artist.as_str(), m.album.as_str(), m.playing, m.duration_ms), ("Song 1", "A, B", "Album", true, 200_000));
        assert!((5000..5500).contains(&m.position_ms) && m.app_id == "sfstand.instance9", "{m:?}");
        let change = |f: &dyn Fn(&mut Stand), what: u8| {
            async_io::block_on(async {
                let at = conn.object_server().interface::<_, Stand>("/org/mpris/MediaPlayer2").await.unwrap();
                f(&mut *at.get_mut().await);
                let (it, to) = (at.get().await, at.signal_emitter());
                if what == 0 { it.metadata_changed(to).await } else { it.playback_status_changed(to).await }.unwrap();
            })
        };
        // a new song, long before the beat, and its place from the start
        change(&|s| (s.song, s.place) = (2, 0), 0);
        let (m, took) = next(500);
        let m = m.unwrap();
        eprintln!("a new song after {took:?}");
        assert!(m.title == "Song 2" && m.position_ms < 500 && took < Duration::from_millis(100), "{m:?} after {took:?}");
        // its own buttons: one it has, and one it doesn't
        assert!(watch.press("next"));
        assert_eq!(next(500).0.unwrap().title, "Song 12");
        assert!(!watch.press("previous") && !watch.press("eject"));
        change(&|s| s.status = "Paused".into(), 1);
        let (m, took) = next(500);
        eprintln!("a pause after {took:?}");
        assert!(!m.unwrap().playing && took < Duration::from_millis(150));
        // switched off in Settings, then gone
        watch.skip(vec!["SFStand".into()]);
        assert!(next(500).0.is_none());
        watch.skip(vec![]);
        assert!(next(500).0.is_some());
        // a length it puts right without a word: known a moment into the song, and a hair's difference is none
        change(&|s| (s.status, s.song, s.place, s.length) = ("Playing".into(), 3, 0, 230_000_000), 0);
        change(&|_| {}, 1);
        let mut until = |what: &dyn Fn(&crate::Media) -> bool, within: u64| {
            let t = Instant::now();
            while !next(within).0.is_some_and(|m| what(&m)) {
                assert!(t.elapsed() < Duration::from_millis(within));
            }
            t.elapsed()
        };
        until(&|m| m.title == "Song 3" && m.duration_ms == 230_000, 500);
        let quiet = |f: &dyn Fn(&mut Stand)| async_io::block_on(async { f(&mut *conn.object_server().interface::<_, Stand>("/org/mpris/MediaPlayer2").await.unwrap().get_mut().await) });
        quiet(&|s| s.length = 200_300_000);
        let took = until(&|m| m.duration_ms == 200_300, 1500);
        eprintln!("the right length after {took:?}");
        quiet(&|s| s.length = 200_290_000);
        change(&|_| {}, 0);
        // a cover that comes a moment after its song, with no word of "none" before it; and a song without one
        let dir = std::env::temp_dir().join(format!("sf-mpris-bus-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("a.png"), b"\x89PNG\r\n1").unwrap();
        let mut cover = |song: &str, within: u64| {
            let t = Instant::now();
            loop {
                match reports.try_recv() {
                    Ok(Report::Art { key, art }) if key.starts_with(song) => return (art.is_some(), t.elapsed()),
                    Ok(Report::Media(Some(m))) => assert!(m.duration_ms == 200_300 || m.title != "Song 3", "{m:?}"),
                    Ok(_) => {}
                    Err(_) => assert!(t.elapsed() < Duration::from_millis(within), "a word of {song}'s cover within {within} ms"),
                }
                std::thread::sleep(Duration::from_millis(1));
            }
        };
        change(&|s| s.song = 4, 0);
        std::thread::sleep(Duration::from_millis(100));
        let url = format!("file://{}/a.png", dir.display());
        change(&|s| s.art = url.clone(), 0);
        let (some, took) = cover("Song 4", 500);
        eprintln!("a late cover after {took:?}");
        assert!(some);
        change(&|s| (s.song, s.art) = (5, String::new()), 0);
        let (some, took) = cover("Song 5", 4000);
        eprintln!("no cover, said after {took:?}");
        assert!(!some && took > Duration::from_millis(2300));
        change(&|s| (s.song, s.art) = (6, "https://i.scdn.co/image/ab67".into()), 0);
        assert!(matches!(cover("Song 6", 500), (false, _)));
        std::fs::remove_dir_all(&dir).unwrap();
        drop(conn);
        let t = Instant::now();
        while !matches!(reports.try_recv(), Ok(Report::Media(None))) {
            assert!(t.elapsed() < Duration::from_secs(1));
            std::thread::sleep(Duration::from_millis(1));
        }
    }
}
