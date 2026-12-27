//! Sonar's reader of what the PC is playing: Windows' media sessions (Global System Media Transport Controls, the
//! volume flyout's source), read in this process the way main's SonarWatch helper reads them in its own
//! (desktop/native-helpers/SonarWatch/SonarWatch.cs). It listens to the sessions' own change events, so a new track,
//! play or pause, or a seek arrives within a few milliseconds, and it reads nothing while nothing changes. A player is
//! asked for its song (the slow part, a call into the player) only when it said that changed.
//!
//! What it sends ([`Report`]): what plays, when something meaningful changes (the session, the track, play state, the
//! controls, or a seek: the place more than half a second off where it should be), and again every beat whatever happens, so
//! the place stays fresh; and the track's art once per track. Apps swap the cover in a moment after the title, so a
//! new track's art waits until it differs from the last track's (or 2.5 s pass: the same album has the same cover),
//! and a cover that changes later goes out again.
//!
//! On Linux the players on the session bus are listened to the same way (mpris.rs). On the Mac nothing yet (Now Playing
//! is its own item).
//!
//! Sunflare Oxide's Media Presence and the Sonar SDK (Sunflare-SDK, a copy in sonar/reader) both read through this.

use web_time::{Duration, Instant};

use futures::channel::mpsc as fmpsc;

pub mod apps;

/// The playing app's buttons, as its session says.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Controls {
    pub shuffle_active: bool,
    /// "None", "Track" or "List".
    pub repeat: String,
    pub pause: bool,
    pub play: bool,
    pub next: bool,
    pub previous: bool,
    pub shuffle: bool,
    pub repeat_enabled: bool,
}

/// What plays (SonarWatch's found:true line).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Media {
    pub playing: bool,
    pub title: String,
    pub artist: String,
    /// Empty when the player doesn't say (browsers mostly don't).
    pub album: String,
    pub app_id: String,
    /// The place the app last pushed, and how long ago it pushed it (-1: the app doesn't keep the time).
    pub position_ms: i64,
    pub position_age_ms: i64,
    pub duration_ms: i64,
    /// How fast it plays (a video at 1.5x: its place moves on by 1.5 s a second); 0 when it doesn't say, which is 1.
    pub rate: f64,
    pub controls: Controls,
}

impl Media {
    /// How far it moves on in `ms`: nothing while paused.
    pub fn moved(&self, ms: i64) -> i64 {
        if self.playing { played(ms, self.rate) } else { 0 }
    }
}

/// What plays in `ms` at `rate` (0: not known, so as recorded).
pub fn played(ms: i64, rate: f64) -> i64 {
    if rate > 0. && rate != 1. { (ms as f64 * rate) as i64 } else { ms }
}

/// MEDIA_STUCK_PLAYING_CLEAR_MS and MEDIA_PAST_END_GRACE_MS (main.js): a closed app's session left "playing".
const STUCK_PLAYING_CLEAR_MS: i64 = 90_000;
const PAST_END_GRACE_MS: i64 = 30_000;

/// trackMediaPosition's memory: the place last pushed and when it was true; a playing session whose place stands
/// still, since when.
pub struct Base {
    key: String,
    raw: i64,
    at: i64,
    playing: bool,
}

/// What trackMediaPosition says: where playback is, or that the session is a dead app's.
pub fn track_position(base: &mut Option<Base>, stuck: &mut Option<(String, i64, i64)>, m: &Media, key: &str, now: i64) -> Option<i64> {
    let (raw, dur, playing) = (m.position_ms, m.duration_ms, m.playing);
    let age = (m.position_age_ms >= 0).then_some(m.position_age_ms);
    let prev = base.as_ref().filter(|b| b.key == key);
    let same_push = prev.is_some_and(|p| p.raw == raw);
    let pushed_at = match (age, prev) {
        (Some(age), _) => now - age,
        (None, Some(p)) if same_push && !(playing && !p.playing) => p.at,
        _ => now,
    };
    *base = Some(Base { key: key.to_string(), raw, at: pushed_at, playing });
    let pos = raw + m.moved(now - pushed_at);
    let mut gone = false;
    if playing && dur > 0 {
        gone = pos > dur + PAST_END_GRACE_MS;
        *stuck = None;
    } else if playing && same_push {
        match stuck {
            Some((k, r, since)) if k == key && *r == raw => gone = now - *since >= STUCK_PLAYING_CLEAR_MS,
            _ => *stuck = Some((key.to_string(), raw, now)),
        }
    } else {
        *stuck = None;
    }
    if gone { None } else { Some(if dur > 0 { pos.min(dur) } else { pos }) }
}

/// A place this far off where it should be by now is a seek (or the player waited for its sound): told at once.
pub const JUMPED_MS: i64 = 500;

pub enum Report {
    /// What plays now; None: nothing (no session, or only switched-off apps').
    Media(Option<Media>),
    /// A track's art: its key ("title::artist") and the picture's type and bytes, or None when it has none.
    Art { key: String, art: Option<(String, Vec<u8>)> },
}

/// The running reader. Dropping it stops it.
pub struct Watch {
    #[cfg(windows)]
    tx: std::sync::mpsc::Sender<win::Msg>,
    #[cfg(target_os = "linux")]
    tx: fmpsc::UnboundedSender<Msg>,
}

impl Watch {
    /// Starts reading, with a report at least every `beat_ms`, passing over the apps in `skip` from the first one on (see
    /// [`Watch::skip`]). None where there's no reader.
    pub fn start(beat_ms: u64, skip: Vec<String>) -> Option<(Watch, fmpsc::UnboundedReceiver<Report>)> {
        #[cfg(windows)]
        {
            let (out, reports) = fmpsc::unbounded();
            let tx = win::start(beat_ms, skip, out)?;
            Some((Watch { tx }, reports))
        }
        #[cfg(target_os = "linux")]
        {
            let (out, reports) = fmpsc::unbounded();
            let (tx, rx) = fmpsc::unbounded();
            mpris::start(Duration::from_millis(beat_ms.clamp(1000, 600_000)), skip, rx, out)?;
            Some((Watch { tx }, reports))
        }
        #[cfg(not(any(windows, target_os = "linux")))]
        {
            let _ = (beat_ms, skip);
            None
        }
    }

    /// The apps switched off in Settings -> Media Presence -> Apps (their session ids), passed over when picking the
    /// session to report; it reports again at once.
    pub fn skip(&self, ids: Vec<String>) {
        #[cfg(windows)]
        let _ = self.tx.send(win::Msg::Skip(ids));
        #[cfg(target_os = "linux")]
        let _ = self.tx.unbounded_send(Msg::Skip(ids));
        #[cfg(not(any(windows, target_os = "linux")))]
        let _ = ids;
    }

    /// Presses one of the [`ACTIONS`] on the player that's shown (the one the last report was about, not the one Windows
    /// calls current, as [`control`] does). True when the player took it. It waits on the player for up to a few
    /// seconds, so call it off the UI thread; news keeps coming meanwhile.
    pub fn press(&self, action: &str) -> bool {
        let Some(action) = ACTIONS.into_iter().find(|a| *a == action) else { return false };
        #[cfg(any(windows, target_os = "linux"))]
        {
            let (done, answer) = std::sync::mpsc::channel();
            #[cfg(windows)]
            let sent = self.tx.send(win::Msg::Press(action, done)).is_ok();
            #[cfg(target_os = "linux")]
            let sent = self.tx.unbounded_send(Msg::Press(action, done)).is_ok();
            sent && answer.recv_timeout(Duration::from_secs(7)).unwrap_or(false)
        }
        #[cfg(not(any(windows, target_os = "linux")))]
        {
            let _ = action;
            false
        }
    }
}

impl Drop for Watch {
    fn drop(&mut self) {
        #[cfg(windows)]
        let _ = self.tx.send(win::Msg::Stop);
        #[cfg(target_os = "linux")]
        let _ = self.tx.unbounded_send(Msg::Stop);
    }
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
mod mpris;

/// What Linux's reader is told.
#[cfg(target_os = "linux")]
enum Msg {
    Skip(Vec<String>),
    /// One of the buttons, and who waits for whether the player took it.
    Press(&'static str, std::sync::mpsc::Sender<bool>),
    Stop,
}

/// The buttons [`control`] presses (main's MEDIA_CONTROL_ACTIONS).
pub const ACTIONS: [&str; 5] = ["playpause", "next", "previous", "shuffle", "repeat"];

/// Presses one of the playing app's buttons (main's media-control): play or pause, next, previous, shuffle on or off,
/// or repeat round None, Track, List. True when the app took it. It waits on the app for up to a few seconds, so call
/// it off the UI thread. On Windows it's the session Windows calls current (as main's script does); on Linux the
/// player that's shown, passing over the apps switched off in Settings (`skip`, by name); on the Mac nothing yet (main's goes through SonarMediaRemote, PARITY 331).
pub fn control(action: &str, skip: &[String]) -> bool {
    if !ACTIONS.contains(&action) {
        return false;
    }
    #[cfg(windows)]
    {
        let _ = skip;
        win::control(action).unwrap_or(false)
    }
    #[cfg(target_os = "linux")]
    {
        mpris::control(action, skip)
    }
    #[cfg(not(any(windows, target_os = "linux")))]
    {
        let _ = skip;
        false
    }
}

/// FNV-1a over the bytes, with the length: enough to tell one cover from another.
#[cfg_attr(not(windows), allow(dead_code))]
fn fingerprint(b: &[u8]) -> String {
    let mut h: u64 = 14695981039346656037;
    for x in b {
        h ^= *x as u64;
        h = h.wrapping_mul(1099511628211);
    }
    format!("{}:{h:016x}", b.len())
}

/// How long ago a time in Windows' ticks (100 ns since 1601) was, in ms, from now in Unix ms.
#[cfg_attr(not(windows), allow(dead_code))]
fn ms_since_ticks(ticks: i64, now_unix_ms: i64) -> i64 {
    (now_unix_ms + 11_644_473_600_000) - ticks / 10_000
}

/// A new track's art is looked for until it goes out, for this long; after it whatever is there does.
#[cfg_attr(not(windows), allow(dead_code))]
const THUMB_WAIT_MS: i64 = 2500;

/// When the Windows reader reads. News of a song, or of play and pause, is read at once (a track change fires several,
/// the first sometimes while the player still gives the old title), past a few in a row at most every SOON, and once more a little later for apps that fill in the title after the change itself. A
/// player's place matters only when it jumped, and some push it many times a second: at most every PLACE. Nothing that
/// keeps coming puts off a read that's due.
#[cfg_attr(not(windows), allow(dead_code))]
struct Pace {
    beat: Duration,
    beat_at: Instant,
    read_at: Option<Instant>,
    settle_at: Option<Instant>,
    poll_at: Option<Instant>,
    read_last: Option<Instant>,
    /// The reads news got at once, since when.
    burst: (u32, Instant),
    /// It looked like the end of the song, or a pause, since when.
    doubt: Option<Instant>,
}

/// What a read is for: the beat (which always reports), and whether to ask the player for its song again, and to look
/// at its art again too.
#[cfg_attr(not(windows), allow(dead_code))]
#[derive(Debug, PartialEq)]
struct Due {
    beat: bool,
    ask: bool,
    art: bool,
}

#[cfg_attr(not(windows), allow(dead_code))]
impl Pace {
    const SOON: Duration = Duration::from_millis(40);
    const SETTLE: Duration = Duration::from_millis(400);
    const PLACE: Duration = Duration::from_millis(250);

    fn new(beat: Duration, now: Instant) -> Self {
        Pace { beat, beat_at: now + beat, read_at: None, settle_at: None, poll_at: None, read_last: None, burst: (0, now), doubt: None }
    }

    fn read_by(&mut self, now: Instant, apart: Duration) {
        let at = self.read_last.map_or(now, |last| now.max(last + apart));
        self.read_at = Some(self.read_at.map_or(at, |was| was.min(at)));
    }

    fn news(&mut self, now: Instant, song: bool) {
        if now.duration_since(self.burst.1) > Self::SOON * 3 {
            self.burst = (0, now);
        }
        self.burst.0 += 1;
        self.read_by(now, if self.burst.0 <= 4 { Duration::ZERO } else { Self::SOON });
        if song {
            self.settle_at = Some(now + Self::SETTLE);
        }
    }

    fn place(&mut self, now: Instant) {
        self.read_by(now, Self::PLACE);
    }

    /// Art is awaited, for this long already (None: it isn't): Spotify fills the new cover in a moment after the title.
    fn poll(&mut self, waited: Option<Duration>, now: Instant) {
        self.poll_at = waited.map(|w| now + Duration::from_millis(if w.as_millis() < 600 { 100 } else { 250 }));
    }

    /// Whether an end or a pause has lasted long enough to be one; if not, it's read again when it will have.
    fn sure(&mut self, now: Instant) -> bool {
        let since = *self.doubt.get_or_insert(now);
        let at = since + Self::SOON;
        if now < at {
            self.read_at = Some(self.read_at.map_or(at, |was| was.min(at)));
        }
        now >= at
    }

    /// A report went out: the next beat is a whole one away.
    fn told(&mut self, now: Instant) {
        self.beat_at = now + self.beat;
    }

    fn next(&self) -> Instant {
        [self.read_at, self.settle_at, self.poll_at].into_iter().flatten().fold(self.beat_at, Instant::min)
    }

    /// What's due now, all of it in one read.
    fn take(&mut self, now: Instant) -> Option<Due> {
        let due = |at: &mut Option<Instant>| at.take_if(|t| *t <= now).is_some();
        let (read, settle, poll) = (due(&mut self.read_at), due(&mut self.settle_at), due(&mut self.poll_at));
        let beat = self.beat_at <= now;
        if !(read || settle || poll || beat) {
            return None;
        }
        if beat {
            self.told(now);
        }
        self.read_last = Some(now);
        Some(Due { beat, ask: settle || poll, art: poll })
    }
}

#[cfg(windows)]
mod win {
    use std::collections::HashSet;
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    use futures::channel::mpsc as fmpsc;
    use windows::core::{Error, Result, RuntimeType, HRESULT};
    use windows::Foundation::TypedEventHandler;
    use windows::Media::Control::{
        GlobalSystemMediaTransportControlsSession as Session, GlobalSystemMediaTransportControlsSessionManager as Manager,
        GlobalSystemMediaTransportControlsSessionMediaProperties as Props, GlobalSystemMediaTransportControlsSessionPlaybackStatus as Status,
    };
    use windows::Media::MediaPlaybackAutoRepeatMode;
    use windows::Storage::Streams::DataReader;
    use windows_future::{AsyncOperationCompletedHandler, AsyncStatus, IAsyncOperation};

    use super::{fingerprint, ms_since_ticks, Controls, Media, Pace, Report, JUMPED_MS, THUMB_WAIT_MS};

    pub enum Msg {
        /// Something about the session hooked as `who` changed: its song (title, artist, art), or its buttons.
        Changed { who: u32, song: bool },
        /// A session pushed its place.
        Place { who: u32 },
        /// The sessions came, went or changed places: their events again.
        Rehook,
        Skip(Vec<String>),
        /// One of the buttons, and who waits for whether the player took it.
        Press(&'static str, mpsc::Sender<bool>),
        Stop,
    }

    const ART_MAX: u64 = 8 * 1024 * 1024;

    pub fn start(beat_ms: u64, skip: Vec<String>, out: fmpsc::UnboundedSender<Report>) -> Option<mpsc::Sender<Msg>> {
        let (tx, rx) = mpsc::channel();
        let events = tx.clone();
        std::thread::Builder::new()
            .name("sonar".into())
            .spawn(move || {
                if let Err(e) = run(beat_ms.clamp(1000, 600_000), skip, rx, events, out) {
                    log::warn!("sonar: media sessions unavailable ({e})");
                }
            })
            .ok()?;
        Some(tx)
    }

    fn fail() -> Error {
        Error::from_hresult(HRESULT(0x8000_4005u32 as i32))
    }

    /// A WinRT result, waited for through its Completed callback for at most `ms`.
    fn wait<T: RuntimeType + 'static>(op: IAsyncOperation<T>, ms: u64) -> Result<T> {
        let (tx, rx) = mpsc::channel();
        op.SetCompleted(&AsyncOperationCompletedHandler::new(move |_, _| {
            let _ = tx.send(());
            Ok(())
        }))?;
        rx.recv_timeout(Duration::from_millis(ms)).map_err(|_| fail())?;
        if op.Status()? != AsyncStatus::Completed {
            return Err(fail());
        }
        op.GetResults()
    }

    /// A session and what's known of it: its song is asked for (the slow part, a call into the player) only when it
    /// said that changed.
    struct Hooked {
        who: u32,
        session: Session,
        tokens: [Option<i64>; 3],
        app_id: String,
        song: Option<Song>,
        asked: u32,
        /// Its song may have changed since; and it didn't answer when asked last (asked again with the next beat).
        stale: bool,
        silent: bool,
        /// Its art may have changed too.
        new_art: bool,
    }

    struct Song {
        props: Props,
        title: String,
        artist: String,
        album: String,
        /// Which answer with a possibly new art this is.
        nth: u32,
    }

    impl Hooked {
        /// Its song as it is now; what was known before while it doesn't answer.
        fn learn(&mut self) {
            if !std::mem::take(&mut self.stale) {
                return;
            }
            match self.session.TryGetMediaPropertiesAsync().and_then(|op| wait(op, 1000)) {
                Ok(props) => {
                    let text = |h: Result<windows::core::HSTRING>| h.map(|h| h.to_string()).unwrap_or_default();
                    self.asked += std::mem::take(&mut self.new_art) as u32;
                    self.song = Some(Song { title: text(props.Title()), artist: text(props.Artist()), album: text(props.AlbumTitle()), props, nth: self.asked });
                    self.silent = false;
                }
                Err(_) => self.silent = true,
            }
        }

        fn unhook(&self) {
            let [a, b, c] = self.tokens;
            let _ = a.map(|t| self.session.RemoveMediaPropertiesChanged(t));
            let _ = b.map(|t| self.session.RemovePlaybackInfoChanged(t));
            let _ = c.map(|t| self.session.RemoveTimelinePropertiesChanged(t));
        }
    }

    struct State {
        manager: Manager,
        events: mpsc::Sender<Msg>,
        out: fmpsc::UnboundedSender<Report>,
        hooked: Vec<Hooked>,
        next_who: u32,
        /// The one the last read found playing.
        shown: Option<u32>,
        skip: HashSet<String>,
        /// Debug builds: SF_SONAR_ONLY=text reads only the sessions whose app id contains it (SonarWatch's PROBE builds'
        /// SONAR_PROBE_APP), so a test never picks up the PC's real players.
        only: Option<String>,
        /// What the last report said, but the place, and the true place then and when.
        last_sig: Option<Option<Media>>,
        last_pos_ms: i64,
        last_pos_at: Instant,
        /// The answer the art was last read from (another one: the song or its art may have changed).
        art_from: (u32, u32),
        /// The track whose art went out, its fingerprint and album; the new track whose art is awaited, since when.
        thumb_key: Option<String>,
        thumb_print: String,
        thumb_album: String,
        wait_key: Option<String>,
        wait_since: Instant,
    }

    /// Skipped apps' ids, as they're compared.
    fn ids(skip: Vec<String>) -> HashSet<String> {
        skip.into_iter().filter(|i| !i.is_empty()).map(|i| i.to_lowercase()).collect()
    }

    fn run(beat_ms: u64, skip: Vec<String>, rx: mpsc::Receiver<Msg>, events: mpsc::Sender<Msg>, out: fmpsc::UnboundedSender<Report>) -> Result<()> {
        let manager = wait(Manager::RequestAsync()?, 5000)?;
        let tx = events.clone();
        let sessions_token = manager.SessionsChanged(&TypedEventHandler::new(move |_, _| {
            let _ = tx.send(Msg::Rehook);
            Ok(())
        }))?;
        let tx = events.clone();
        let current_token = manager.CurrentSessionChanged(&TypedEventHandler::new(move |_, _| {
            let _ = tx.send(Msg::Rehook);
            Ok(())
        }))?;
        let now = Instant::now();
        let mut s = State {
            manager,
            events,
            out,
            hooked: Vec::new(),
            next_who: 0,
            shown: None,
            skip: ids(skip),
            only: if cfg!(debug_assertions) { std::env::var("SF_SONAR_ONLY").ok().filter(|s| !s.is_empty()).map(|s| s.to_lowercase()) } else { None },
            last_sig: None,
            last_pos_ms: 0,
            last_pos_at: now,
            art_from: (0, 0),
            thumb_key: None,
            thumb_print: String::new(),
            thumb_album: String::new(),
            wait_key: None,
            wait_since: now,
        };
        let mut pace = Pace::new(Duration::from_millis(beat_ms), now);
        s.rehook();
        s.report(true, &mut pace);
        'on: loop {
            let first = rx.recv_timeout(pace.next().saturating_duration_since(Instant::now()));
            if matches!(first, Err(mpsc::RecvTimeoutError::Disconnected)) {
                break;
            }
            // all that came, then what's due: news that keeps coming holds nothing back
            for m in first.into_iter().chain(rx.try_iter()) {
                let now = Instant::now();
                match m {
                    Msg::Changed { who, song } => {
                        if let Some(h) = s.hooked.iter_mut().find(|h| h.who == who) {
                            h.stale |= song;
                            h.new_art |= song;
                        }
                        pace.news(now, song);
                    }
                    Msg::Place { who } if s.shown == Some(who) => pace.place(now),
                    Msg::Place { .. } => {}
                    Msg::Rehook => {
                        s.rehook();
                        pace.news(now, true);
                    }
                    Msg::Skip(skip) => {
                        s.skip = ids(skip);
                        pace.news(now, false);
                    }
                    Msg::Press(action, done) => {
                        // on a thread of its own: the player can take seconds to answer, and the news goes on
                        if let Some(session) = s.playing().map(|h| h.session.clone()) {
                            std::thread::spawn(move || done.send(press(&session, action).unwrap_or(false)));
                        }
                    }
                    Msg::Stop => break 'on,
                }
            }
            if let Some(due) = pace.take(Instant::now()) {
                if due.beat {
                    s.look_again();
                }
                if due.ask {
                    // the new cover, or an app that fills in the title after the change itself
                    if let Some(h) = s.playing() {
                        h.stale = true;
                        h.new_art |= due.art;
                    }
                }
                s.report(due.beat, &mut pace);
            }
            if s.out.is_closed() {
                break;
            }
        }
        s.hooked.iter().for_each(Hooked::unhook);
        let _ = s.manager.RemoveSessionsChanged(sessions_token);
        let _ = s.manager.RemoveCurrentSessionChanged(current_token);
        Ok(())
    }

    impl State {
        /// Every session's events, freshly: the old ones' handlers come off first.
        fn rehook(&mut self) {
            self.hooked.drain(..).for_each(|h| h.unhook());
            let Ok(sessions) = self.manager.GetSessions() else { return };
            for session in &sessions {
                self.next_who += 1;
                let who = self.next_who;
                let (t1, t2, t3) = (self.events.clone(), self.events.clone(), self.events.clone());
                let a = session.MediaPropertiesChanged(&TypedEventHandler::new(move |_, _| {
                    let _ = t1.send(Msg::Changed { who, song: true });
                    Ok(())
                }));
                let b = session.PlaybackInfoChanged(&TypedEventHandler::new(move |_, _| {
                    let _ = t2.send(Msg::Changed { who, song: false });
                    Ok(())
                }));
                let c = session.TimelinePropertiesChanged(&TypedEventHandler::new(move |_, _| {
                    let _ = t3.send(Msg::Place { who });
                    Ok(())
                }));
                let app_id = session.SourceAppUserModelId().map(|h| h.to_string()).unwrap_or_default();
                self.hooked.push(Hooked { who, session, tokens: [a.ok(), b.ok(), c.ok()], app_id, song: None, asked: 0, stale: true, silent: false, new_art: true });
            }
        }

        /// With each beat: the sessions hooked again if they aren't the ones there are (an event missed), and those that
        /// didn't answer asked again.
        fn look_again(&mut self) {
            if let Ok(sessions) = self.manager.GetSessions() {
                let ids: Vec<String> = sessions.into_iter().map(|s| s.SourceAppUserModelId().map(|h| h.to_string()).unwrap_or_default()).collect();
                if !ids.iter().eq(self.hooked.iter().map(|h| &h.app_id)) {
                    return self.rehook();
                }
            }
            for h in &mut self.hooked {
                h.stale |= h.silent;
            }
        }

        /// The session to show: the first playing one, else the first paused one, of the apps not switched off, as
        /// main's scan picked it; one with no title (a game, a page's sound effects) only hides the ones after it on
        /// main, so it's passed over. A session that's being torn down is no reason to miss the others.
        fn playing(&mut self) -> Option<&mut Hooked> {
            let mut paused = Vec::new();
            let mut order = Vec::new();
            for (i, h) in self.hooked.iter().enumerate() {
                let id = h.app_id.to_lowercase();
                if self.skip.contains(&id) || self.only.as_ref().is_some_and(|o| !id.contains(o.as_str())) {
                    continue;
                }
                match h.session.GetPlaybackInfo().and_then(|p| p.PlaybackStatus()) {
                    Ok(Status::Playing) => order.push(i),
                    Ok(Status::Paused) => paused.push(i),
                    _ => {}
                }
            }
            order.append(&mut paused);
            let i = order.into_iter().find(|i| {
                self.hooked[*i].learn();
                self.hooked[*i].song.as_ref().is_some_and(|s| !s.title.is_empty())
            })?;
            self.hooked.get_mut(i)
        }

        /// A report if something meaningful changed (or `always`), then the art.
        fn report(&mut self, always: bool, pace: &mut Pace) {
            let found = self.playing().map(|h| (h.who, read(h)));
            self.shown = found.as_ref().map(|f| f.0);
            let (media, true_pos, props) = match found.map(|f| f.1) {
                None => (None, 0, None),
                Some(Ok((media, pos, props))) => (Some(media), pos, Some(props)),
                // a session torn down mid-read: the next event or beat tries again
                Some(Err(_)) => return,
            };
            let now = Instant::now();
            let sig = media.clone().map(|m| Media { position_ms: 0, position_age_ms: 0, ..m });
            let is_playing = |s: &Option<Media>| s.as_ref().is_some_and(|m| m.playing);
            let was_playing = self.last_sig.as_ref().is_some_and(is_playing);
            // between two songs some players stop for a moment: an end or a pause has to last
            if !was_playing || is_playing(&sig) {
                pace.doubt = None;
            } else if !pace.sure(now) {
                return;
            }
            let key = media.as_ref().map(|m| format!("{}::{}", m.title, m.artist));
            let mut seek = false;
            if self.last_sig.as_ref() == Some(&sig) && sig.is_some() {
                let since = now.duration_since(self.last_pos_at).as_millis() as i64;
                let expected = self.last_pos_ms + sig.as_ref().map_or(0, |m| m.moved(since));
                seek = (true_pos - expected).abs() > JUMPED_MS;
            }
            if always || self.last_sig.as_ref() != Some(&sig) || seek {
                self.last_sig = Some(sig);
                self.last_pos_ms = true_pos;
                self.last_pos_at = now;
                pace.told(now);
                let _ = self.out.unbounded_send(Report::Media(media));
            }
            self.art(props, key, pace, now);
        }

        fn art(&mut self, props: Option<(Props, (u32, u32))>, key: Option<String>, pace: &mut Pace, now: Instant) {
            match (props, key) {
                (Some(props), Some(key)) => {
                    self.thumb(&props, key, now);
                    pace.poll(self.wait_key.is_some().then(|| now.duration_since(self.wait_since)), Instant::now());
                }
                _ => {
                    // nothing playing: no art to wait for
                    self.wait_key = None;
                    pace.poll(None, now);
                }
            }
        }

        /// The track's art, when it's new or changed. Only read when something could have changed it.
        fn thumb(&mut self, (props, from): &(Props, (u32, u32)), key: String, now: Instant) {
            let from = *from;
            let new_track = self.thumb_key.as_deref() != Some(key.as_str());
            if !new_track && self.art_from == from {
                return;
            }
            self.art_from = from;
            // a new track: looked at again every little while from now until its art goes out
            if new_track && self.wait_key.as_deref() != Some(key.as_str()) {
                self.wait_key = Some(key.clone());
                self.wait_since = now;
            }
            let waited = now.duration_since(self.wait_since).as_millis() as i64;
            let art = match read_thumb(props) {
                Ok(art) => art,
                _ if new_track && waited < THUMB_WAIT_MS => return,
                _ => None,
            };
            let print = art.as_ref().map(|(_, b)| fingerprint(b)).unwrap_or_else(|| "none".into());
            let album = props.AlbumTitle().map(|h| h.to_string()).unwrap_or_default();
            if !new_track {
                if print == self.thumb_print || art.is_none() {
                    return;
                }
            } else {
                // thumb_print is still the last track's: the same picture this soon means the app hasn't swapped it
                // yet, unless it's the same album (the same cover, rightly)
                let same_album = !album.is_empty() && album == self.thumb_album;
                if waited < THUMB_WAIT_MS && (art.is_none() || (print == self.thumb_print && !same_album)) {
                    return;
                }
            }
            self.thumb_key = Some(key.clone());
            self.thumb_print = print;
            self.thumb_album = album;
            self.wait_key = None;
            let _ = self.out.unbounded_send(Report::Art { key, art });
        }
    }

    fn now_unix_ms() -> i64 {
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
    }

    /// What a session plays, the true place (apps push their place only every few seconds; the time of the push says by
    /// how much it lags), and its song as the player gave it, with which answer of whose that is.
    fn read(h: &Hooked) -> Result<(Media, i64, (Props, (u32, u32)))> {
        let song = h.song.as_ref().ok_or_else(fail)?;
        let tl = h.session.GetTimelineProperties()?;
        let pb = h.session.GetPlaybackInfo()?;
        let c = pb.Controls()?;
        let playing = pb.PlaybackStatus()? == Status::Playing;
        let pos = (tl.Position()?.Duration + 5000) / 10_000;
        let dur = (tl.EndTime()?.Duration + 5000) / 10_000;
        // How long ago the app pushed pos: Spotify every 4.5 s, a browser only on play, pause, seek and a new
        // track. An age that makes no sense (in the future, or longer than the track and a minute): -1.
        let ago = ms_since_ticks(tl.LastUpdatedTime()?.UniversalTime, now_unix_ms());
        let age = if ago >= 0 && ago <= 60_000.max(dur + 60_000) { ago } else { -1 };
        // a video sped up or slowed down (a browser says so, and pushes nothing more until the next pause or seek);
        // paused it says 0
        let rate = pb.PlaybackRate().and_then(|r| r.Value()).ok().filter(|r| playing && *r > 0. && r.is_finite()).unwrap_or(1.);
        let repeat = pb.AutoRepeatMode().and_then(|r| r.Value()).ok().map(|m| match m.0 {
            1 => "Track",
            2 => "List",
            _ => "None",
        });
        let controls = Controls {
            shuffle_active: pb.IsShuffleActive().and_then(|r| r.Value()).unwrap_or(false),
            repeat: repeat.unwrap_or("None").into(),
            pause: c.IsPauseEnabled().unwrap_or(false),
            play: c.IsPlayEnabled().unwrap_or(false),
            next: c.IsNextEnabled().unwrap_or(false),
            previous: c.IsPreviousEnabled().unwrap_or(false),
            shuffle: c.IsShuffleEnabled().unwrap_or(false),
            repeat_enabled: c.IsRepeatEnabled().unwrap_or(false),
        };
        let media = Media { playing, title: song.title.clone(), artist: song.artist.clone(), album: song.album.clone(), app_id: h.app_id.clone(), position_ms: pos, position_age_ms: age, duration_ms: dur, rate, controls };
        let true_pos = pos + media.moved(age.max(0));
        Ok((media, true_pos, (song.props.clone(), (h.who, song.nth))))
    }

    /// [`super::control`] on Windows: main's MEDIA_CONTROL_PS_SCRIPT, on the session Windows calls current.
    pub fn control(action: &str) -> Result<bool> {
        let manager = wait(Manager::RequestAsync()?, 5000)?;
        let Ok(session) = manager.GetCurrentSession() else { return Ok(false) };
        press(&session, action)
    }

    fn press(session: &Session, action: &str) -> Result<bool> {
        match action {
            "playpause" => wait(session.TryTogglePlayPauseAsync()?, 5000),
            "next" => wait(session.TrySkipNextAsync()?, 5000),
            "previous" => wait(session.TrySkipPreviousAsync()?, 5000),
            "shuffle" => {
                let on = session.GetPlaybackInfo()?.IsShuffleActive().and_then(|r| r.Value()).unwrap_or(false);
                wait(session.TryChangeShuffleActiveAsync(!on)?, 5000)
            }
            "repeat" => {
                // None (0), Track (1), List (2), round again
                let now = session.GetPlaybackInfo()?.AutoRepeatMode().and_then(|r| r.Value()).map(|m| m.0).unwrap_or(0);
                let next = MediaPlaybackAutoRepeatMode(match now {
                    0 => 1,
                    1 => 2,
                    _ => 0,
                });
                wait(session.TryChangeAutoRepeatModeAsync(next)?, 5000)
            }
            _ => Ok(false),
        }
    }

    /// The current session's app id and play state (4 playing, 5 paused), for the test.
    #[cfg(test)]
    pub fn current() -> Result<(String, i32)> {
        let session = wait(Manager::RequestAsync()?, 5000)?.GetCurrentSession()?;
        Ok((session.SourceAppUserModelId()?.to_string(), session.GetPlaybackInfo()?.PlaybackStatus()?.0))
    }

    /// The cover's type and bytes; None when the app gives none (or an odd size).
    fn read_thumb(p: &Props) -> Result<Option<(String, Vec<u8>)>> {
        let Ok(thumb) = p.Thumbnail() else { return Ok(None) };
        let stream = wait(thumb.OpenReadAsync()?, 2000)?;
        let size = stream.Size()?;
        if size == 0 || size > ART_MAX {
            return Ok(None);
        }
        let mime = stream.ContentType().map(|h| h.to_string()).unwrap_or_default();
        let mime = if mime.trim().is_empty() { "image/jpeg".to_string() } else { mime };
        let reader = DataReader::CreateDataReader(&stream.GetInputStreamAt(0)?)?;
        let mut bytes = vec![0u8; size as usize];
        let mut got = 0usize;
        while (got as u64) < size {
            let n = wait(reader.LoadAsync((size - got as u64) as u32)?, 2000)? as usize;
            if n == 0 {
                break;
            }
            reader.ReadBytes(&mut bytes[got..got + n])?;
            got += n;
        }
        if (got as u64) < size {
            return Ok(None);
        }
        Ok(Some((mime, bytes)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ::core::prelude::v1::test;

    #[test]
    fn covers_told_apart_and_windows_time() {
        assert_eq!(fingerprint(b""), "0:cbf29ce484222325");
        assert_ne!(fingerprint(b"ab"), fingerprint(b"ba"));
        // 1601 to 1970 is 11,644,473,600 s; a tick is 100 ns
        let now = 1_765_000_000_000;
        let ticks = (now + 11_644_473_600_000 - 1500) * 10_000;
        assert_eq!(ms_since_ticks(ticks, now), 1500);
    }

    #[test]
    fn news_is_read_at_once_and_nothing_puts_it_off() {
        let t0 = Instant::now();
        let ms = |n: u64| t0 + Duration::from_millis(n);
        let read = |beat, ask, art| Some(Due { beat, ask, art });
        let mut p = Pace::new(Duration::from_secs(5), t0);
        assert_eq!((p.next(), p.take(ms(10))), (ms(5000), None));
        // a new song: now, and asked for once more a little later
        p.news(ms(1000), true);
        assert_eq!((p.next(), p.take(ms(1000))), (ms(1000), read(false, false, false)));
        assert_eq!((p.next(), p.take(ms(1400))), (ms(1400), read(false, true, false)));
        // a player that says something changed every 5 ms: read four times, then every 40 ms, never put off
        let mut reads = 0;
        for n in (2000..2400).step_by(5) {
            p.news(ms(n), true);
            reads += p.take(ms(n)).is_some() as u32;
        }
        assert!((10..=22).contains(&reads), "{reads}");
        assert_eq!(p.take(ms(2800)), read(false, true, false));
        // its place, pushed 40 times a second: four reads a second, and a song among them still at once
        let mut reads = 0;
        for n in (3000..4000).step_by(25) {
            p.place(ms(n));
            reads += p.take(ms(n)).is_some() as u32;
        }
        assert_eq!(reads, 4);
        p.place(ms(4001));
        p.news(ms(4002), false);
        assert_eq!(p.take(ms(4002)), read(false, false, false));
        // the beat, a whole one after the last report
        p.told(ms(4500));
        assert_eq!(p.next(), ms(9500));
        assert_eq!(p.take(ms(9501)), read(true, false, false));
        // art awaited
        p.poll(Some(Duration::ZERO), ms(9600));
        assert_eq!(p.take(ms(9700)), read(false, true, true));
        p.poll(None, ms(9700));
        assert_eq!(p.next(), ms(14501));
        // a stop between two songs: only one that lasts 40 ms is one
        assert!(!p.sure(ms(10_000)) && !p.sure(ms(10_020)));
        assert_eq!(p.next(), ms(10_040));
        assert!(p.sure(ms(10_040)));
    }

    #[test]
    fn unknown_buttons_press_nothing() {
        // turned away before any session is looked at
        assert!(!control("stop", &[]));
        assert!(!control("", &[]));
    }

    /// A real press, on a player of its own: a muted PowerShell MediaPlayer looping a silent WAV. It presses only when
    /// Windows calls that player the current session, so whatever else plays on the PC is left alone.
    #[cfg(windows)]
    #[test]
    #[ignore]
    fn presses_a_real_player() {
        use std::time::{Duration, Instant};
        let dir = std::env::temp_dir().join(format!("sf-media-control-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let wav = dir.join("silence.wav");
        let n = 48_000 * 2 * 2u32;
        let mut b = Vec::new();
        b.extend(b"RIFF");
        b.extend((36 + n).to_le_bytes());
        b.extend(b"WAVEfmt ");
        b.extend(16u32.to_le_bytes());
        b.extend(1u16.to_le_bytes());
        b.extend(1u16.to_le_bytes());
        b.extend(48_000u32.to_le_bytes());
        b.extend(96_000u32.to_le_bytes());
        b.extend(2u16.to_le_bytes());
        b.extend(16u16.to_le_bytes());
        b.extend(b"data");
        b.extend(n.to_le_bytes());
        b.resize(b.len() + n as usize, 0);
        std::fs::write(&wav, b).unwrap();
        let script = "Add-Type -AssemblyName System.Runtime.WindowsRuntime; \
            $null = [Windows.Media.Playback.MediaPlayer,Windows.Media.Playback,ContentType=WindowsRuntime]; \
            $null = [Windows.Media.Core.MediaSource,Windows.Media.Core,ContentType=WindowsRuntime]; \
            $p = New-Object Windows.Media.Playback.MediaPlayer; $p.IsMuted = $true; $p.Volume = 0; $p.IsLoopingEnabled = $true; \
            $p.Source = [Windows.Media.Core.MediaSource]::CreateFromUri([Uri]$env:SF_WAV); $p.Play(); Start-Sleep -Seconds 40";
        // the player goes, and its folder, however the test ends
        struct Player(std::process::Child, std::path::PathBuf);
        impl Drop for Player {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
                let _ = std::fs::remove_dir_all(&self.1);
            }
        }
        let child = std::process::Command::new("powershell")
            .args(["-NoProfile", "-NonInteractive", "-Command", script])
            .env("SF_WAV", &wav)
            .spawn()
            .unwrap();
        let _player = Player(child, dir);
        let ours = |id: &str| id.to_lowercase().contains("powershell");
        let until = |want: i32| {
            let t = Instant::now();
            while t.elapsed() < Duration::from_secs(8) {
                if let Ok((id, st)) = win::current() {
                    if ours(&id) && st == want {
                        return true;
                    }
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            false
        };
        if !until(4) {
            eprintln!("the test player isn't the current session ({:?}): nothing pressed", win::current().map(|c| c.0));
            return;
        }
        assert!(control("playpause", &[]), "pause taken");
        assert!(until(5), "paused");
        assert!(control("playpause", &[]), "play taken");
        assert!(until(4), "playing again");
        eprintln!("paused and played the test player");
    }

    #[test]
    fn the_place_and_a_dead_session() {
        let (mut base, mut stuck) = (None, None);
        let m = |pos: i64, age: i64, dur: i64, playing: bool| Media { position_ms: pos, position_age_ms: age, duration_ms: dur, playing, ..Default::default() };
        // pushed 2 s ago at 10 s: 12 s now
        assert_eq!(track_position(&mut base, &mut stuck, &m(10_000, 2000, 200_000, true), "a", 100_000), Some(12_000));
        // no push time: the same push keeps its first time (98 s)
        assert_eq!(track_position(&mut base, &mut stuck, &m(10_000, -1, 200_000, true), "a", 105_000), Some(17_000));
        // paused stays put
        assert_eq!(track_position(&mut base, &mut stuck, &m(10_000, -1, 200_000, false), "a", 109_000), Some(10_000));
        // a video at 1.5x, last pushed 20 s ago (a browser pushes only on a pause, a seek or another speed): 30 s on
        let fast = Media { rate: 1.5, ..m(10_000, 20_000, 200_000, true) };
        assert_eq!(track_position(&mut base, &mut stuck, &fast, "a", 130_000), Some(40_000));
        assert_eq!(Media { playing: false, ..fast }.moved(1000), 0);
        // far past its end: a closed app's session
        assert_eq!(track_position(&mut base, &mut stuck, &m(10_000, 300_000, 200_000, true), "b", 500_000), None);
        // no length and a place that stands still for 90 s while "playing"
        let (mut base, mut stuck) = (None, None);
        assert!(track_position(&mut base, &mut stuck, &m(5000, -1, 0, true), "c", 0).is_some());
        assert!(track_position(&mut base, &mut stuck, &m(5000, -1, 0, true), "c", 1000).is_some());
        assert_eq!(track_position(&mut base, &mut stuck, &m(5000, -1, 0, true), "c", 92_000), None);
    }
}
