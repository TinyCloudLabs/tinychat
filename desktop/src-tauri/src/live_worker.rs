//! Parts of the live transcript worker that need neither the recorder nor a model.
//!
//! Kept free of `anarlog` and `tstt-engine` so `cargo test --lib --no-default-features --locked`
//! covers them on Linux CI as well as macOS.
#![cfg_attr(not(feature = "transcription"), allow(dead_code))]

use std::sync::atomic::{AtomicU64, AtomicU8, Ordering};
use std::sync::{Condvar, Mutex, MutexGuard, TryLockError};
use std::time::Duration;

use crate::live_transcript_state::LIVE_PARAKEET_110M_MODEL_ID;

const LOCK_POLL: Duration = Duration::from_millis(20);

const RUNNING: u8 = 0;
const FLUSH: u8 = 1;
const CANCEL: u8 = 2;

/// Tells a worker to stop, and tells the caller when it has.
#[derive(Default)]
pub struct StopSignal {
    request: AtomicU8,
    done: Mutex<bool>,
    done_cv: Condvar,
}

impl StopSignal {
    /// Asks the worker to stop. `flush` lets it finish the audio it already has; a later cancel
    /// overrides that, and a cancel is final.
    pub fn request_stop(&self, flush: bool) {
        self.request
            .fetch_max(if flush { FLUSH } else { CANCEL }, Ordering::AcqRel);
    }

    pub fn is_stopped(&self) -> bool {
        self.request.load(Ordering::Acquire) != RUNNING
    }

    pub fn is_cancelled(&self) -> bool {
        self.request.load(Ordering::Acquire) == CANCEL
    }

    pub fn mark_done(&self) {
        *self.done.lock().unwrap_or_else(|e| e.into_inner()) = true;
        self.done_cv.notify_all();
    }

    pub fn wait_done(&self, timeout: Duration) -> bool {
        let done = self.done.lock().unwrap_or_else(|e| e.into_inner());
        let (done, _) = self
            .done_cv
            .wait_timeout_while(done, timeout, |finished| !*finished)
            .unwrap_or_else(|e| e.into_inner());
        *done
    }

    /// Stops the worker within a bounded time. A flush that outlasts `flush_timeout` becomes a
    /// cancel. Returns whether the worker finished.
    pub fn stop_and_wait(
        &self,
        flush: bool,
        flush_timeout: Duration,
        cancel_timeout: Duration,
    ) -> bool {
        self.request_stop(flush);
        if flush && self.wait_done(flush_timeout) {
            return true;
        }
        self.request_stop(false);
        self.wait_done(cancel_timeout)
    }
}

/// Keeps one loaded model ready between recording segments.
///
/// A worker holds the model for as long as it runs, so a second model is never loaded next to it.
pub struct WarmModel<K, M> {
    held: Mutex<Option<(K, M)>>,
    uses: AtomicU64,
}

impl<K, M> Default for WarmModel<K, M> {
    fn default() -> Self {
        Self {
            held: Mutex::new(None),
            uses: AtomicU64::new(0),
        }
    }
}

impl<K: PartialEq, M> WarmModel<K, M> {
    /// Records that a segment wants the model, which keeps a scheduled release from running.
    pub fn begin_use(&self) {
        self.uses.fetch_add(1, Ordering::AcqRel);
    }

    /// Marks the present moment for `release_if_unused_since`.
    pub fn uses(&self) -> u64 {
        self.uses.load(Ordering::Acquire)
    }

    /// Waits for the previous worker to let go of the model. Returns `None` once `cancelled`.
    pub fn hold(&self, cancelled: impl Fn() -> bool) -> Option<HeldModel<'_, K, M>> {
        loop {
            if cancelled() {
                return None;
            }
            match self.held.try_lock() {
                Ok(guard) => return Some(HeldModel(guard)),
                Err(TryLockError::Poisoned(poisoned)) => {
                    return Some(HeldModel(self.discard_after_panic(poisoned.into_inner())));
                }
                Err(TryLockError::WouldBlock) => std::thread::sleep(LOCK_POLL),
            }
        }
    }

    /// Frees the model unless a segment asked for it after `uses` was read. Waits for a worker
    /// that is still ending.
    pub fn release_if_unused_since(&self, uses: u64) -> bool {
        let mut guard = match self.held.lock() {
            Ok(guard) => guard,
            Err(poisoned) => self.discard_after_panic(poisoned.into_inner()),
        };
        if self.uses() != uses {
            return false;
        }
        guard.take().is_some()
    }

    /// Frees the model when no worker holds it.
    pub fn release_if_free(&self) {
        match self.held.try_lock() {
            Ok(mut guard) => *guard = None,
            Err(TryLockError::Poisoned(poisoned)) => {
                drop(self.discard_after_panic(poisoned.into_inner()));
            }
            Err(TryLockError::WouldBlock) => {}
        }
    }

    fn discard_after_panic<'a>(
        &self,
        mut guard: MutexGuard<'a, Option<(K, M)>>,
    ) -> MutexGuard<'a, Option<(K, M)>> {
        *guard = None;
        self.held.clear_poison();
        guard
    }
}

/// The warm model slot while one worker owns it.
pub struct HeldModel<'a, K, M>(MutexGuard<'a, Option<(K, M)>>);

impl<K: PartialEq, M> HeldModel<'_, K, M> {
    /// Returns the model already loaded for `key`, or frees any other one and loads it.
    pub fn get_or_load<E>(
        &mut self,
        key: K,
        load: impl FnOnce(&K) -> Result<M, E>,
    ) -> Result<&mut M, E> {
        if !matches!(&*self.0, Some((held, _)) if *held == key) {
            *self.0 = None;
            let model = load(&key)?;
            *self.0 = Some((key, model));
        }
        Ok(&mut self.0.as_mut().expect("a model was just stored").1)
    }
}

/// Shortest time between two partial decodes of one utterance.
pub fn partial_interval(model_id: &str, gentle_partials: bool) -> Duration {
    Duration::from_millis(if gentle_partials {
        1_100
    } else if model_id == LIVE_PARAKEET_110M_MODEL_ID {
        300
    } else {
        450
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use std::sync::Arc;
    use std::time::Instant;

    const LONG: Duration = Duration::from_secs(10);
    const SHORT: Duration = Duration::from_millis(30);

    fn load(count: &Cell<u32>) -> impl Fn(&&str) -> Result<u32, String> + '_ {
        move |_| {
            count.set(count.get() + 1);
            Ok(count.get())
        }
    }

    #[test]
    fn a_cancel_overrides_a_flush_and_is_final() {
        let stop = StopSignal::default();
        assert!(!stop.is_stopped() && !stop.is_cancelled());
        stop.request_stop(true);
        assert!(stop.is_stopped() && !stop.is_cancelled());
        stop.request_stop(false);
        assert!(stop.is_cancelled());
        stop.request_stop(true);
        assert!(stop.is_cancelled());
    }

    #[test]
    fn a_flush_that_takes_too_long_becomes_a_cancel() {
        let stop = Arc::new(StopSignal::default());
        let worker_stop = Arc::clone(&stop);
        let worker = std::thread::spawn(move || {
            while !worker_stop.is_cancelled() {
                std::thread::sleep(Duration::from_millis(1));
            }
            worker_stop.mark_done();
        });
        assert!(stop.stop_and_wait(true, SHORT, LONG));
        assert!(stop.is_cancelled());
        worker.join().unwrap();
    }

    #[test]
    fn a_flush_that_finishes_in_time_is_not_cancelled() {
        let stop = StopSignal::default();
        stop.mark_done();
        assert!(stop.stop_and_wait(true, LONG, LONG));
        assert!(!stop.is_cancelled());
    }

    #[test]
    fn waiting_for_a_stuck_worker_is_bounded() {
        let started = Instant::now();
        assert!(!StopSignal::default().stop_and_wait(true, SHORT, SHORT));
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn resuming_with_the_same_model_does_not_load_it_again() {
        let warm = WarmModel::<&str, u32>::default();
        let loads = Cell::new(0);
        for _ in 0..3 {
            let mut held = warm.hold(|| false).unwrap();
            assert_eq!(held.get_or_load("nano", load(&loads)), Ok(&mut 1));
        }
        // Another model, or a changed file, loads again.
        let mut held = warm.hold(|| false).unwrap();
        assert_eq!(held.get_or_load("nano, changed", load(&loads)), Ok(&mut 2));
    }

    #[test]
    fn the_previous_model_is_freed_before_the_next_one_loads() {
        let warm = WarmModel::<&str, Arc<()>>::default();
        let first = Arc::new(());
        let mut held = warm.hold(|| false).unwrap();
        held.get_or_load("a", |_| Ok::<_, String>(Arc::clone(&first)))
            .unwrap();
        assert_eq!(Arc::strong_count(&first), 2);
        let result = held.get_or_load("b", |_| {
            assert_eq!(Arc::strong_count(&first), 1);
            Err("missing".to_string())
        });
        assert_eq!(result.unwrap_err(), "missing");
        // A failed load leaves nothing behind.
        let loads = Cell::new(0);
        drop(held);
        let warm = WarmModel::<&str, u32>::default();
        let mut held = warm.hold(|| false).unwrap();
        assert!(held.get_or_load("a", |_| Err::<u32, _>("no")).is_err());
        assert_eq!(held.get_or_load("a", load(&loads)), Ok(&mut 1));
    }

    #[test]
    fn a_second_worker_waits_for_the_model_and_can_be_cancelled() {
        let warm = Arc::new(WarmModel::<&str, u32>::default());
        let held = warm.hold(|| false).unwrap();
        let deadline = Instant::now() + SHORT;
        assert!(warm.hold(|| Instant::now() >= deadline).is_none());

        let waiting = Arc::clone(&warm);
        let worker = std::thread::spawn(move || waiting.hold(|| false).is_some());
        std::thread::sleep(SHORT);
        assert!(!worker.is_finished());
        drop(held);
        assert!(worker.join().unwrap());
    }

    #[test]
    fn an_idle_model_is_released_unless_recording_started_again() {
        let warm = WarmModel::<&str, u32>::default();
        let loads = Cell::new(0);
        warm.begin_use();
        warm.hold(|| false)
            .unwrap()
            .get_or_load("nano", load(&loads))
            .unwrap();
        let stopped_at = warm.uses();
        warm.begin_use();
        assert!(!warm.release_if_unused_since(stopped_at));
        assert!(warm.release_if_unused_since(warm.uses()));
        assert!(!warm.release_if_unused_since(warm.uses()));
        assert_eq!(
            warm.hold(|| false).unwrap().get_or_load("nano", load(&loads)),
            Ok(&mut 2)
        );
        warm.release_if_free();
        assert!(!warm.release_if_unused_since(warm.uses()));
    }

    #[test]
    fn a_model_whose_worker_panicked_is_not_used_again() {
        let warm = Arc::new(WarmModel::<&str, u32>::default());
        let panicking = Arc::clone(&warm);
        let _ = std::thread::spawn(move || {
            let mut held = panicking.hold(|| false).unwrap();
            held.get_or_load("nano", |_| Ok::<_, String>(7)).unwrap();
            panic!("worker stopped mid-decode");
        })
        .join();
        let loads = Cell::new(0);
        let mut held = warm.hold(|| false).unwrap();
        assert_eq!(held.get_or_load("nano", load(&loads)), Ok(&mut 1));
        drop(held);
        assert!(warm.release_if_unused_since(warm.uses()));
    }

    #[test]
    fn partial_pace_follows_the_chosen_backend() {
        use crate::live_transcript_state::{LIVE_COHERE_2B_MODEL_ID, LIVE_COHERE_NANO_MODEL_ID};
        let ms = |id, gentle| partial_interval(id, gentle).as_millis();
        assert_eq!(ms(LIVE_PARAKEET_110M_MODEL_ID, false), 300);
        assert_eq!(ms(LIVE_COHERE_NANO_MODEL_ID, false), 450);
        assert_eq!(ms(LIVE_COHERE_2B_MODEL_ID, true), 1_100);
    }
}
