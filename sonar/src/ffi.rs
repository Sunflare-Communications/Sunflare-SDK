//! The C functions of sonar.dll and libsonar.so: include/sonar.h says what each does. The structs here are laid out as
//! the ones there; a new field goes at the end, so programs built with an older header go on working.

use std::ffi::{CStr, CString, c_char};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::Mutex;
use std::time::Duration;

use crate::{Button, Event, Media, Sonar, lock, name};

const MEDIA: i32 = 1;
const NOTHING: i32 = 2;
const ART: i32 = 3;
const END: i32 = 4;

#[repr(C)]
pub struct SonarEvent {
    kind: i32,
    playing: i32,
    title: *const c_char,
    artist: *const c_char,
    album: *const c_char,
    app: *const c_char,
    app_name: *const c_char,
    position_ms: i64,
    duration_ms: i64,
    rate: f64,
    shuffle: i32,
    repeat: i32,
    buttons: u32,
    art_type: *const c_char,
    art: *const u8,
    art_size: usize,
}

/// What the last event pointed to, kept until the next one.
struct Held {
    event: SonarEvent,
    texts: [CString; 6],
    art: Vec<u8>,
}

// SAFETY: the pointers in `event` go to `texts` and `art` beside it, which nothing changes before the next event
unsafe impl Send for Held {}

/// `sonar` in the header.
pub struct Handle {
    sonar: Sonar,
    held: Mutex<Held>,
}

fn text(s: &str) -> CString {
    CString::new(s.replace('\0', "")).unwrap_or_default()
}

fn buttons(m: &Media) -> u32 {
    let c = &m.controls;
    [c.play || c.pause, c.next, c.previous, c.shuffle, c.repeat_enabled].into_iter().enumerate().map(|(i, on)| (on as u32) << i).sum()
}

impl Held {
    fn new() -> Self {
        let null = std::ptr::null();
        let event = SonarEvent {
            kind: 0, playing: 0, title: null, artist: null, album: null, app: null, app_name: null, position_ms: 0, duration_ms: 0, rate: 1.,
            shuffle: 0, repeat: 0, buttons: 0, art_type: null, art: std::ptr::null(), art_size: 0,
        };
        let mut held = Held { event, texts: Default::default(), art: Vec::new() };
        held.point();
        held
    }

    /// The event's texts, never null: empty where there's nothing to say.
    fn point(&mut self) {
        let [title, artist, album, app, app_name, art_type] = self.texts.each_ref().map(|t| t.as_ptr());
        let e = &mut self.event;
        (e.title, e.artist, e.album, e.app, e.app_name, e.art_type) = (title, artist, album, app, app_name, art_type);
        e.art = if self.art.is_empty() { std::ptr::null() } else { self.art.as_ptr() };
        e.art_size = self.art.len();
    }

    /// False for one the header doesn't have: the place read again, which sonar_position() knows.
    fn put(&mut self, event: Event) -> bool {
        let mut held = Held::new();
        match event {
            Event::Place(_) => return false,
            Event::Nothing => held.event.kind = NOTHING,
            Event::End => held.event.kind = END,
            Event::Media(m) => {
                held.texts = [text(&m.title), text(&m.artist), text(&m.album), text(&m.app_id), text(&name(&m.app_id)), CString::default()];
                let e = &mut held.event;
                (e.kind, e.playing) = (MEDIA, m.playing as i32);
                (e.position_ms, e.duration_ms) = (m.position_ms, m.duration_ms);
                e.rate = if m.rate > 0. { m.rate } else { 1. };
                e.shuffle = m.controls.shuffle_active as i32;
                e.repeat = match m.controls.repeat.as_str() {
                    "Track" => 1,
                    "List" | "Playlist" => 2,
                    _ => 0,
                };
                e.buttons = buttons(&m);
            }
            Event::Art { title, artist, picture } => {
                held.event.kind = ART;
                let (kind, art) = picture.unwrap_or_default();
                held.texts = [text(&title), text(&artist), CString::default(), CString::default(), CString::default(), text(&kind)];
                held.art = art;
            }
        }
        held.point();
        *self = held;
        true
    }
}

/// A panic never crosses into the caller's code.
fn guarded<T>(or: T, f: impl FnOnce() -> T) -> T {
    catch_unwind(AssertUnwindSafe(f)).unwrap_or(or)
}

/// # Safety
/// `s` is null or a string that ends in a zero byte.
unsafe fn apps(s: *const c_char) -> Vec<String> {
    if s.is_null() {
        return Vec::new();
    }
    let s = unsafe { CStr::from_ptr(s) }.to_string_lossy().into_owned();
    s.lines().map(str::trim).filter(|l| !l.is_empty()).map(str::to_string).collect()
}

#[unsafe(no_mangle)]
pub extern "C" fn sonar_version() -> *const c_char {
    concat!(env!("CARGO_PKG_VERSION"), "\0").as_ptr().cast()
}

/// # Safety
/// As the header says: `skip` is null or a string that ends in a zero byte.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sonar_open(skip: *const c_char) -> *mut Handle {
    guarded(std::ptr::null_mut(), || match Sonar::open(&unsafe { apps(skip) }) {
        Some(sonar) => Box::into_raw(Box::new(Handle { sonar, held: Mutex::new(Held::new()) })),
        None => std::ptr::null_mut(),
    })
}

/// # Safety
/// `s` is from sonar_open and not freed yet; one thread at a time.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sonar_next(s: *mut Handle, wait_ms: i32) -> *const SonarEvent {
    guarded(std::ptr::null(), || {
        let Some(s) = (unsafe { s.as_ref() }) else { return std::ptr::null() };
        let until = u64::try_from(wait_ms).ok().map(|ms| std::time::Instant::now() + Duration::from_millis(ms));
        loop {
            let Some(event) = s.sonar.next(until.map(|u| u.saturating_duration_since(std::time::Instant::now()))) else { return std::ptr::null() };
            let mut held = lock(&s.held);
            if held.put(event) {
                return &held.event;
            }
        }
    })
}

/// # Safety
/// `s` is from sonar_open and not freed yet.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sonar_position(s: *mut Handle) -> i64 {
    guarded(-1, || unsafe { s.as_ref() }.and_then(|s| s.sonar.position()).unwrap_or(-1))
}

/// # Safety
/// `s` is from sonar_open and not freed yet.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sonar_press(s: *mut Handle, button: i32) -> i32 {
    guarded(0, || {
        let button = usize::try_from(button).ok().and_then(|b| Button::ALL.get(b).copied());
        unsafe { s.as_ref() }.zip(button).is_some_and(|(s, b)| s.sonar.press(b)) as i32
    })
}

/// # Safety
/// `s` is from sonar_open and not freed yet; `skip` is null or a string that ends in a zero byte.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sonar_skip(s: *mut Handle, skip: *const c_char) {
    guarded((), || {
        if let Some(s) = unsafe { s.as_ref() } {
            s.sonar.skip(&unsafe { apps(skip) });
        }
    })
}

/// # Safety
/// `s` is from sonar_open and not freed yet.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sonar_stop(s: *mut Handle) {
    guarded((), || {
        if let Some(s) = unsafe { s.as_ref() } {
            s.sonar.stop();
        }
    })
}

/// # Safety
/// `s` is null or from sonar_open, nothing else uses it now, and nothing does after.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sonar_free(s: *mut Handle) {
    guarded((), || {
        if !s.is_null() {
            drop(unsafe { Box::from_raw(s) });
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Controls;

    #[test]
    fn events_as_c_reads_them() {
        let mut h = Held::new();
        let read = |p: *const c_char| unsafe { CStr::from_ptr(p) }.to_str().unwrap().to_string();
        let controls = Controls { shuffle_active: true, repeat: "List".into(), pause: true, next: true, repeat_enabled: true, ..Default::default() };
        let m = Media { playing: true, title: "S\u{f8}ng\0!".into(), artist: "A".into(), app_id: "Spotify.exe".into(), position_ms: 5, duration_ms: 9, controls, ..Default::default() };
        assert!(h.put(Event::Media(m)));
        let e = &h.event;
        assert_eq!((e.kind, e.playing, read(e.title), read(e.album), read(e.app_name)), (MEDIA, 1, "S\u{f8}ng!".into(), String::new(), "Spotify".into()));
        assert_eq!((e.position_ms, e.duration_ms, e.rate, e.shuffle, e.repeat, e.buttons), (5, 9, 1., 1, 2, 0b10011));
        assert!(h.put(Event::Art { title: "T".into(), artist: "A".into(), picture: Some(("image/png".into(), vec![7, 8])) }));
        let e = &h.event;
        assert_eq!((e.kind, read(e.title), read(e.art_type), unsafe { std::slice::from_raw_parts(e.art, e.art_size) }), (ART, "T".into(), "image/png".into(), &[7u8, 8][..]));
        // the place alone is no event in C, and leaves the last one be
        assert!(!h.put(Event::Place(1)));
        assert_eq!(h.event.kind, ART);
        assert!(h.put(Event::Art { title: "T".into(), artist: "A".into(), picture: None }));
        assert!(h.event.art.is_null() && h.event.art_size == 0 && read(h.event.art_type).is_empty());
        assert!(h.put(Event::End) && h.event.kind == END && read(h.event.title).is_empty());
    }

    #[test]
    fn what_a_caller_gets_wrong() {
        let null = std::ptr::null_mut();
        unsafe {
            assert!(sonar_next(null, 0).is_null() && sonar_position(null) == -1 && sonar_press(null, 0) == 0);
            sonar_skip(null, std::ptr::null());
            sonar_stop(null);
            sonar_free(null);
            assert_eq!(apps(c" Spotify.exe \r\n\nchrome".as_ptr()), ["Spotify.exe", "chrome"]);
            assert_eq!(CStr::from_ptr(sonar_version()).to_str(), Ok(crate::VERSION));
        }
    }
}
