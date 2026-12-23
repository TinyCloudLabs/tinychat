//! Streaming utterance segmentation, live decoding, artifact cleanup, and partial stabilization
//! over the vendored MIT `third_party/tstt/cli/segmenter.c` energy VAD.

use std::ffi::{c_char, c_double, c_int, c_long, c_longlong, c_void, CStr};
use std::path::Path;

use crate::{TsttError, TsttModel, TARGET_SAMPLE_RATE};

pub const LIVE_SAMPLE_RATE: u32 = TARGET_SAMPLE_RATE;
const MIN_UTTERANCE_SAMPLES: usize = 9_600; // 0.6 s at 16 kHz
const PAD_TARGET_SAMPLES: usize = 10_400; // 0.65 s at 16 kHz
const FRAME_SAMPLES: usize = 320; // SEG_FRAME in segmenter.h, 20 ms at 16 kHz
const FRAME_MS: f64 = 20.0;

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
    fn seg_floor_db(s: *const segmenter) -> c_double;
    fn seg_current(
        s: *const segmenter,
        n: *mut c_longlong,
        start: *mut c_longlong,
    ) -> *const f32;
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
    /// Returns the live defaults, with a shorter longest utterance for models whose partial
    /// decodes are spaced out (`gentle_partials`).
    pub fn for_live(gentle_partials: bool) -> Self {
        let mut params = Self::default();
        if gentle_partials {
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

impl FinalizedUtterance {
    /// Whether the speaker was still talking when this piece reached the longest length.
    pub fn is_split(&self) -> bool {
        self.reason == "max_len"
    }

    /// Appends the samples that directly follow this piece.
    fn extend(&mut self, rest: FinalizedUtterance) {
        self.samples.extend(rest.samples);
        self.end_sample = rest.end_sample;
        self.reason = rest.reason;
    }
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
///
/// Every reported position is a sample position in the capture stream, so timestamps stay true
/// when some of the stream never reached the segmenter.
pub struct LiveSegmenter {
    ptr: *mut segmenter,
    /// Stream position of the C segmenter's sample zero.
    origin: u64,
    /// Stream position of the next sample when nothing is missing.
    next: u64,
    /// Longest stretch of missing audio that is filled with silence instead of ending the utterance.
    silence_samples: u64,
    /// Samples of the unfinished 20 ms frame inside the C segmenter.
    frame_fill: usize,
    /// Frames without speech since the last one with speech.
    quiet_frames: usize,
    /// Quiet frames that make a pause, and how many of them stay with the finished utterance.
    pause_frames: usize,
    tail_frames: usize,
    margin_db: f64,
    min_speech_db: f64,
    /// A piece that reached the longest length while the speaker was quiet. It waits until the
    /// speaker goes on, or until the quiet is long enough to be a pause.
    held: Option<FinalizedUtterance>,
}

/// The C segmenter's rounding of a duration to frames.
fn frames_for(ms: f64) -> usize {
    (ms / FRAME_MS).round_ties_even().max(0.0) as usize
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
        Ok(Self {
            ptr,
            origin: 0,
            next: 0,
            silence_samples: (params.silence_ms.max(0.0) / 1_000.0 * f64::from(LIVE_SAMPLE_RATE))
                as u64,
            frame_fill: 0,
            quiet_frames: 0,
            pause_frames: frames_for(params.silence_ms).max(1),
            tail_frames: frames_for(params.tail_ms),
            margin_db: params.margin_db,
            min_speech_db: params.min_speech_db,
            held: None,
        })
    }

    /// Feeds samples that directly follow the previous ones.
    pub fn feed(&mut self, samples_16k: &[f32]) -> Result<Vec<FinalizedUtterance>, TsttError> {
        self.feed_at(self.next, samples_16k)
    }

    /// Feeds samples captured at stream position `position`.
    ///
    /// A stretch missing since the previous call is filled with silence when it is shorter than a
    /// pause. A longer one ends the current utterance, and the next one starts at its true position.
    pub fn feed_at(
        &mut self,
        position: u64,
        samples_16k: &[f32],
    ) -> Result<Vec<FinalizedUtterance>, TsttError> {
        if samples_16k.is_empty() {
            return Ok(Vec::new());
        }
        let missing = position.saturating_sub(self.next);
        let mut emitted = Vec::new();
        if missing >= self.silence_samples.max(1) {
            emitted.extend(self.flush());
            self.next = position;
            self.origin = position.saturating_sub(self.raw_segment_start());
        } else if missing > 0 {
            emitted.extend(self.push(&vec![0.0; missing as usize])?);
        }
        emitted.extend(self.push(samples_16k)?);
        Ok(emitted)
    }

    /// Start of the current segment in the C segmenter's own sample count.
    fn raw_segment_start(&self) -> u64 {
        let mut n: c_longlong = 0;
        let mut start: c_longlong = 0;
        // SAFETY: `self.ptr` is live; `n` and `start` are valid writable pointers.
        unsafe { seg_current(self.ptr, &mut n, &mut start) };
        u64::try_from(start.max(0)).unwrap_or(0)
    }

    fn to_stream_position(&self, mut utterance: FinalizedUtterance) -> FinalizedUtterance {
        utterance.start_sample += self.origin;
        utterance.end_sample += self.origin;
        utterance
    }

    /// Feeds the C segmenter one 20 ms frame at a time, so a split that lands in a pause can wait
    /// for the end of the quiet. The C segmenter starts counting quiet from zero after a split.
    fn push(&mut self, samples_16k: &[f32]) -> Result<Vec<FinalizedUtterance>, TsttError> {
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
        let mut finished = Vec::new();
        let mut rest = input;
        while !rest.is_empty() {
            let (part, later) = rest.split_at(rest.len().min(FRAME_SAMPLES - self.frame_fill));
            rest = later;
            let emitted = self.feed_part(part)?;
            self.next += part.len() as u64;
            self.frame_fill = (self.frame_fill + part.len()) % FRAME_SAMPLES;
            if self.frame_fill > 0 {
                continue;
            }
            self.quiet_frames = if self.last_frame_has_speech() {
                0
            } else {
                self.quiet_frames + 1
            };
            if self.quiet_frames == 0 {
                finished.extend(self.held.take());
            }
            for utterance in emitted {
                if utterance.is_split() && self.quiet_frames > 0 {
                    self.held = Some(utterance);
                } else {
                    finished.extend(self.held.take());
                    finished.push(utterance);
                }
            }
            if self.held.is_some() && self.quiet_frames >= self.pause_frames {
                finished.extend(self.end_at_pause());
            }
        }
        Ok(finished)
    }

    /// Feeds samples that end no later than the current frame.
    fn feed_part(&mut self, samples: &[f32]) -> Result<Vec<FinalizedUtterance>, TsttError> {
        let mut emitted = Vec::<FinalizedUtterance>::new();
        // SAFETY: `self.ptr` is live, `samples` holds finite clamped floats, and `emitted` stays
        // alive for the synchronous callback invocation inside `seg_feed`.
        let rc = unsafe {
            seg_feed(
                self.ptr,
                samples.as_ptr(),
                samples.len() as c_longlong,
                Some(collect_segment),
                (&mut emitted as *mut Vec<FinalizedUtterance>).cast(),
            )
        };
        if rc != 0 {
            return Err(TsttError::Transcribe("live segmenter ran out of memory".into()));
        }
        Ok(emitted
            .into_iter()
            .map(|utterance| self.to_stream_position(utterance))
            .collect())
    }

    /// The C segmenter's own speech test, for the frame it took last.
    fn last_frame_has_speech(&self) -> bool {
        let mut n: c_longlong = 0;
        let mut start: c_longlong = 0;
        // SAFETY: `self.ptr` is live; `n` and `start` are valid writable pointers.
        let (frames, floor_db) =
            unsafe { (seg_current(self.ptr, &mut n, &mut start), seg_floor_db(self.ptr)) };
        let len = usize::try_from(n).unwrap_or(0);
        if frames.is_null() || len < FRAME_SAMPLES {
            return false; // A pause just ended the segment.
        }
        // SAFETY: `frames` points to `len` floats until the next `&mut self` call.
        let frame = unsafe {
            std::slice::from_raw_parts(frames.add(len - FRAME_SAMPLES), FRAME_SAMPLES)
        };
        let power = frame.iter().map(|&x| f64::from(x) * f64::from(x)).sum::<f64>()
            / FRAME_SAMPLES as f64;
        10.0 * (power + 1e-10).log10() > (floor_db + self.margin_db).max(self.min_speech_db)
    }

    /// Ends the held piece at the pause it ran into, as if it had not reached the longest length.
    fn end_at_pause(&mut self) -> Option<FinalizedUtterance> {
        let dropped = self.quiet_frames.saturating_sub(self.tail_frames) * FRAME_SAMPLES;
        let mut utterance = self.flush()?;
        utterance.samples.truncate(utterance.samples.len().saturating_sub(dropped));
        utterance.end_sample = utterance.start_sample + utterance.samples.len() as u64;
        utterance.reason = "silence".into();
        Some(utterance)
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
        let rest = (rc == 1)
            .then(|| emitted.pop())
            .flatten()
            .map(|utterance| self.to_stream_position(utterance));
        let utterance = match (self.held.take(), rest) {
            (Some(mut held), Some(rest)) => {
                held.extend(rest);
                Some(held)
            }
            (held, rest) => held.or(rest),
        };
        // A flush drops the unfinished 20 ms frame, so line both clocks up again.
        self.origin = self.next.saturating_sub(self.raw_segment_start());
        self.frame_fill = 0;
        self.quiet_frames = 0;
        utterance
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
        let current = unsafe { std::slice::from_raw_parts(ptr, len) };
        let mut start_sample = u64::try_from(start.max(0)).unwrap_or(0) + self.origin;
        let end_sample = start_sample.saturating_add(len as u64);
        // SAFETY: `self.ptr` is live and immutable during this call.
        let mut version = unsafe { seg_version(self.ptr) } as i64;
        let mut samples = Vec::new();
        if let Some(held) = &self.held {
            samples.extend_from_slice(&held.samples);
            start_sample = held.start_sample;
            version += (held.samples.len() / FRAME_SAMPLES) as i64;
        }
        samples.extend_from_slice(current);
        Some((samples, start_sample, end_sample, version))
    }

    /// Stream position reached so far.
    pub fn total_samples(&self) -> u64 {
        self.next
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
fn stabilize_partial(previous: &str, current: &str) -> String {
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

/// Newest words of a live hypothesis that wait until the next one agrees with them.
const HELD_BACK_WORDS: usize = 2;

fn is_unspaced_script(c: char) -> bool {
    matches!(
        c,
        '\u{3040}'..='\u{30FF}'
            | '\u{3400}'..='\u{4DBF}'
            | '\u{4E00}'..='\u{9FFF}'
            | '\u{F900}'..='\u{FAFF}'
            | '\u{20000}'..='\u{2FA1F}'
    )
}

/// Byte ranges of the words in `text`. Chinese and Japanese are written without spaces, so there
/// each character counts as one word, together with any punctuation after it.
fn word_ranges(text: &str) -> Vec<std::ops::Range<usize>> {
    let mut ranges: Vec<std::ops::Range<usize>> = Vec::new();
    let mut previous: Option<char> = None;
    for (index, c) in text.char_indices() {
        let end = index + c.len_utf8();
        if c.is_whitespace() {
            previous = None;
            continue;
        }
        let starts_word = match previous {
            None => true,
            Some(before) => {
                is_unspaced_script(c) || (is_unspaced_script(before) && c.is_alphanumeric())
            }
        };
        match ranges.last_mut() {
            Some(last) if !starts_word => last.end = end,
            _ => ranges.push(index..end),
        }
        previous = Some(c);
    }
    ranges
}

fn same_word(a: &str, b: &str) -> bool {
    let (x, y) = (normalize_word(a), normalize_word(b));
    if x.is_empty() && y.is_empty() {
        a == b
    } else {
        x == y
    }
}

/// Decides how much of each live hypothesis to show.
///
/// The last one or two words are the ones a decoder still revises, so they wait until two
/// hypotheses in a row agree on them. Finished text never passes through here, so every word
/// appears once the utterance ends.
#[derive(Debug, Default)]
pub struct PartialStabilizer {
    last_hypothesis: String,
    shown: String,
    /// Words already on screen when the utterance was split. The next hypothesis is the first one
    /// without the finished words, and it does not hold these back again.
    carried: usize,
}

/// The part of a live hypothesis that comes after `finished`, the final text of its first piece.
///
/// Both texts are decodes of the same speech, so this lines their words up and cuts after the
/// words that need the fewest changes to become the finished ones. A tie goes to the cut nearest
/// to the finished number of words.
fn text_after<'a>(hypothesis: &'a str, finished: &str) -> &'a str {
    let words = word_ranges(hypothesis);
    let done = word_ranges(finished);
    // Changes between the finished words so far and each number of leading hypothesis words.
    let mut changes: Vec<usize> = (0..=words.len()).collect();
    for (row, done_word) in done.iter().enumerate() {
        let mut diagonal = changes[0];
        changes[0] = row + 1;
        for (column, word) in words.iter().enumerate() {
            let same = same_word(&finished[done_word.clone()], &hypothesis[word.clone()]);
            let replaced = diagonal + usize::from(!same);
            diagonal = changes[column + 1];
            changes[column + 1] = replaced.min(diagonal + 1).min(changes[column] + 1);
        }
    }
    let cut = (0..=words.len())
        .min_by_key(|&cut| (changes[cut], cut.abs_diff(done.len())))
        .unwrap_or(0);
    words.get(cut).map_or("", |word| &hypothesis[word.start..])
}

impl PartialStabilizer {
    /// Takes the next hypothesis and returns the text to show, which is empty until enough words
    /// are settled.
    pub fn update(&mut self, hypothesis: &str) -> &str {
        let current = hypothesis.trim();
        let words = word_ranges(current);
        let agreed = word_ranges(&self.last_hypothesis)
            .into_iter()
            .zip(&words)
            .take_while(|(before, now)| {
                same_word(&self.last_hypothesis[before.clone()], &current[(*now).clone()])
            })
            .count();
        let carried = std::mem::take(&mut self.carried).min(words.len());
        let visible = words.len().saturating_sub(HELD_BACK_WORDS).max(agreed).max(carried);
        if visible > 0 {
            self.shown = stabilize_partial(&self.shown, &current[..words[visible - 1].end]);
        }
        self.last_hypothesis = current.to_string();
        &self.shown
    }

    /// Goes on after a split: drops the words of the `finished` piece and returns the ones that
    /// stay on screen.
    pub fn carry_over(&mut self, finished: &str) -> &str {
        self.shown = text_after(&self.shown, finished).to_string();
        self.last_hypothesis = text_after(&self.last_hypothesis, finished).to_string();
        self.carried = word_ranges(&self.shown).len();
        &self.shown
    }

    /// Forgets the utterance, for use once it is finished.
    pub fn reset(&mut self) {
        *self = Self::default();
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
    fn gentle_live_params_shorten_only_the_longest_utterance() {
        let standard = LiveSegmenterParams::for_live(false);
        assert_eq!(standard, LiveSegmenterParams::default());
        assert_eq!(standard.silence_ms, 700.0);
        assert_eq!(standard.max_seg_s, 16.0);
        assert_eq!(standard.preroll_ms, 300.0);
        assert_eq!(standard.tail_ms, 250.0);
        assert_eq!(standard.min_speech_ms, 140.0);
        assert_eq!(standard.margin_db, 10.0);
        assert_eq!(standard.min_speech_db, -52.0);
        assert_eq!(standard.floor_window_s, 8.0);
        assert_eq!(standard.cut_search_s, 2.0);

        let gentle = LiveSegmenterParams::for_live(true);
        assert_eq!(
            gentle,
            LiveSegmenterParams {
                max_seg_s: 12.0,
                ..standard
            }
        );
    }

    #[test]
    fn a_twenty_second_sentence_is_cut_without_a_gap_and_a_pause_leaves_one() {
        for gentle in [false, true] {
            let mut seg = LiveSegmenter::new(LiveSegmenterParams::for_live(gentle)).unwrap();
            let mut stream = silence(300);
            stream.extend(sine_wave(20_000, 380.0, 0.3));
            stream.extend(silence(900));
            stream.extend(sine_wave(1_500, 380.0, 0.3));
            stream.extend(silence(900));
            let emitted: Vec<_> = stream
                .chunks(1_920)
                .flat_map(|chunk| seg.feed(chunk).unwrap())
                .collect();
            let reasons: Vec<&str> = emitted.iter().map(|utt| utt.reason.as_str()).collect();
            assert_eq!(reasons, ["max_len", "silence", "silence"], "gentle: {gentle}");
            assert_eq!(emitted[1].start_sample, emitted[0].end_sample);
            let pause_ms = (emitted[2].start_sample - emitted[1].end_sample) * 1_000
                / u64::from(LIVE_SAMPLE_RATE);
            assert!(pause_ms >= 450, "a real pause leaves {pause_ms} ms");
        }
    }

    /// Speech with a short dip after every word, so a split has quiet places to choose from.
    fn words(duration_ms: usize) -> Vec<f32> {
        let mut speech = sine_wave(duration_ms, 380.0, 0.3);
        for (i, sample) in speech.iter_mut().enumerate() {
            if i % 6_400 >= 5_760 {
                *sample *= 0.01;
            }
        }
        speech
    }

    /// A room that gets quieter, so the quietest place is the newest one.
    fn room(duration_ms: usize) -> Vec<f32> {
        let mut noise = sine_wave(duration_ms, 200.0, 0.001);
        let len = noise.len() as f32;
        for (i, sample) in noise.iter_mut().enumerate() {
            *sample *= 1.0 - 0.8 * i as f32 / len;
        }
        noise
    }

    /// Speech, a stop and speech again, as the lines the transcript shows: pieces less than
    /// 100 ms apart are one line. Checks that every piece carries exactly its part of the stream.
    fn lines_around_a_stop(
        speech: &[f32],
        gentle: bool,
        before_ms: usize,
        stop: &[f32],
        chunk: usize,
    ) -> Vec<(u64, u64)> {
        let mut stream = speech[..before_ms * 16].to_vec();
        stream.extend_from_slice(stop);
        stream.extend_from_slice(&speech[..1_500 * 16]);
        let mut seg = LiveSegmenter::new(LiveSegmenterParams::for_live(gentle)).unwrap();
        let mut pieces: Vec<_> = stream.chunks(chunk).flat_map(|c| seg.feed(c).unwrap()).collect();
        pieces.extend(seg.flush());
        let mut lines: Vec<(u64, u64)> = Vec::new();
        for piece in pieces {
            let (start, end) = (piece.start_sample, piece.end_sample);
            assert!(piece.samples == stream[start as usize..end as usize], "{start}..{end}");
            match lines.last_mut() {
                Some(line) if start < line.1 + 1_600 => {
                    assert_eq!(start, line.1, "a line has no hole");
                    line.1 = end;
                }
                _ => lines.push((start, end)),
            }
        }
        lines
    }

    #[test]
    fn a_pause_at_the_forced_split_starts_a_new_line() {
        let speech = words(16_200);
        for (gentle, longest_ms) in [(false, 16_000), (true, 12_000)] {
            for pause_ms in [800, 900, 1_000, 1_200] {
                for before_ms in (longest_ms - 2_000..=longest_ms + 200).step_by(90) {
                    for stop in [silence(pause_ms), room(pause_ms)] {
                        let lines = lines_around_a_stop(&speech, gentle, before_ms, &stop, 1_600);
                        let case = format!("{pause_ms} ms after {before_ms} ms: {lines:?}");
                        assert_eq!(lines.len(), 2, "{case}");
                        let (stops, resumes) =
                            (before_ms as u64 * 16, (before_ms + pause_ms) as u64 * 16);
                        assert!((stops..=stops + 4_000).contains(&lines[0].1), "{case}");
                        assert!(lines[1].0 <= resumes, "{case}");
                        assert!(lines[1].0 - lines[0].1 >= 450 * 16, "{case}");
                    }
                }
            }
        }
    }

    #[test]
    fn a_short_stop_at_the_forced_split_stays_on_the_line() {
        let speech = words(16_200);
        for (gentle, longest_ms) in [(false, 16_000), (true, 12_000)] {
            for stop_ms in [0, 100, 300, 500, 640] {
                for before_ms in (longest_ms - 2_000..=longest_ms + 200).step_by(90) {
                    for stop in [silence(stop_ms), room(stop_ms)] {
                        let lines = lines_around_a_stop(&speech, gentle, before_ms, &stop, 1_600);
                        assert_eq!(lines.len(), 1, "{stop_ms} ms after {before_ms} ms: {lines:?}");
                    }
                }
            }
        }
    }

    #[test]
    fn a_split_in_a_pause_does_not_depend_on_the_chunk_size() {
        let speech = words(15_700);
        let lines = |chunk| lines_around_a_stop(&speech, false, 15_700, &room(900), chunk);
        let expected = lines(1_600);
        for chunk in [1, 319, 320, 512, 1_920, 400_000] {
            assert_eq!(lines(chunk), expected, "{chunk}");
        }
    }

    #[test]
    fn a_split_waits_for_the_end_of_a_stop() {
        let mut seg = LiveSegmenter::new(LiveSegmenterParams::default()).unwrap();
        assert!(seg.feed(&words(15_800)).unwrap().is_empty());
        let (_, _, _, before) = seg.current_speech(1).expect("speech");
        // Past the longest length, and it is still one utterance.
        assert!(seg.feed(&silence(500)).unwrap().is_empty());
        let (samples, start, end, version) = seg.current_speech(1).expect("speech");
        assert_eq!((samples.len(), start, end), (16_300 * 16, 0, 16_300 * 16));
        assert!(version > before);
        // Stop finishes it as one piece.
        let mut stopped = LiveSegmenter::new(LiveSegmenterParams::default()).unwrap();
        stopped.feed(&words(15_800)).unwrap();
        stopped.feed(&silence(500)).unwrap();
        let last = stopped.flush().expect("speech");
        assert_eq!((last.start_sample, last.end_sample), (0, 16_300 * 16));
        assert!(stopped.flush().is_none());
        // Missing audio longer than a pause finishes it too, and the next one starts in place.
        let emitted = stopped.feed_at(20_000 * 16, &words(1_000)).unwrap();
        assert!(emitted.is_empty());
        assert_eq!(stopped.flush().expect("speech").start_sample, 20_000 * 16);
        // Going on lets the split happen.
        let emitted = seg.feed(&words(100)).unwrap();
        assert_eq!(emitted.len(), 1);
        assert!(emitted[0].is_split());
        assert_eq!(seg.current_speech(1).expect("speech").1, emitted[0].end_sample);
    }

    #[test]
    fn missing_audio_keeps_later_positions_true() {
        let second = u64::from(LIVE_SAMPLE_RATE);
        let speech = sine_wave(1_000, 440.0, 0.25);

        // Shorter than a pause: one utterance that spans the missing stretch.
        let mut seg = LiveSegmenter::new(LiveSegmenterParams::default()).unwrap();
        assert!(seg.feed_at(0, &speech).unwrap().is_empty());
        assert!(seg.feed_at(second + 3_840, &speech).unwrap().is_empty());
        let utt = seg.flush().expect("speech");
        assert_eq!((utt.start_sample, utt.end_sample), (0, 2 * second + 3_840));
        assert_eq!(utt.samples.len() as u64, utt.end_sample - utt.start_sample);

        // Longer than a pause: two utterances, the second at its true position.
        let mut seg = LiveSegmenter::new(LiveSegmenterParams::default()).unwrap();
        assert!(seg.feed_at(0, &speech[..15_900]).unwrap().is_empty());
        let emitted = seg.feed_at(5 * second + 7, &speech).unwrap();
        assert_eq!(emitted.len(), 1);
        assert_eq!((emitted[0].start_sample, emitted[0].end_sample), (0, 15_680));
        let (_, start, end, _) = seg.current_speech(3_200).expect("speech in progress");
        assert_eq!((start, end), (5 * second + 7, 6 * second + 7));
        let last = seg.flush().expect("speech");
        assert_eq!((last.start_sample, last.end_sample), (5 * second + 7, 6 * second + 7));
        assert_eq!(seg.total_samples(), 6 * second + 7);

        // Missing from the very start.
        let mut seg = LiveSegmenter::new(LiveSegmenterParams::default()).unwrap();
        assert!(seg.feed_at(3 * second, &speech).unwrap().is_empty());
        assert_eq!(seg.flush().expect("speech").start_sample, 3 * second);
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

    #[test]
    fn newest_words_wait_until_two_hypotheses_agree() {
        let mut partial = PartialStabilizer::default();
        assert_eq!(partial.update("I think"), "", "nothing is settled yet");
        assert_eq!(partial.update("I think we"), "I think");
        assert_eq!(partial.update("I think we should meat"), "I think we");
        // The revised last word was never shown.
        assert_eq!(
            partial.update("I think we should meet on Monday"),
            "I think we should meet"
        );
        assert_eq!(
            partial.update("I think we should meet on Monday"),
            "I think we should meet on Monday"
        );
        // A one-off short hypothesis does not blank the line.
        assert_eq!(partial.update("Eye"), "I think we should meet on Monday");
        partial.reset();
        assert_eq!(partial.update("Next one"), "");
    }

    #[test]
    fn words_after_a_split_stay_on_screen() {
        let mut partial = PartialStabilizer::default();
        partial.update("That is the main reason why I think we");
        partial.update("That is the main reason why I think we should");
        assert_eq!(partial.shown, "That is the main reason why I think we");
        // The finished text differs a little and has one word less in front.
        assert_eq!(partial.carry_over("That's the main reason why"), "I think we");
        // The first hypothesis of the rest shows at least as many words, also the revised ones.
        assert_eq!(partial.update("I think we"), "I think we");
        assert_eq!(partial.update("I think we should leave"), "I think we");
        assert_eq!(partial.update("I think we should leave now"), "I think we should leave");

        // Nothing was on screen past the split.
        let mut partial = PartialStabilizer::default();
        partial.update("Before the end of");
        partial.update("Before the end of");
        assert_eq!(partial.carry_over("Before the end of the week."), "");
        assert_eq!(partial.update("So that"), "");
    }

    #[test]
    fn the_rest_of_a_hypothesis_follows_its_finished_words() {
        assert_eq!(text_after("one two three four", "One, two."), "three four");
        assert_eq!(text_after("one two three four", ""), "one two three four");
        assert_eq!(text_after("", "one"), "");
        // Repeated words: the nearest place to the finished length wins.
        assert_eq!(text_after("no no no no yes", "no no no"), "no yes");
        // No word matches: the length decides.
        assert_eq!(text_after("a b c d", "x y"), "c d");
        assert_eq!(text_after("今日は晴れです", "今日は"), "晴れです");
    }

    #[test]
    fn a_short_answer_shows_once_it_repeats() {
        let mut partial = PartialStabilizer::default();
        assert_eq!(partial.update("Yes"), "");
        assert_eq!(partial.update("Yes."), "Yes.");
    }

    #[test]
    fn text_without_spaces_is_held_back_by_character() {
        assert_eq!(word_ranges("今日は、晴れ API です。").len(), 8);
        let mut partial = PartialStabilizer::default();
        assert_eq!(partial.update("今日は晴"), "今日");
        assert_eq!(partial.update("今日は晴れ"), "今日は晴");
        assert_eq!(partial.update("今日は晴れ。"), "今日は晴れ。");
    }
}
