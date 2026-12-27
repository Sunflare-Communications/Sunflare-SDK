//! sonar-cli: what this computer is playing as lines of JSON, for any language that can start a program and read what it
//! writes (node/sonar.js does). What it writes and takes is in the SDK's README, under "Any other language".

use std::io::{BufRead, Write};
use std::process::ExitCode;
use std::sync::{Arc, Mutex};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use serde_json::{Value, json};
use sonar::{Button, Event, Media, Sonar};

const HELP: &str = "sonar-cli: what this computer is playing, a line of JSON for each change

  sonar-cli [--once] [--art] [--skip <app>]...

  --once         one line about what plays now, then it ends
  --art          covers too, as base64
  --skip <app>   pass over this player (its \"app\", such as Spotify.exe); more than once for more
  --version

While it runs it takes these on its input, a line each:
  press playpause|next|previous|shuffle|repeat
  skip <app><tab><app>...        the players to pass over from now on (none: skip alone)
It ends when its input is closed.";

fn media(m: &Media) -> Value {
    let c = &m.controls;
    json!({
        "event": "media", "playing": m.playing, "title": m.title, "artist": m.artist, "album": m.album,
        "app": m.app_id, "appName": sonar::name(&m.app_id), "position": m.position_ms, "duration": m.duration_ms,
        "rate": if m.rate > 0. { m.rate } else { 1. }, "shuffle": c.shuffle_active,
        "repeat": match c.repeat.as_str() { "Track" => "track", "List" | "Playlist" => "list", _ => "none" },
        "can": { "playpause": c.play || c.pause, "next": c.next, "previous": c.previous, "shuffle": c.shuffle, "repeat": c.repeat_enabled },
    })
}

fn line(event: &Event, art: bool) -> Option<Value> {
    Some(match event {
        Event::Media(m) => media(m),
        Event::Nothing => json!({ "event": "nothing" }),
        Event::Place(at) => json!({ "event": "place", "position": at }),
        Event::Art { title, artist, picture } if art => json!({
            "event": "art", "title": title, "artist": artist,
            "type": picture.as_ref().map(|p| &p.0), "data": picture.as_ref().map(|p| STANDARD.encode(&p.1)),
        }),
        Event::Art { .. } => return None,
        Event::End => json!({ "event": "end" }),
    })
}

/// False once nobody reads it any more.
fn say(v: &Value) -> bool {
    let mut out = std::io::stdout().lock();
    writeln!(out, "{v}").and_then(|_| out.flush()).is_ok()
}

enum Told {
    Press(Option<Button>, String),
    Skip(Vec<String>),
    Unknown,
}

fn told(line: &str) -> Told {
    let line = line.trim_end_matches(['\r', '\n']);
    let (what, rest) = line.split_once(' ').unwrap_or((line, ""));
    match what {
        "press" => Told::Press(Button::named(rest.trim()), rest.trim().to_string()),
        "skip" => Told::Skip(rest.split('\t').map(str::trim).filter(|a| !a.is_empty()).map(str::to_string).collect()),
        _ => Told::Unknown,
    }
}

fn main() -> ExitCode {
    let (mut once, mut art, mut skip) = (false, false, Vec::new());
    let mut args = std::env::args().skip(1);
    while let Some(a) = args.next() {
        match a.as_str() {
            "--once" => once = true,
            "--art" => art = true,
            "--skip" => match args.next() {
                Some(app) => skip.push(app),
                None => return usage("--skip needs an app"),
            },
            "--version" => {
                println!("{}", sonar::VERSION);
                return ExitCode::SUCCESS;
            }
            "--help" | "-h" => {
                println!("{HELP}");
                return ExitCode::SUCCESS;
            }
            _ => return usage(&format!("what's {a}?")),
        }
    }
    let Some(sonar) = Sonar::open(&skip).map(Arc::new) else {
        eprintln!("sonar-cli: there's no reader for this system (it reads Windows and Linux)");
        return ExitCode::FAILURE;
    };
    let ended_by_us = Arc::new(Mutex::new(false));
    if !once {
        let (sonar, ended) = (sonar.clone(), ended_by_us.clone());
        std::thread::spawn(move || {
            for line in std::io::stdin().lock().lines() {
                let Ok(line) = line else { break };
                match told(&line) {
                    Told::Press(button, name) => {
                        let taken = button.is_some_and(|b| sonar.press(b));
                        say(&json!({ "event": "pressed", "button": name, "taken": taken }));
                    }
                    Told::Skip(apps) => sonar.skip(&apps),
                    Told::Unknown => {}
                }
            }
            // whoever started it is gone
            *ended.lock().unwrap_or_else(|e| e.into_inner()) = true;
            sonar.stop();
        });
    }
    while let Some(event) = sonar.next(None) {
        let end = event == Event::End;
        if line(&event, art).is_some_and(|v| !say(&v)) {
            break;
        }
        if end {
            // the players can't be listened to (no session bus, say): that's a failure, being told to end isn't
            let ours = *ended_by_us.lock().unwrap_or_else(|e| e.into_inner());
            return if ours { ExitCode::SUCCESS } else { ExitCode::FAILURE };
        }
        if once && matches!(event, Event::Media(_) | Event::Nothing) {
            break;
        }
    }
    ExitCode::SUCCESS
}

fn usage(why: &str) -> ExitCode {
    eprintln!("sonar-cli: {why}\n\n{HELP}");
    ExitCode::from(2)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lines_out() {
        let m = Media { playing: true, title: "T \"q\"".into(), artist: "A".into(), album: "L".into(), app_id: "Spotify.exe".into(), position_ms: 5, duration_ms: 9, ..Default::default() };
        let v = line(&Event::Media(m), false).unwrap();
        assert_eq!((v["event"].as_str(), v["title"].as_str(), v["appName"].as_str(), v["repeat"].as_str(), v["rate"].as_f64()), (Some("media"), Some("T \"q\""), Some("Spotify"), Some("none"), Some(1.)));
        assert!(!v.to_string().contains('\n'));
        let cover = Event::Art { title: "T".into(), artist: "A".into(), picture: Some(("image/png".into(), vec![1, 2, 3])) };
        assert_eq!(line(&cover, false), None);
        assert_eq!(line(&cover, true).unwrap()["data"], "AQID");
        assert!(line(&Event::Art { title: "T".into(), artist: "A".into(), picture: None }, true).unwrap()["data"].is_null());
    }

    #[test]
    fn lines_in() {
        assert!(matches!(told("press next\r"), Told::Press(Some(Button::Next), _)));
        assert!(matches!(told("press stop"), Told::Press(None, n) if n == "stop"));
        assert!(matches!(told("skip Spotify.exe\tMy Player.exe\n"), Told::Skip(a) if a == ["Spotify.exe", "My Player.exe"]));
        assert!(matches!(told("skip"), Told::Skip(a) if a.is_empty()));
        assert!(matches!(told("hello"), Told::Unknown));
    }
}
