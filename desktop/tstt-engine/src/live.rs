//! Streaming utterance segmentation, live decoding, artifact cleanup, and partial stabilization
//! over the vendored MIT `third_party/tstt/cli/segmenter.c` energy VAD.

use std::ffi::{c_char, c_double, c_int, c_long, c_longlong, c_void, CStr};
use std::path::Path;

use crate::{TsttError, TsttModel, TARGET_SAMPLE_RATE};

pub const COHERE_2B_MODEL_ID: &str = "cohere-transcribe-2.0";
pub const LIVE_SAMPLE_RATE: u32 = TARGET_SAMPLE_RATE;
const MIN_UTTERANCE_SAMPLES: usize = 9_600; // 0.6 s at 16 kHz
const PAD_TARGET_SAMPLES: usize = 10_400; // 0.65 s at 16 kHz

#[repr(C)]
struct seg_params {
    silence_ms: c_double,
    max_seg_s: c_double,
    preroll_ms: c_double,
    tail_ms: c_double,
    min_speech_ms: c_double,
    margin_db: c_double,
    min_speech_db: c_double,
    floor_window_s: c_double,
    cut_search_s: c_double,
}

#[repr(C)]
struct segmenter {
    _private: [u8; 0],
}

type SegCallback = Option<
    extern "C" fn(
        ud: *mut c_void,
        audio: *const f32,
        n: c_longlong,
        start: c_longlong,
        end: c_longlong,
        reason: *const c_char,
    ),
>;

extern "C" {
    fn seg_new(p: *const seg_params) -> *mut segmenter;
    fn seg_free(s: *mut segmenter);
    fn seg_feed(
        s: *mut segmenter,
        x: *const f32,
        n: c_longlong,
        cb: SegCallback,
        ud: *mut c_void,
    ) -> c_int;
    fn seg_flush(s: *mut segmenter, cb: SegCallback, ud: *mut c_void) -> c_int;
    fn seg_has_speech(s: *const segmenter) -> c_int;
    fn seg_version(s: *const segmenter) -> c_long;
    fn seg_current(
        s: *const segmenter,
        n: *mut c_longlong,
        start: *mut c_longlong,
    ) -> *const f32;
    fn seg_total_samples(s: *const segmenter) -> c_longlong;
}

/// Parameters controlling adaptive energy-based utterance segmentation at 16 kHz.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct LiveSegmenterParams {
    pub silence_ms: f64,
    pub max_seg_s: f64,
    pub preroll_ms: f64,
    pub tail_ms: f64,
    pub min_speech_ms: f64,
    pub margin_db: f64,
    pub min_speech_db: f64,
    pub floor_window_s: f64,
    pub cut_search_s: f64,
}

impl Default for LiveSegmenterParams {
    fn default() -> Self {
        Self {
            silence_ms: 700.0,
            max_seg_s: 16.0,
            preroll_ms: 300.0,
            tail_ms: 250.0,
            min_speech_ms: 140.0,
            margin_db: 10.0,
            min_speech_db: -52.0,
            floor_window_s: 8.0,
            cut_search_s: 2.0,
        }
    }
}

impl LiveSegmenterParams {
    /// Returns tuned defaults for `model_id`, shortening max segment length for the larger 2B model.
    pub fn for_model_id(model_id: &str) -> Self {
        let mut params = Self::default();
        if model_id == COHERE_2B_MODEL_ID {
            params.max_seg_s = 12.0;
        }
        params
    }

    fn to_c(&self) -> seg_params {
        seg_params {
            silence_ms: self.silence_ms,
            max_seg_s: self.max_seg_s,
            preroll_ms: self.preroll_ms,
            tail_ms: self.tail_ms,
            min_speech_ms: self.min_speech_ms,
            margin_db: self.margin_db,
            min_speech_db: self.min_speech_db,
            floor_window_s: self.floor_window_s,
            cut_search_s: self.cut_search_s,
        }
    }
}

/// A finalized utterance cut from the streaming audio buffer at 16 kHz.
#[derive(Debug, Clone, PartialEq)]
pub struct FinalizedUtterance {
    pub samples: Vec<f32>,
    pub start_sample: u64,
    pub end_sample: u64,
    pub reason: String,
}

extern "C" fn collect_segment(
    ud: *mut c_void,
    audio: *const f32,
    n: c_longlong,
    start: c_longlong,
    end: c_longlong,
    reason: *const c_char,
) {
    if ud.is_null() || audio.is_null() || n <= 0 {
        return;
    }
    let Ok(len) = usize::try_from(n) else {
        return;
    };
    // SAFETY: `ud` points to the caller-owned `Vec<FinalizedUtterance>` for the duration of
    // `seg_feed` / `seg_flush`, and `audio` is valid for `len` floats during the callback.
    let out = unsafe { &mut *(ud as *mut Vec<FinalizedUtterance>) };
    let samples = unsafe { std::slice::from_raw_parts(audio, len) }.to_vec();
    let start_sample = u64::try_from(start.max(0)).unwrap_or(0);
    let end_sample = u64::try_from(end.max(0)).unwrap_or(start_sample).max(start_sample);
    let reason = if reason.is_null() {
        String::new()
    } else {
        // SAFETY: `reason` is a static NUL-terminated string from `segmenter.c`.
        unsafe { CStr::from_ptr(reason) }.to_string_lossy().into_owned()
    };
    out.push(FinalizedUtterance {
        samples,
        start_sample,
        end_sample,
        reason,
    });
}

/// Safe Rust wrapper around `segmenter*` for real-time 16 kHz mono utterance cutting.
pub struct LiveSegmenter {
    ptr: *mut segmenter,
}

// SAFETY: `segmenter` holds only heap buffers owned exclusively by this instance with no global
// mutable state or thread-affine handles, so moving it across threads is safe.
unsafe impl Send for LiveSegmenter {}

impl LiveSegmenter {
    pub fn new(params: LiveSegmenterParams) -> Result<Self, TsttError> {
        let c_params = params.to_c();
        // SAFETY: `c_params` is a valid stack struct passed for the duration of `seg_new`.
        let ptr = unsafe { seg_new(&c_params) };
        if ptr.is_null() {
            return Err(TsttError::InvalidInput("could not initialize live segmenter".into()));
        }
        Ok(Self { ptr })
    }

    pub fn feed(&mut self, samples_16k: &[f32]) -> Result<Vec<FinalizedUtterance>, TsttError> {
        if samples_16k.is_empty() {
            return Ok(Vec::new());
        }
        let n = c_longlong::try_from(samples_16k.len())
            .map_err(|_| TsttError::InvalidInput("audio chunk too large".into()))?;
        let sanitized;
        let input = if samples_16k
            .iter()
            .all(|s| s.is_finite() && (-1.0..=1.0).contains(s))
        {
            samples_16k
        } else {
            sanitized = sanitize_samples(samples_16k);
            sanitized.as_slice()
        };
        let mut emitted = Vec::<FinalizedUtterance>::new();
        // SAFETY: `self.ptr` is live, `input` contains `n` finite clamped floats, and `emitted`
        // stays alive for the synchronous callback invocation inside `seg_feed`.
        let rc = unsafe {
            seg_feed(
                self.ptr,
                input.as_ptr(),
                n,
                Some(collect_segment),
                (&mut emitted as *mut Vec<FinalizedUtterance>).cast(),
            )
        };
        if rc != 0 {
            return Err(TsttError::Transcribe("live segmenter ran out of memory".into()));
        }
        Ok(emitted)
    }

    pub fn flush(&mut self) -> Option<FinalizedUtterance> {
        let mut emitted = Vec::<FinalizedUtterance>::new();
        // SAFETY: `self.ptr` is live and `emitted` outlives the synchronous callback call.
        let rc = unsafe {
            seg_flush(
                self.ptr,
                Some(collect_segment),
                (&mut emitted as *mut Vec<FinalizedUtterance>).cast(),
            )
        };
        if rc == 1 {
            emitted.pop()
        } else {
            None
        }
    }

    /// Returns `(samples, start_sample, end_sample, version)` for the active in-progress utterance
    /// when speech has triggered and at least `min_samples` have accumulated.
    pub fn current_speech(&self, min_samples: usize) -> Option<(Vec<f32>, u64, u64, i64)> {
        // SAFETY: `self.ptr` is live and read-only under `&self`.
        if unsafe { seg_has_speech(self.ptr) } == 0 {
            return None;
        }
        let mut n: c_longlong = 0;
        let mut start: c_longlong = 0;
        // SAFETY: `n` and `start` are valid writable pointers; returned pointer remains valid
        // until the next `&mut self` call (`feed`/`flush`).
        let ptr = unsafe { seg_current(self.ptr, &mut n, &mut start) };
        if ptr.is_null() || n <= 0 {
            return None;
        }
        let len = usize::try_from(n).ok()?;
        if len < min_samples {
            return None;
        }
        let samples = unsafe { std::slice::from_raw_parts(ptr, len) }.to_vec();
        let start_sample = u64::try_from(start.max(0)).unwrap_or(0);
        let end_sample = start_sample.saturating_add(len as u64);
        // SAFETY: `self.ptr` is live and immutable during this call.
        let version = unsafe { seg_version(self.ptr) } as i64;
        Some((samples, start_sample, end_sample, version))
    }

    pub fn total_samples(&self) -> u64 {
        // SAFETY: `self.ptr` is live.
        let total = unsafe { seg_total_samples(self.ptr) };
        u64::try_from(total.max(0)).unwrap_or(0)
    }
}

impl Drop for LiveSegmenter {
    fn drop(&mut self) {
        if !self.ptr.is_null() {
            // SAFETY: `self.ptr` was allocated by `seg_new` and is freed once here.
            unsafe { seg_free(self.ptr) };
            self.ptr = std::ptr::null_mut();
        }
    }
}

fn sanitize_samples(samples: &[f32]) -> Vec<f32> {
    samples
        .iter()
        .map(|&s| if s.is_finite() { s.clamp(-1.0, 1.0) } else { 0.0 })
        .collect()
}

pub(crate) fn prepare_live_samples(samples_16k: &[f32]) -> Vec<f32> {
    let mut prepared = sanitize_samples(samples_16k);
    if !prepared.is_empty() && prepared.len() < MIN_UTTERANCE_SAMPLES {
        prepared.resize(PAD_TARGET_SAMPLES, 0.0);
    }
    prepared
}

/// Safe Rust wrapper around a loaded `tstt_model` for low-latency live utterance decoding.
pub struct LiveModel {
    inner: TsttModel,
}

// SAFETY: `TsttModel` holds an exclusively owned `tstt_model*` with no thread-local state; all
// decode calls require `&mut self`, so moving `LiveModel` to the dedicated live worker is safe.
unsafe impl Send for LiveModel {}

impl LiveModel {
    pub fn load(model_path: &Path, language: Option<&str>, threads: usize) -> Result<Self, TsttError> {
        let mut inner = TsttModel::load(model_path)?;
        inner.set_threads(threads);
        inner.set_language(language)?;
        Ok(Self { inner })
    }

    pub fn transcribe_16k(&mut self, samples_16k: &[f32]) -> Result<String, TsttError> {
        if samples_16k.is_empty() {
            return Ok(String::new());
        }
        let prepared = prepare_live_samples(samples_16k);
        self.inner.transcribe(&prepared)
    }
}

fn is_artifact_token(token: &str) -> bool {
    let lower = token.to_ascii_lowercase();
    let trimmed = lower.trim_matches(|c: char| matches!(c, ',' | '.' | ';' | ':' | '!' | '?'));
    matches!(trimmed, "[blank_audio]" | "[music]" | "(silence)")
}

/// Trims whitespace, collapses internal runs, and drops empty, punctuation-only, and known
/// non-speech artifacts (`[BLANK_AUDIO]`, `[MUSIC]`, `(silence)`).
pub fn clean_live_transcript(raw: &str) -> String {
    let tokens: Vec<&str> = raw
        .split_whitespace()
        .filter(|token| !is_artifact_token(token))
        .collect();
    if tokens.is_empty() {
        return String::new();
    }
    let collapsed = tokens.join(" ");
    if !collapsed.chars().any(char::is_alphanumeric) {
        return String::new();
    }
    collapsed
}

fn normalize_word(word: &str) -> String {
    word.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

/// Word-prefix stabilizer for live partial hypotheses.
///
/// Compares lowercased, punctuation-stripped words from the front of `previous` and `current`.
/// When more than half of `previous`'s words match the current prefix, keeps the previously
/// displayed stable prefix words and appends the newly recognized tail from `current`.
pub fn stabilize_partial(previous: &str, current: &str) -> String {
    let prev = previous.trim();
    let curr = current.trim();
    if curr.is_empty() {
        return String::new();
    }
    if prev.is_empty() {
        return curr.to_string();
    }
    let prev_words: Vec<&str> = prev.split_whitespace().collect();
    let curr_words: Vec<&str> = curr.split_whitespace().collect();
    let common = prev_words.len().min(curr_words.len());
    let mut matched_prefix = 0usize;
    for i in 0..common {
        let p = normalize_word(prev_words[i]);
        let c = normalize_word(curr_words[i]);
        if !p.is_empty() && p == c {
            matched_prefix += 1;
        } else {
            break;
        }
    }
    if matched_prefix * 2 > prev_words.len() {
        let mut out =
            Vec::with_capacity(matched_prefix + curr_words.len().saturating_sub(matched_prefix));
        out.extend_from_slice(&prev_words[..matched_prefix]);
        out.extend_from_slice(&curr_words[matched_prefix..]);
        out.join(" ")
    } else {
        curr.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sine_wave(duration_ms: usize, freq_hz: f32, amp: f32) -> Vec<f32> {
        let count = (LIVE_SAMPLE_RATE as usize * duration_ms) / 1_000;
        (0..count)
            .map(|i| {
                (2.0 * std::f32::consts::PI * freq_hz * (i as f32 / LIVE_SAMPLE_RATE as f32)).sin()
                    * amp
            })
            .collect()
    }

    fn silence(duration_ms: usize) -> Vec<f32> {
        vec![0.0; (LIVE_SAMPLE_RATE as usize * duration_ms) / 1_000]
    }

    #[test]
    fn params_for_model_id_sets_shorter_cap_for_2b() {
        let nano = LiveSegmenterParams::for_model_id("cohere-transcribe-2.0-nano");
        assert_eq!(nano.silence_ms, 700.0);
        assert_eq!(nano.max_seg_s, 16.0);
        assert_eq!(nano.preroll_ms, 300.0);
        assert_eq!(nano.tail_ms, 250.0);
        assert_eq!(nano.min_speech_ms, 140.0);
        assert_eq!(nano.margin_db, 10.0);
        assert_eq!(nano.min_speech_db, -52.0);
        assert_eq!(nano.floor_window_s, 8.0);
        assert_eq!(nano.cut_search_s, 2.0);

        let two_b = LiveSegmenterParams::for_model_id("cohere-transcribe-2.0");
        assert_eq!(two_b.max_seg_s, 12.0);
    }

    #[test]
    fn pause_triggered_split_emits_two_distinct_segments_with_accurate_ranges() {
        let mut seg = LiveSegmenter::new(LiveSegmenterParams::default()).unwrap();
        let mut stream = Vec::new();
        stream.extend(silence(400));
        stream.extend(sine_wave(900, 440.0, 0.25));
        stream.extend(silence(800));
        stream.extend(sine_wave(900, 330.0, 0.25));
        stream.extend(silence(800));

        let mut emitted = Vec::new();
        for chunk in stream.chunks(512) {
            emitted.extend(seg.feed(chunk).unwrap());
        }
        assert_eq!(emitted.len(), 2, "expected 2 pause-separated utterances, got {emitted:?}");
        assert_eq!(emitted[0].reason, "silence");
        assert_eq!(emitted[1].reason, "silence");
        assert!(emitted[0].end_sample > emitted[0].start_sample);
        assert!(emitted[1].start_sample > emitted[0].end_sample - 16_000);
        assert!(emitted[1].end_sample > emitted[1].start_sample);
        assert_eq!(emitted[0].samples.len() as u64, emitted[0].end_sample - emitted[0].start_sample);
        assert_eq!(emitted[1].samples.len() as u64, emitted[1].end_sample - emitted[1].start_sample);
        assert!(emitted[0].end_sample <= seg.total_samples());
        assert!(emitted[1].end_sample <= seg.total_samples());
    }

    #[test]
    fn max_seg_s_cuts_continuous_speech_and_flush_emits_remainder() {
        let mut params = LiveSegmenterParams::default();
        params.max_seg_s = 2.0;
        params.cut_search_s = 0.5;
        let mut seg = LiveSegmenter::new(params).unwrap();

        let speech = sine_wave(2_600, 380.0, 0.3);
        let mut emitted = Vec::new();
        for chunk in speech.chunks(1_024) {
            emitted.extend(seg.feed(chunk).unwrap());
        }
        assert!(!emitted.is_empty(), "continuous speech should hit max_len");
        assert_eq!(emitted[0].reason, "max_len");
        assert!(emitted[0].end_sample <= 2 * LIVE_SAMPLE_RATE as u64);

        let flushed = seg.flush().expect("remainder should flush with speech");
        assert_eq!(flushed.reason, "flush");
        assert!(flushed.start_sample >= emitted[0].end_sample);
        assert!(seg.flush().is_none(), "second flush on empty buffer returns None");
    }

    #[test]
    fn current_speech_gates_on_min_samples_and_tracks_version() {
        let mut seg = LiveSegmenter::new(LiveSegmenterParams::default()).unwrap();
        assert!(seg.current_speech(320).is_none());

        // Short burst below min_speech_ms should not trigger.
        seg.feed(&sine_wave(80, 440.0, 0.3)).unwrap();
        assert!(seg.current_speech(320).is_none());

        // Extend into triggered speech (~360 ms total -> 5_760 samples).
        seg.feed(&sine_wave(300, 440.0, 0.3)).unwrap();
        assert!(seg.current_speech(7_680).is_none(), "below min_samples gate");

        let (buf1, start1, end1, v1) = seg
            .current_speech(3_200)
            .expect("should return in-progress speech once past min_samples");
        assert_eq!(buf1.len() as u64, end1 - start1);
        assert!(v1 > 0);

        seg.feed(&sine_wave(200, 440.0, 0.3)).unwrap();
        let (buf2, _start2, _end2, v2) = seg.current_speech(3_200).unwrap();
        assert!(buf2.len() > buf1.len());
        assert!(v2 > v1);
    }

    #[test]
    fn prepare_live_samples_sanitizes_and_pads_short_utterances() {
        let short = vec![f32::NAN, f32::INFINITY, f32::NEG_INFINITY, 2.5, -2.5, 0.25];
        let prepared = prepare_live_samples(&short);
        assert_eq!(prepared.len(), PAD_TARGET_SAMPLES);
        assert_eq!(&prepared[..6], &[0.0, 0.0, 0.0, 1.0, -1.0, 0.25]);
        assert!(prepared[6..].iter().all(|&s| s == 0.0));

        let exact = vec![0.1; MIN_UTTERANCE_SAMPLES];
        assert_eq!(prepare_live_samples(&exact).len(), MIN_UTTERANCE_SAMPLES);
        assert!(prepare_live_samples(&[]).is_empty());
    }

    #[test]
    fn clean_live_transcript_collapses_whitespace_and_drops_artifacts() {
        assert_eq!(clean_live_transcript("   \t\n  "), "");
        assert_eq!(clean_live_transcript("... , — !"), "");
        assert_eq!(clean_live_transcript("[BLANK_AUDIO]"), "");
        assert_eq!(clean_live_transcript("  [blank_audio]  "), "");
        assert_eq!(clean_live_transcript("[MUSIC]"), "");
        assert_eq!(clean_live_transcript("(silence)"), "");
        assert_eq!(
            clean_live_transcript("  [MUSIC]  Hello   world\t\n[BLANK_AUDIO]  again! "),
            "Hello world again!"
        );
    }

    #[test]
    fn stabilize_partial_preserves_matching_prefix_and_resets_on_revision() {
        assert_eq!(stabilize_partial("", "  Hello world  "), "Hello world");
        assert_eq!(stabilize_partial("Hello world", "   "), "");
        // >50% matching prefix keeps previous punctuation/casing and appends tail.
        assert_eq!(
            stabilize_partial("Hello, world", "hello world everyone"),
            "Hello, world everyone"
        );
        assert_eq!(
            stabilize_partial("The quick brown fox", "the quick brown dog jumps"),
            "The quick brown dog jumps"
        );
        // <=50% matching prefix resets cleanly to the revised hypothesis.
        assert_eq!(
            stabilize_partial("One two", "one three four"),
            "one three four"
        );
        assert_eq!(
            stabilize_partial("We went home early", "Actually let us grab coffee"),
            "Actually let us grab coffee"
        );
    }
}
