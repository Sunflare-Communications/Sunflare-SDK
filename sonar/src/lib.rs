//! The Sonar SDK: what this computer is playing, as it changes, for any project. This is the Rust side, which the C
//! functions (ffi.rs, include/sonar.h) and the program (cli.rs) are thin layers over.
//!
//! ```no_run
//! let sonar = sonar::Sonar::open(&[]).expect("Windows or Linux");
//! while let Some(event) = sonar.next(None) {
//!     match event {
//!         sonar::Event::Media(m) => println!("{} by {} ({})", m.title, m.artist, sonar::name(&m.app_id)),
//!         sonar::Event::Nothing => println!("nothing plays"),
//!         sonar::Event::End => break,
//!         _ => {}
//!     }
//! }
//! ```
//!
//! It only reads what the players tell the system, on this computer; nothing goes over the network.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::task::{Context, Poll, Wake, Waker};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use futures::StreamExt as _;
use futures::channel::mpsc::UnboundedReceiver;
use futures::task::AtomicWaker;
use sunflare_sonar::{Base, JUMPED_MS, Report, Watch, track_position};

pub use sunflare_sonar::apps::name;
pub use sunflare_sonar::{Controls, Media};

mod ffi;

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// How often the place is read again while nothing else changes.
const BEAT_MS: u64 = 5000;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Button {
    PlayPause,
    Next,
    Previous,
    Shuffle,
    Repeat,
}

impl Button {
    pub const ALL: [Button; 5] = [Button::PlayPause, Button::Next, Button::Previous, Button::Shuffle, Button::Repeat];

    pub fn name(self) -> &'static str {
        match self {
            Button::PlayPause => "playpause",
            Button::Next => "next",
            Button::Previous => "previous",
            Button::Shuffle => "shuffle",
            Button::Repeat => "repeat",
        }
    }

    pub fn named(name: &str) -> Option<Button> {
        Button::ALL.into_iter().find(|b| b.name() == name)
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum Event {
    /// Something changed: another song, play or pause, a button that came or went, or a seek. `position_ms` is the place
    /// now; [`Sonar::position`] has it from here on.
    Media(Media),
    /// Nothing plays any more (or yet: it's the first event when nothing does).
    Nothing,
    /// Nothing changed, and this is the place now, read again. Every 5 seconds or so while something is shown.
    Place(i64),
    /// The cover of the song shown, a moment after the song: its type ("image/jpeg") and bytes, or None when the player
    /// has none. Again if the player swaps it.
    Art { title: String, artist: String, picture: Option<(String, Vec<u8>)> },
    /// It's over: [`Sonar::stop`] was called, or this system's players can't be listened to. Every call from here on says
    /// so again.
    End,
}

/// What's shown, with `position_ms` true at `at`.
struct Shown {
    media: Media,
    at: Instant,
}

impl Shown {
    fn place(&self, now: Instant) -> i64 {
        let m = &self.media;
        let at = m.position_ms + m.moved(now.saturating_duration_since(self.at).as_millis() as i64);
        if m.duration_ms > 0 { at.min(m.duration_ms) } else { at }.max(0)
    }
}

#[derive(Default)]
struct Told {
    shown: Option<Shown>,
    base: Option<Base>,
    /// Something was told already: "nothing plays" isn't said twice.
    any: bool,
}

impl Told {
    /// What a report from the reader means for the project. None: nothing it doesn't know.
    fn hear(&mut self, report: Report, now: Instant, unix_ms: i64) -> Option<Event> {
        match report {
            Report::Media(media) => {
                let media = media.filter(|m| !m.title.is_empty()).and_then(|m| {
                    // where it is by now; None for a session a closed player left behind, long past the song's end
                    // (a live stream without a length stands still for hours, so the app's other rule isn't used here)
                    let key = format!("{}::{}", m.title, m.artist);
                    let at = track_position(&mut self.base, &mut None, &m, &key, unix_ms)?;
                    Some(Media { position_ms: at.max(0), position_age_ms: 0, ..m })
                });
                let said = std::mem::replace(&mut self.any, true);
                let was = self.shown.take();
                let Some(media) = media else {
                    self.base = None;
                    return (was.is_some() || !said).then_some(Event::Nothing);
                };
                let same = was.is_some_and(|w| {
                    let on = w.place(now);
                    Media { position_ms: media.position_ms, ..w.media } == media && (on - media.position_ms).abs() <= JUMPED_MS
                });
                self.shown = Some(Shown { media: media.clone(), at: now });
                Some(if same { Event::Place(media.position_ms) } else { Event::Media(media) })
            }
            Report::Art { key, art } => {
                let m = &self.shown.as_ref()?.media;
                // (a cover read just as the song went)
                (key == format!("{}::{}", m.title, m.artist)).then(|| Event::Art { title: m.title.clone(), artist: m.artist.clone(), picture: art })
            }
        }
    }
}

/// Listens to this computer's media players. Everything on it can be called from any thread; [`next`](Sonar::next) is
/// for one at a time (a second waits its turn).
pub struct Sonar {
    watch: Watch,
    reports: Mutex<UnboundedReceiver<Report>>,
    told: Mutex<Told>,
    stopped: AtomicBool,
    waiting: AtomicWaker,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

struct Unpark(std::thread::Thread);

impl Wake for Unpark {
    fn wake(self: Arc<Self>) {
        self.0.unpark();
    }
}

impl Sonar {
    /// Starts listening, passing over the players in `skip` (by [`Media::app_id`], any case; on Linux without the per-run
    /// .instance ending). None on a system Sonar can't read (it reads Windows and Linux).
    pub fn open(skip: &[String]) -> Option<Sonar> {
        let (watch, reports) = Watch::start(BEAT_MS, skip.to_vec())?;
        Some(Sonar { watch, reports: Mutex::new(reports), told: Mutex::default(), stopped: AtomicBool::new(false), waiting: AtomicWaker::new() })
    }

    /// The next event, waiting for it at most `wait` (None: however long it takes). None when nothing came in time.
    pub fn next(&self, wait: Option<Duration>) -> Option<Event> {
        let until = wait.and_then(|w| Instant::now().checked_add(w));
        let mut reports = lock(&self.reports);
        let waker = Waker::from(Arc::new(Unpark(std::thread::current())));
        let mut cx = Context::from_waker(&waker);
        loop {
            self.waiting.register(&waker);
            if self.stopped.load(Ordering::SeqCst) {
                return Some(Event::End);
            }
            match reports.poll_next_unpin(&mut cx) {
                Poll::Ready(Some(report)) => {
                    let unix = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64);
                    let event = lock(&self.told).hear(report, Instant::now(), unix);
                    if event.is_some() {
                        return event;
                    }
                }
                Poll::Ready(None) => {
                    lock(&self.told).shown = None;
                    return Some(Event::End);
                }
                Poll::Pending => match until {
                    None => std::thread::park(),
                    Some(until) => {
                        let left = until.saturating_duration_since(Instant::now());
                        if left.is_zero() {
                            return None;
                        }
                        std::thread::park_timeout(left);
                    }
                },
            }
        }
    }

    /// Where the song shown is right now, in milliseconds: it moves on by itself between events. None when nothing plays.
    /// It knows of what [`next`](Sonar::next) has given, so keep calling that.
    pub fn position(&self) -> Option<i64> {
        lock(&self.told).shown.as_ref().map(|s| s.place(Instant::now()))
    }

    /// Presses a button of the player that's shown. True when the player took it. It waits on the player for up to a few
    /// seconds; the event about what changed comes as any other does.
    pub fn press(&self, button: Button) -> bool {
        !self.stopped.load(Ordering::SeqCst) && self.watch.press(button.name())
    }

    /// The players to pass over from now on, in place of the ones before.
    pub fn skip(&self, apps: &[String]) {
        self.watch.skip(apps.to_vec());
    }

    /// Ends it: a [`next`](Sonar::next) that waits returns [`Event::End`] at once.
    pub fn stop(&self) {
        self.stopped.store(true, Ordering::SeqCst);
        self.waiting.wake();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn song(title: &str, at: i64, playing: bool) -> Media {
        Media { playing, title: title.into(), artist: "A".into(), app_id: "Spotify.exe".into(), position_ms: at, duration_ms: 200_000, rate: 1., ..Default::default() }
    }

    #[test]
    fn a_project_hears_of_changes_alone() {
        let t0 = Instant::now();
        let (mut t, unix) = (Told::default(), 1_000_000i64);
        let mut hear = |r: Report, ms: u64| t.hear(r, t0 + Duration::from_millis(ms), unix + ms as i64);
        // nothing plays: said once
        assert_eq!(hear(Report::Media(None), 0), Some(Event::Nothing));
        assert_eq!(hear(Report::Media(None), 5000), None);
        // a song, pushed 2 s before it was read: its place is worked out
        let m = Media { position_age_ms: 2000, ..song("One", 10_000, true) };
        assert_eq!(hear(Report::Media(Some(m.clone())), 6000), Some(Event::Media(song("One", 12_000, true))));
        // on where it should be: only the place
        assert_eq!(hear(Report::Media(Some(Media { position_age_ms: 7000, ..m.clone() })), 11_000), Some(Event::Place(17_000)));
        // a seek, a pause, the same place while paused
        assert_eq!(hear(Report::Media(Some(song("One", 90_000, true))), 12_000), Some(Event::Media(song("One", 90_000, true))));
        assert_eq!(hear(Report::Media(Some(song("One", 91_000, false))), 13_000), Some(Event::Media(song("One", 91_000, false))));
        assert_eq!(hear(Report::Media(Some(song("One", 91_000, false))), 18_000), Some(Event::Place(91_000)));
        // its cover, and one that's too late
        let art = |key: &str| Report::Art { key: key.into(), art: Some(("image/png".into(), vec![1])) };
        assert_eq!(hear(art("One::A"), 18_100), Some(Event::Art { title: "One".into(), artist: "A".into(), picture: Some(("image/png".into(), vec![1])) }));
        assert_eq!(hear(art("Zero::A"), 18_200), None);
        // another song without a title yet: nothing to show
        assert_eq!(hear(Report::Media(Some(song("", 0, true))), 19_000), Some(Event::Nothing));
        assert_eq!(hear(art("::A"), 19_100), None);
    }

    #[test]
    fn a_player_that_keeps_no_time_and_one_that_left_its_song_behind() {
        let t0 = Instant::now();
        let mut t = Told::default();
        let mut hear = |m: Media, ms: u64| t.hear(Report::Media(Some(m)), t0 + Duration::from_millis(ms), ms as i64);
        // it pushed 10 s once and never says when: counted from the first time, not back to 10 s with each beat
        let m = Media { position_age_ms: -1, ..song("One", 10_000, true) };
        assert_eq!(hear(m.clone(), 0), Some(Event::Media(song("One", 10_000, true))));
        assert_eq!(hear(m, 5000), Some(Event::Place(15_000)));
        // a radio stream without a length: still there after minutes
        let radio = Media { duration_ms: 0, position_age_ms: -1, ..song("Radio", 0, true) };
        assert!(matches!(hear(radio.clone(), 6000), Some(Event::Media(_))));
        for n in 2..60 {
            assert!(matches!(hear(radio.clone(), 5000 * n), Some(Event::Place(_))), "{n}");
        }
        // "playing" half a minute past its end
        assert_eq!(hear(Media { position_age_ms: 231_000, ..song("One", 0, true) }, 300_000), Some(Event::Nothing));
    }

    #[test]
    fn the_place_moves_on_and_stops_at_the_end() {
        let at = Instant::now();
        let place = |m: Media, ms: u64| Shown { media: m, at }.place(at + Duration::from_millis(ms));
        assert_eq!(place(song("a", 10_000, true), 2500), 12_500);
        assert_eq!(place(song("a", 10_000, false), 2500), 10_000);
        assert_eq!(place(Media { rate: 1.5, ..song("a", 10_000, true) }, 2000), 13_000);
        assert_eq!(place(song("a", 199_000, true), 9000), 200_000);
    }

    #[test]
    fn buttons_by_name() {
        assert!(Button::ALL.into_iter().all(|b| Button::named(b.name()) == Some(b) && sunflare_sonar::ACTIONS.contains(&b.name())));
        assert_eq!(Button::named("stop"), None);
    }

    /// (SF_SONAR_ONLY, which debug builds of the reader know, keeps this PC's own players out of it)
    #[cfg(any(windows, target_os = "linux"))]
    #[test]
    fn stop_ends_a_wait_at_once() {
        let Some(sonar) = Sonar::open(&[]) else { return };
        std::thread::scope(|s| {
            let waits = s.spawn(|| while sonar.next(None) != Some(Event::End) {});
            std::thread::sleep(Duration::from_millis(300));
            let t = Instant::now();
            sonar.stop();
            waits.join().unwrap();
            assert!(t.elapsed() < Duration::from_millis(500), "{:?}", t.elapsed());
        });
        assert_eq!(sonar.next(Some(Duration::ZERO)), Some(Event::End));
        assert!(!sonar.press(Button::PlayPause), "nothing pressed once it's over");
    }
}
