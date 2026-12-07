//! "Stop when a call ends": the countdown of "Call ended?" and its four guards, driven tick by
//! tick with made-up scans.

use call_prompt::apps::lookup;
use call_prompt::mic::Heard;
use call_prompt::session::{
    Action, Capture, Observation, Phase, Session, Stage, CALL_END, CALL_END_GRACE, RECORDING_TICK,
    TICK,
};
use std::time::Duration;

const ZOOM: &str = "us.zoom.xos";
const CHROME: &str = "com.google.Chrome";
const SLACK: &str = "com.tinyspeck.slackmacgap";

fn app(bundle_id: &str, playing: bool) -> Heard {
    Heard {
        app: lookup(bundle_id).expect("a listed app"),
        playing,
    }
}

/// A session, its clock and the recording that exists, if any.
struct Call {
    session: Session,
    now: Duration,
    log: Vec<(Duration, Action)>,
    recording: Option<Capture>,
}

impl Call {
    fn new(offer: bool, stop_on_end: bool) -> Self {
        Call {
            session: Session::with_settings(offer, stop_on_end),
            now: Duration::from_secs(1000),
            log: Vec::new(),
            recording: None,
        }
    }

    fn record(&mut self, actions: Vec<Action>) -> Vec<Action> {
        for action in &actions {
            self.log.push((self.now, *action));
        }
        actions
    }

    fn begin(&mut self, id: &str) {
        self.recording = Some(Capture {
            id: id.into(),
            elapsed_ms: 0,
            paused: false,
        });
    }

    fn pause(&mut self, paused: bool) {
        self.recording.as_mut().expect("a recording").paused = paused;
    }

    fn end(&mut self) {
        self.recording = None;
    }

    fn tick(&mut self, heard: Option<&[Heard]>) -> Vec<Action> {
        if let Some(capture) = self.recording.as_mut() {
            if !capture.paused {
                capture.elapsed_ms += 500;
            }
        }
        let capture = self.recording.clone();
        let actions = self.session.tick(
            self.now,
            &Observation {
                heard,
                recording: capture.is_some(),
                live: capture.as_ref().is_some_and(|capture| !capture.paused),
                capture: capture.as_ref(),
            },
        );
        self.record(actions)
    }

    /// Ticks every 2 s for `seconds` (the first one now), with the same scan each time.
    fn run(&mut self, seconds: u64, heard: &[Heard]) -> Vec<Action> {
        let mut actions = Vec::new();
        let end = self.now + Duration::from_secs(seconds);
        while self.now < end {
            actions.extend(self.tick(Some(heard)));
            self.now += TICK;
        }
        actions
    }

    fn stops(&self) -> usize {
        self.log
            .iter()
            .filter(|(_, action)| *action == Action::StopAfterCall)
            .count()
    }

    fn first(&self, wanted: fn(&Action) -> bool) -> Option<Duration> {
        self.log
            .iter()
            .find(|(_, action)| wanted(action))
            .map(|(at, _)| *at)
    }

    fn keep(&mut self) -> Vec<Action> {
        let actions = self.session.keep_recording(self.now);
        self.record(actions)
    }

    fn stop(&mut self) -> Vec<Action> {
        let actions = self.session.stop(self.now);
        self.record(actions)
    }
}

fn ending(action: &Action) -> bool {
    matches!(action, Action::Ending(_))
}

fn stopped(action: &Action) -> bool {
    *action == Action::StopAfterCall
}

/// A call offered, started from the tile, recording: the tile is the bar. Returns the time the
/// call's app was last heard.
fn tile_recording(call: &mut Call) -> Duration {
    let zoom = [app(ZOOM, false)];
    call.run(10, &zoom);
    assert_eq!(call.session.stage(), Stage::Offered);
    let now = call.now;
    let actions = call.session.start(now);
    call.record(actions);
    call.begin("rec-1");
    call.tick(Some(&zoom));
    assert_eq!(call.session.stage(), Stage::Recording);
    assert!(call.session.from_tile());
    call.now
}

#[test]
fn the_grace_is_twenty_seconds_after_the_thirty_second_call_end() {
    assert_eq!(CALL_END, Duration::from_secs(30));
    assert_eq!(CALL_END_GRACE, Duration::from_secs(20));
}

#[test]
fn a_call_that_ends_shows_call_ended_then_stops_the_recording_fifty_seconds_after_hang_up() {
    let mut call = Call::new(true, true);
    let last_heard = tile_recording(&mut call);
    call.now += TICK;
    call.run(120, &[]);
    let shown = call.first(ending).expect("Call ended? shows");
    assert_eq!(shown, last_heard + CALL_END);
    let (_, first) = call.log.iter().find(|(_, a)| ending(a)).unwrap();
    assert_eq!(
        *first,
        Action::Ending(20_000),
        "the countdown starts at 20 s"
    );
    let stop = call.first(stopped).expect("the recording is stopped");
    assert_eq!(stop, last_heard + CALL_END + CALL_END_GRACE);
    assert_eq!(call.stops(), 1, "one stop");
    // While the recorder stops, the tile is the bar again; then hidden, and the call is over.
    call.end();
    call.now += RECORDING_TICK;
    let actions = call.tick(Some(&[]));
    assert!(actions.contains(&Action::Hide), "{actions:?}");
    assert_eq!(call.session.stage(), Stage::Idle);
    assert_eq!(call.session.phase(), Phase::Hidden);
}

#[test]
fn the_countdown_goes_to_the_tile_on_every_tick_and_reaches_the_stop() {
    let mut call = Call::new(true, true);
    tile_recording(&mut call);
    call.now += TICK;
    call.run(30, &[]);
    assert_eq!(call.session.stage(), Stage::Ending);
    assert_eq!(call.session.phase(), Phase::Ending);
    let deadline = call.session.ending_deadline().expect("a deadline");
    let mut last = u64::MAX;
    while call.session.stage() == Stage::Ending {
        call.now += RECORDING_TICK;
        // Half the ticks skip the microphone (`heard: None`): the countdown runs on.
        let heard: Option<&[Heard]> = if call.now.as_millis().is_multiple_of(2000) {
            Some(&[])
        } else {
            None
        };
        for action in call.tick(heard) {
            if let Action::Ending(remaining) = action {
                assert!(remaining < last, "the countdown only goes down");
                last = remaining;
            }
        }
    }
    assert!(call.now >= deadline);
    assert_eq!(call.stops(), 1);
    assert!(last <= 500);
}

#[test]
fn the_tile_state_of_call_ended_carries_the_countdown() {
    let mut call = Call::new(true, true);
    tile_recording(&mut call);
    call.now += TICK;
    call.run(30, &[]);
    let deadline = call.session.ending_deadline().unwrap();
    assert_eq!(
        serde_json::to_value(call.session.tile_at(deadline - Duration::from_secs(7))).unwrap(),
        serde_json::json!({ "phase": "ending", "remainingMs": 7_000 })
    );
    assert_eq!(
        call.session
            .tile_action_at(deadline - Duration::from_secs(3)),
        Action::Ending(3_000)
    );
}

#[test]
fn a_recording_started_in_the_app_during_a_call_is_stopped_too() {
    let mut call = Call::new(true, true);
    let zoom = [app(ZOOM, false)];
    call.begin("rec-app");
    call.run(10, &zoom);
    assert_eq!(call.session.stage(), Stage::Recording);
    assert!(!call.session.from_tile());
    call.run(60, &[]);
    assert_eq!(call.stops(), 1, "every recording of a detected call");
}

#[test]
fn with_the_setting_off_nothing_changes() {
    let mut call = Call::new(true, false);
    tile_recording(&mut call);
    call.now += TICK;
    call.run(600, &[]);
    assert!(call.first(ending).is_none());
    assert_eq!(call.stops(), 0);
    assert_eq!(call.session.stage(), Stage::Recording, "the bar stays");

    let mut app_started = Call::new(true, false);
    app_started.begin("rec-app");
    app_started.run(10, &[app(ZOOM, false)]);
    app_started.run(120, &[]);
    assert_eq!(app_started.stops(), 0);
    assert_eq!(app_started.session.stage(), Stage::Idle, "its bar hides");
}

// Guard 1: no call app owns a call, so nothing is stopped.
#[test]
fn a_recording_without_a_call_is_never_stopped() {
    let mut call = Call::new(true, true);
    call.begin("dictation");
    call.run(600, &[]);
    assert_eq!(call.session.stage(), Stage::Idle);
    assert!(call.session.app().is_none());
    assert!(call.first(ending).is_none());
    assert_eq!(call.stops(), 0);
}

// Guard 1 too: a browser that only captures (dictation in a web page) is not a call.
#[test]
fn a_browser_that_only_captured_is_not_a_call_to_stop() {
    let mut call = Call::new(true, true);
    call.begin("rec-dictation");
    call.run(30, &[app(CHROME, false)]);
    assert_eq!(call.session.stage(), Stage::Recording, "the bar follows it");
    call.run(120, &[]);
    assert!(call.first(ending).is_none());
    assert_eq!(call.stops(), 0);
}

#[test]
fn a_browser_call_that_played_is_stopped() {
    let mut call = Call::new(true, true);
    call.begin("rec-meet");
    call.run(30, &[app(CHROME, true)]);
    call.run(120, &[]);
    assert_eq!(call.stops(), 1);
}

// Guard 2: the call's app capturing again during the countdown cancels it.
#[test]
fn a_rejoin_during_the_countdown_cancels_it_and_the_recording_goes_on() {
    let mut call = Call::new(true, true);
    tile_recording(&mut call);
    call.now += TICK;
    call.run(34, &[]);
    assert_eq!(call.session.stage(), Stage::Ending);
    let zoom = [app(ZOOM, false)];
    let actions = call.tick(Some(&zoom));
    assert!(
        matches!(actions.as_slice(), [Action::Recording(_)]),
        "{actions:?}"
    );
    assert_eq!(call.session.stage(), Stage::Recording);
    assert_eq!(call.session.phase(), Phase::Recording);
    assert_eq!(call.session.reason(), "rejoined");
    assert!(call.session.ending_deadline().is_none());
    call.run(300, &zoom);
    assert_eq!(call.stops(), 0);
    // The rejoined call ends for good later: asked again (no "Keep recording" was pressed).
    call.run(120, &[]);
    assert_eq!(call.stops(), 1);
}

#[test]
fn a_rejoin_without_the_offer_hides_the_card() {
    let mut call = Call::new(false, true);
    call.begin("rec-1");
    call.run(10, &[app(ZOOM, false)]);
    call.run(34, &[]);
    assert_eq!(call.session.phase(), Phase::Ending);
    let actions = call.tick(Some(&[app(ZOOM, false)]));
    assert_eq!(actions, [Action::Hide, Action::Phase(Phase::Hidden)]);
    assert_eq!(call.session.stage(), Stage::Recording);
}

// Guard 3: "Keep recording" latches for that recording.
#[test]
fn keep_recording_latches_for_the_recording_and_never_asks_again() {
    let mut call = Call::new(true, true);
    tile_recording(&mut call);
    call.now += TICK;
    call.run(34, &[]);
    assert_eq!(call.session.stage(), Stage::Ending);
    let actions = call.keep();
    assert!(
        matches!(actions.as_slice(), [Action::Recording(_)]),
        "back to the bar: {actions:?}"
    );
    assert_eq!(call.session.stage(), Stage::Recording);
    assert_eq!(call.session.reason(), "keep_recording");
    assert!(call.keep().is_empty(), "only during the countdown");
    call.run(300, &[]);
    assert_eq!(call.stops(), 0);
    assert_eq!(
        call.log
            .iter()
            .filter(|(_, a)| *a == Action::Ending(20_000))
            .count(),
        1,
        "asked once"
    );
}

#[test]
fn a_kept_recording_is_not_asked_again_in_a_later_call_but_the_next_recording_is() {
    let mut call = Call::new(true, true);
    call.begin("rec-1");
    call.run(10, &[app(ZOOM, false)]);
    call.run(34, &[]);
    assert_eq!(call.session.stage(), Stage::Ending);
    call.keep();
    // The same recording goes on into a second call, which ends too.
    let slack = [app(SLACK, false)];
    call.run(20, &slack);
    assert_eq!(call.session.stage(), Stage::Recording);
    call.run(120, &[]);
    assert_eq!(
        call.log
            .iter()
            .filter(|(_, a)| *a == Action::Ending(20_000))
            .count(),
        1,
        "asked once"
    );
    assert_eq!(call.stops(), 0, "kept, also in a later call");
    // A new recording in a new call is asked again.
    call.end();
    call.run(4, &[]);
    call.begin("rec-2");
    call.run(20, &slack);
    call.run(120, &[]);
    assert_eq!(call.stops(), 1);
}

#[test]
fn keep_recording_on_a_recording_started_in_the_app_hides_the_card() {
    let mut call = Call::new(true, true);
    call.begin("rec-app");
    call.run(10, &[app(ZOOM, false)]);
    call.run(34, &[]);
    assert_eq!(call.session.stage(), Stage::Ending);
    assert_eq!(call.keep(), [Action::Hide, Action::Phase(Phase::Hidden)]);
    assert_eq!(call.session.stage(), Stage::Idle);
    call.run(300, &[]);
    assert_eq!(call.stops(), 0);
}

// Guard 4: a paused recording is never stopped.
#[test]
fn a_recording_paused_when_the_call_ends_is_never_stopped_even_once_resumed() {
    let mut call = Call::new(true, true);
    tile_recording(&mut call);
    call.pause(true);
    call.now += TICK;
    call.run(120, &[]);
    assert!(call.first(ending).is_none());
    call.pause(false);
    call.run(300, &[]);
    assert!(call.first(ending).is_none(), "resumed after the call");
    assert_eq!(call.stops(), 0);
}

#[test]
fn a_pause_during_the_countdown_cancels_it() {
    let mut call = Call::new(true, true);
    tile_recording(&mut call);
    call.now += TICK;
    call.run(34, &[]);
    assert_eq!(call.session.stage(), Stage::Ending);
    call.pause(true);
    let actions = call.tick(Some(&[]));
    assert!(
        matches!(actions.as_slice(), [Action::Recording(state)] if state.paused),
        "{actions:?}"
    );
    call.run(300, &[]);
    assert_eq!(call.stops(), 0);
}

#[test]
fn stop_now_stops_once() {
    let mut call = Call::new(true, true);
    tile_recording(&mut call);
    call.now += TICK;
    call.run(34, &[]);
    let actions = call.stop();
    assert!(actions.ends_with(&[Action::StopAfterCall]), "{actions:?}");
    assert!(call.stop().is_empty(), "one click, one stop");
    call.run(60, &[]);
    assert_eq!(call.stops(), 1, "the deadline sends no second stop");
    assert_eq!(call.session.reason(), "stop_now");
}

#[test]
fn a_recording_stopped_in_the_app_during_the_countdown_ends_the_call() {
    let mut call = Call::new(true, true);
    tile_recording(&mut call);
    call.now += TICK;
    call.run(34, &[]);
    call.end();
    let actions = call.tick(Some(&[]));
    assert_eq!(actions, [Action::Hide, Action::Phase(Phase::Hidden)]);
    assert_eq!(call.session.stage(), Stage::Idle);
    call.run(60, &[]);
    assert_eq!(call.stops(), 0);
}

#[test]
fn turning_the_setting_off_during_the_countdown_cancels_it() {
    let mut call = Call::new(true, true);
    tile_recording(&mut call);
    call.now += TICK;
    call.run(34, &[]);
    let actions = call.session.set_stop_on_end(call.now, false);
    assert!(
        matches!(actions.as_slice(), [Action::Recording(_)]),
        "{actions:?}"
    );
    call.run(300, &[]);
    assert_eq!(call.stops(), 0);
}

#[test]
fn without_the_offer_there_is_no_tile_until_the_call_ends() {
    let mut call = Call::new(false, true);
    let zoom = [app(ZOOM, false)];
    call.run(60, &zoom);
    assert!(call.log.is_empty(), "no offer: {:?}", call.log);
    call.begin("rec-1");
    call.run(60, &zoom);
    assert!(call.log.is_empty(), "no bar: {:?}", call.log);
    assert_eq!(call.session.stage(), Stage::Recording);
    call.run(30, &[]);
    assert_eq!(
        call.log.iter().map(|(_, a)| *a).take(2).collect::<Vec<_>>(),
        [Action::Ending(20_000), Action::Show]
    );
    call.run(30, &[]);
    assert_eq!(call.stops(), 1);
    assert_eq!(call.session.phase(), Phase::Hidden, "hidden once stopped");
    call.end();
    call.run(10, &[]);
    assert_eq!(call.session.stage(), Stage::Idle);
}

#[test]
fn without_the_offer_a_recording_over_during_the_call_brings_no_offer() {
    let mut call = Call::new(false, true);
    let zoom = [app(ZOOM, false)];
    call.begin("rec-1");
    call.run(20, &zoom);
    call.end();
    call.run(300, &zoom);
    assert!(call.log.is_empty(), "{:?}", call.log);
}

#[test]
fn a_sleep_that_ends_the_call_asks_too_but_not_when_the_call_app_is_still_heard() {
    let mut asleep = Call::new(true, true);
    tile_recording(&mut asleep);
    asleep.now += Duration::from_secs(60);
    asleep.tick(Some(&[]));
    assert_eq!(asleep.session.stage(), Stage::Ending);

    let mut still_on = Call::new(true, true);
    tile_recording(&mut still_on);
    still_on.now += Duration::from_secs(60);
    still_on.tick(Some(&[app(ZOOM, false)]));
    assert_ne!(still_on.session.stage(), Stage::Ending);
    still_on.run(60, &[app(ZOOM, false)]);
    assert_eq!(still_on.stops(), 0);

    // A skipped look after the sleep says nothing: no countdown on it.
    let mut unknown = Call::new(true, true);
    tile_recording(&mut unknown);
    unknown.now += Duration::from_secs(60);
    unknown.tick(None);
    assert_ne!(unknown.session.stage(), Stage::Ending);
}

#[test]
fn turning_the_offer_off_and_on_forgets_the_call_but_keeps_the_latch() {
    let mut call = Call::new(true, true);
    tile_recording(&mut call);
    call.now += TICK;
    call.run(34, &[]);
    call.keep();
    {
        let actions = call.session.set_offer(false);
        call.record(actions);
    }
    assert_eq!(call.session.stage(), Stage::Idle);
    {
        let actions = call.session.set_offer(true);
        call.record(actions);
    }
    call.run(20, &[app(ZOOM, false)]);
    call.run(120, &[]);
    assert_eq!(call.stops(), 0, "rec-1 was kept");
}

/// A small deterministic generator, so that the test needs no dependency.
struct Random(u64);

impl Random {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }

    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
}

#[test]
fn over_random_input_the_guards_always_hold() {
    let pool = [ZOOM, CHROME, SLACK, "com.apple.avconferenced"];
    let (mut endings, mut stops) = (0, 0);
    for seed in 1..=200u64 {
        let mut random = Random(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1);
        let offer = random.below(2) == 0;
        let mut session = Session::with_settings(offer, true);
        let mut now = Duration::from_secs(50);
        let mut capture: Option<Capture> = None;
        let mut generation = 0u64;
        let mut kept: Vec<String> = Vec::new();
        let mut stopped: Vec<String> = Vec::new();
        for _ in 0..3000 {
            let mut ticked = false;
            let actions = match random.below(25) {
                0 => session.start(now),
                1 => session.dismiss(now),
                2 => {
                    let in_ending = session.stage() == Stage::Ending;
                    let actions = session.keep_recording(now);
                    if in_ending {
                        kept.push(capture.as_ref().expect("a recording").id.clone());
                    } else {
                        assert!(
                            actions.is_empty(),
                            "seed {seed}: keep outside the countdown"
                        );
                    }
                    actions
                }
                3 => session.stop(now),
                _ => {
                    ticked = true;
                    if random.below(40) == 0 {
                        capture = match capture {
                            Some(_) => None,
                            None => {
                                generation += 1;
                                Some(Capture {
                                    id: format!("rec-{generation}"),
                                    elapsed_ms: 0,
                                    paused: false,
                                })
                            }
                        };
                    }
                    if let Some(capture) = capture.as_mut() {
                        if random.below(30) == 0 {
                            capture.paused = !capture.paused;
                        }
                    }
                    let mut heard = Vec::new();
                    if random.below(3) != 0 {
                        for id in pool {
                            if random.below(2) == 0 {
                                let entry = app(id, random.below(3) != 0);
                                if !heard.iter().any(|seen: &Heard| seen.app == entry.app) {
                                    heard.push(entry);
                                }
                            }
                        }
                    }
                    let failed = random.below(4) == 0;
                    session.tick(
                        now,
                        &Observation {
                            heard: (!failed).then_some(heard.as_slice()),
                            recording: capture.is_some(),
                            live: capture.as_ref().is_some_and(|c| !c.paused),
                            capture: capture.as_ref(),
                        },
                    )
                }
            };
            for action in &actions {
                match action {
                    Action::Ending(_) => {
                        endings += 1;
                        let current = capture.as_ref().expect("Call ended? needs a recording");
                        assert!(
                            !kept.contains(&current.id),
                            "seed {seed}: asked again after Keep recording"
                        );
                        assert!(session.app().is_some(), "seed {seed}: no call");
                    }
                    Action::StopAfterCall => {
                        stops += 1;
                        let current = capture.as_ref().expect("a stop needs a recording");
                        assert!(!current.paused, "seed {seed}: a paused recording stopped");
                        assert!(
                            !kept.contains(&current.id),
                            "seed {seed}: a kept one stopped"
                        );
                        assert!(
                            !stopped.contains(&current.id),
                            "seed {seed}: two stops for one recording"
                        );
                        stopped.push(current.id.clone());
                    }
                    Action::Phase(Phase::Offered) => {
                        assert!(offer, "seed {seed}: an offer while off")
                    }
                    Action::Recording(_) => assert!(offer, "seed {seed}: a bar while off"),
                    _ => {}
                }
            }
            if ticked && session.phase() == Phase::Ending {
                assert!(
                    capture.is_some(),
                    "seed {seed}: Call ended? with no recording"
                );
                assert_eq!(session.stage(), Stage::Ending);
            }
            now += match random.below(40) {
                0 => Duration::from_secs(45),
                1..=10 => Duration::from_millis(500),
                _ => TICK,
            };
        }
    }
    assert!(
        endings > 100 && stops > 20,
        "the input exercises both: {endings} endings, {stops} stops"
    );
}
