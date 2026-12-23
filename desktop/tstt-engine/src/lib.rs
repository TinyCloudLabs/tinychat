use std::ffi::{c_char, c_int, CString};
use std::fs::File;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};

use audioadapter_buffers::direct::InterleavedSlice;
use rubato::{Fft, FixedSync, Resampler};
use serde_json::{json, Value};
use symphonia::core::audio::SampleBuffer;
use symphonia::core::codecs::{DecoderOptions, CODEC_TYPE_NULL};
use symphonia::core::formats::FormatOptions;
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;

pub mod live;
pub use live::{
    clean_live_transcript, FinalizedUtterance, LiveModel, LiveSegmenter, LiveSegmenterParams,
    PartialStabilizer,
};

/// Lets the model detect the spoken language. English-only models ignore it.
pub const AUTO_LANGUAGE: &str = "auto";

const TARGET_SAMPLE_RATE: u32 = 16_000;
const CHUNK_FRAME_SAMPLES: usize = 320; // 20 ms at 16 kHz
const MAX_CHUNK_SEC: usize = 20;
const QUIET_DIP_FRAMES: usize = 15; // 300 ms
const SILENCE_RMS_DBFS: f64 = -65.0;
const INITIAL_TRANSCRIPT_CAP: usize = 16 * 1024;
const MAX_TRANSCRIPT_CAP: usize = 256 * 1024;

#[repr(C)]
struct tstt_model {
    _private: [u8; 0],
}

extern "C" {
    fn tstt_load(path: *const c_char) -> *mut tstt_model;
    fn tstt_free(m: *mut tstt_model);
    fn tstt_set_threads(m: *mut tstt_model, n: c_int) -> c_int;
    fn tstt_set_language(m: *mut tstt_model, lang: *const c_char) -> c_int;
    fn tstt_transcribe(
        m: *mut tstt_model,
        audio: *const f32,
        n_samples: c_int,
        out: *mut c_char,
        out_cap: usize,
    ) -> c_int;
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TsttError {
    Cancelled,
    InvalidInput(String),
    ModelLoad(String),
    AudioDecode(String),
    Transcribe(String),
}

impl std::fmt::Display for TsttError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Cancelled => write!(f, "transcription cancelled"),
            Self::InvalidInput(msg)
            | Self::ModelLoad(msg)
            | Self::AudioDecode(msg)
            | Self::Transcribe(msg) => write!(f, "{msg}"),
        }
    }
}

impl std::error::Error for TsttError {}

#[derive(Debug, Clone, PartialEq)]
pub struct BatchWord {
    pub word: String,
    pub punctuated_word: String,
    pub start: f64,
    pub end: f64,
    pub confidence: f64,
}

#[derive(Debug, Clone)]
struct Segment {
    samples: Vec<f32>,
    start_sec: f64,
    end_sec: f64,
}

struct TsttModel {
    ptr: *mut tstt_model,
}

fn file_label(path: &Path, fallback: &str) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| fallback.to_string())
}

fn language_code(language: Option<&str>) -> &str {
    language
        .map(str::trim)
        .filter(|code| !code.is_empty())
        .unwrap_or(AUTO_LANGUAGE)
}

impl TsttModel {
    fn load(path: &Path) -> Result<Self, TsttError> {
        let path_str = path
            .to_str()
            .ok_or_else(|| TsttError::InvalidInput("model path is not valid UTF-8".into()))?;
        let c_path = CString::new(path_str)
            .map_err(|_| TsttError::InvalidInput("model path contains NUL byte".into()))?;
        // Loading fills the audio frontend's shared tables once per process, so live and post-stop
        // transcription load one at a time.
        static LOAD: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let ptr = {
            let _one_at_a_time = LOAD.lock().unwrap_or_else(|e| e.into_inner());
            // SAFETY: `c_path` is a valid NUL-terminated string; tstt_load validates the file cleanly.
            unsafe { tstt_load(c_path.as_ptr()) }
        };
        if ptr.is_null() {
            return Err(TsttError::ModelLoad(format!(
                "Could not load tstt model {}",
                file_label(path, "model")
            )));
        }
        Ok(Self { ptr })
    }

    fn set_threads(&mut self, threads: usize) -> i32 {
        let clamped = threads.clamp(1, 8) as c_int;
        // SAFETY: `self.ptr` is a live model pointer owned exclusively by `&mut self`.
        unsafe { tstt_set_threads(self.ptr, clamped) }
    }

    fn set_language(&mut self, language: Option<&str>) -> Result<(), TsttError> {
        let code = language_code(language);
        let c_lang = CString::new(code)
            .map_err(|_| TsttError::InvalidInput("language contains NUL byte".into()))?;
        // SAFETY: `self.ptr` is live and `c_lang` is NUL-terminated.
        let rc = unsafe { tstt_set_language(self.ptr, c_lang.as_ptr()) };
        if rc != 0 {
            return Err(TsttError::InvalidInput(format!(
                "Unsupported tstt language code: {code}"
            )));
        }
        Ok(())
    }

    fn transcribe(&mut self, samples_16k: &[f32]) -> Result<String, TsttError> {
        if samples_16k.is_empty() {
            return Ok(String::new());
        }
        let n_samples = c_int::try_from(samples_16k.len())
            .map_err(|_| TsttError::Transcribe("audio segment exceeds int32 length".into()))?;
        let mut cap = INITIAL_TRANSCRIPT_CAP;
        loop {
            let mut buf = vec![0u8; cap];
            // SAFETY: `self.ptr` is live, `samples_16k` holds `n_samples` finite floats, and `buf` holds `cap` bytes.
            let len = unsafe {
                tstt_transcribe(
                    self.ptr,
                    samples_16k.as_ptr(),
                    n_samples,
                    buf.as_mut_ptr() as *mut c_char,
                    buf.len(),
                )
            };
            if len < 0 {
                return Err(TsttError::Transcribe(
                    "tstt_transcribe failed on audio segment".into(),
                ));
            }
            let written = len as usize;
            if written + 1 >= cap && cap < MAX_TRANSCRIPT_CAP {
                cap *= 2;
                continue;
            }
            let valid_len = written.min(buf.len().saturating_sub(1));
            let text = String::from_utf8_lossy(&buf[..valid_len]).trim().to_string();
            return Ok(text);
        }
    }
}

impl Drop for TsttModel {
    fn drop(&mut self) {
        if !self.ptr.is_null() {
            // SAFETY: `self.ptr` was allocated by `tstt_load` and is freed once here.
            unsafe { tstt_free(self.ptr) };
            self.ptr = std::ptr::null_mut();
        }
    }
}

/// Removes leading and trailing punctuation/symbols while preserving inner characters like
/// apostrophes and hyphens, matching `ChannelTranscript.bare` on macOS.
pub fn bare_word(word: &str) -> String {
    let trimmed = word.trim_matches(|c: char| !c.is_alphanumeric());
    if trimmed.is_empty() {
        word.to_string()
    } else {
        trimmed.to_string()
    }
}

/// Distributes a segment's whitespace-delimited words uniformly across `[start_sec, end_sec]`.
pub fn spread_words(text: &str, start_sec: f64, end_sec: f64) -> Vec<BatchWord> {
    let parts: Vec<&str> = text.split_whitespace().collect();
    if parts.is_empty() {
        return Vec::new();
    }
    let from = if start_sec.is_finite() {
        start_sec.max(0.0)
    } else {
        0.0
    };
    let to = if end_sec.is_finite() {
        end_sec.max(from)
    } else {
        from
    };
    let share = (to - from) / parts.len() as f64;
    parts
        .into_iter()
        .enumerate()
        .map(|(index, part)| BatchWord {
            word: bare_word(part),
            punctuated_word: part.to_string(),
            start: from + index as f64 * share,
            end: from + (index + 1) as f64 * share,
            confidence: 1.0,
        })
        .collect()
}

fn rms_dbfs(samples: &[f32]) -> f64 {
    if samples.is_empty() {
        return -100.0;
    }
    let sum_sq: f64 = samples
        .iter()
        .map(|&s| {
            let v = f64::from(s);
            v * v
        })
        .sum();
    10.0 * (sum_sq / samples.len() as f64 + 1e-10).log10()
}

fn frame_mean_energy(frame: &[f32]) -> f64 {
    let sum: f64 = frame.iter().map(|&s| f64::from(s) * f64::from(s)).sum();
    sum / (frame.len().max(1) as f64)
}

/// Lossless energy-dip window splitter matching `tstt_transcribe_chunked` in `model.c`:
/// clips `<= 20 s` stay in one piece, longer audio cuts at the quietest 300 ms dip in the
/// last 40% of each 20 s window, and windows with RMS <= -65 dBFS are skipped as silence.
fn segment_channel(samples_16k: &[f32]) -> Result<Vec<Segment>, TsttError> {
    let n_samples = samples_16k.len();
    if n_samples == 0 {
        return Ok(Vec::new());
    }
    let frames_per_chunk = MAX_CHUNK_SEC * (TARGET_SAMPLE_RATE as usize / CHUNK_FRAME_SAMPLES);
    let max_chunk_samples = frames_per_chunk * CHUNK_FRAME_SAMPLES;
    let min_frames = (frames_per_chunk * 3) / 5;
    let total_frames = n_samples / CHUNK_FRAME_SAMPLES;

    let mut segments = Vec::new();
    let mut f0 = 0usize;
    while f0 * CHUNK_FRAME_SAMPLES < n_samples {
        let s0 = f0 * CHUNK_FRAME_SAMPLES;
        let rem = n_samples - s0;
        if rem <= max_chunk_samples {
            let slice = &samples_16k[s0..n_samples];
            if rms_dbfs(slice) > SILENCE_RMS_DBFS {
                segments.push(Segment {
                    samples: slice.to_vec(),
                    start_sec: s0 as f64 / f64::from(TARGET_SAMPLE_RATE),
                    end_sec: n_samples as f64 / f64::from(TARGET_SAMPLE_RATE),
                });
            }
            break;
        }
        let f_lo = f0 + min_frames;
        let f_hi = (f0 + frames_per_chunk).min(total_frames);
        let scan0 = (f_lo + 1).saturating_sub(QUIET_DIP_FRAMES).max(f0);
        let mut ring = [0.0_f64; QUIET_DIP_FRAMES];
        let mut wsum = 0.0_f64;
        let mut rlen = 0usize;
        let mut rpos = 0usize;
        let mut best_e = f64::INFINITY;
        let mut best_f = f_hi;
        for f in scan0..f_hi {
            let start = f * CHUNK_FRAME_SAMPLES;
            let e = frame_mean_energy(&samples_16k[start..start + CHUNK_FRAME_SAMPLES]);
            if rlen < QUIET_DIP_FRAMES {
                ring[rlen] = e;
                wsum += e;
                rlen += 1;
            } else {
                wsum += e - ring[rpos];
                ring[rpos] = e;
                rpos = (rpos + 1) % QUIET_DIP_FRAMES;
            }
            if f >= f_lo && rlen == QUIET_DIP_FRAMES && wsum <= best_e {
                best_e = wsum;
                best_f = f - QUIET_DIP_FRAMES / 2;
            }
        }
        if best_f <= f0 {
            best_f = f_hi;
        }
        let s1 = best_f * CHUNK_FRAME_SAMPLES;
        let slice = &samples_16k[s0..s1];
        if rms_dbfs(slice) > SILENCE_RMS_DBFS {
            segments.push(Segment {
                samples: slice.to_vec(),
                start_sec: s0 as f64 / f64::from(TARGET_SAMPLE_RATE),
                end_sec: s1 as f64 / f64::from(TARGET_SAMPLE_RATE),
            });
        }
        f0 = best_f;
    }
    Ok(segments)
}

fn decode_audio_channels(audio_path: &Path) -> Result<(Vec<Vec<f32>>, u32), TsttError> {
    let file = File::open(audio_path).map_err(|e| {
        TsttError::AudioDecode(format!("Opening {}: {e}", file_label(audio_path, "audio")))
    })?;
    let mut hint = Hint::new();
    if let Some(ext) = audio_path.extension().and_then(|e| e.to_str()) {
        hint.with_extension(ext);
    }
    let stream = MediaSourceStream::new(Box::new(file), Default::default());
    let mut format = symphonia::default::get_probe()
        .format(
            &hint,
            stream,
            &FormatOptions::default(),
            &MetadataOptions::default(),
        )
        .map_err(|e| TsttError::AudioDecode(format!("Probing audio: {e}")))?
        .format;

    let track = format
        .tracks()
        .iter()
        .find(|t| t.codec_params.codec != CODEC_TYPE_NULL)
        .or_else(|| format.default_track())
        .ok_or_else(|| TsttError::AudioDecode("audio track missing".into()))?;
    let track_id = track.id;
    let initial_rate = track.codec_params.sample_rate;
    let mut decoder = symphonia::default::get_codecs()
        .make(&track.codec_params, &DecoderOptions::default())
        .map_err(|e| TsttError::AudioDecode(format!("Creating audio decoder: {e}")))?;

    let mut channels: Vec<Vec<f32>> = Vec::new();
    let mut src_rate: Option<u32> = initial_rate;

    loop {
        let packet = match format.next_packet() {
            Ok(packet) => packet,
            Err(symphonia::core::errors::Error::IoError(e))
                if e.kind() == std::io::ErrorKind::UnexpectedEof =>
            {
                break;
            }
            Err(symphonia::core::errors::Error::ResetRequired) => continue,
            Err(e) => return Err(TsttError::AudioDecode(format!("Reading audio packet: {e}"))),
        };
        if packet.track_id() != track_id {
            continue;
        }
        let decoded = match decoder.decode(&packet) {
            Ok(d) => d,
            Err(symphonia::core::errors::Error::DecodeError(_)) => continue,
            Err(e) => return Err(TsttError::AudioDecode(format!("Decoding audio: {e}"))),
        };
        let spec = *decoded.spec();
        if spec.rate == 0 {
            continue;
        }
        src_rate.get_or_insert(spec.rate);
        let ch_count = spec.channels.count().clamp(1, 2);
        if channels.is_empty() {
            channels.resize_with(ch_count, Vec::new);
        }
        let actual_channels = spec.channels.count().max(1);
        let mut pcm = SampleBuffer::<f32>::new(decoded.capacity() as u64, spec);
        pcm.copy_interleaved_ref(decoded);
        for frame in pcm.samples().chunks_exact(actual_channels) {
            for (idx, dst) in channels.iter_mut().enumerate() {
                let raw = frame.get(idx).copied().unwrap_or(frame[0]);
                let sample = if raw.is_finite() {
                    raw.clamp(-1.0, 1.0)
                } else {
                    0.0
                };
                dst.push(sample);
            }
        }
    }

    let rate = src_rate.ok_or_else(|| TsttError::AudioDecode("sample rate unknown".into()))?;
    if channels.is_empty() {
        channels.push(Vec::new());
    }
    Ok((channels, rate))
}

fn resample_to_16k(samples: &[f32], src_rate: u32) -> Result<Vec<f32>, TsttError> {
    if samples.is_empty() || src_rate == TARGET_SAMPLE_RATE {
        return Ok(samples.to_vec());
    }
    let chunk_size = 1024usize.min(samples.len().max(1));
    if let Ok(mut resampler) = Fft::<f32>::new(
        src_rate as usize,
        TARGET_SAMPLE_RATE as usize,
        chunk_size,
        2,
        1,
        FixedSync::Input,
    ) {
        let out_cap = resampler.process_all_needed_output_len(samples.len()).max(1);
        let mut out = vec![0.0_f32; out_cap];
        let input_adapter = InterleavedSlice::new(samples, 1, samples.len())
            .map_err(|e| TsttError::AudioDecode(format!("Resample input adapter: {e}")))?;
        let mut output_adapter = InterleavedSlice::new_mut(&mut out, 1, out_cap)
            .map_err(|e| TsttError::AudioDecode(format!("Resample output adapter: {e}")))?;
        let (_, written) = resampler
            .process_all_into_buffer(&input_adapter, &mut output_adapter, samples.len(), None)
            .map_err(|e| TsttError::AudioDecode(format!("Resampling failed: {e}")))?;
        out.truncate(written);
        for sample in &mut out {
            if !sample.is_finite() {
                *sample = 0.0;
            } else {
                *sample = sample.clamp(-1.0, 1.0);
            }
        }
        return Ok(out);
    }

    // Simple linear fallback only for degenerate sub-frame lengths where FFT resampler cannot initialize.
    let out_len =
        ((samples.len() as f64 * f64::from(TARGET_SAMPLE_RATE)) / f64::from(src_rate)).round() as usize;
    let mut out = Vec::with_capacity(out_len);
    for i in 0..out_len {
        let pos = (i as f64 * f64::from(src_rate)) / f64::from(TARGET_SAMPLE_RATE);
        let idx = (pos as usize).min(samples.len() - 1);
        let next = (idx + 1).min(samples.len() - 1);
        let frac = (pos - idx as f64) as f32;
        out.push((samples[idx] * (1.0 - frac) + samples[next] * frac).clamp(-1.0, 1.0));
    }
    Ok(out)
}

pub fn default_threads() -> usize {
    std::thread::available_parallelism()
        .map(|n| n.get().clamp(1, 4))
        .unwrap_or(2)
}

/// Decodes `audio_path` (mono or stereo), segments each channel at pauses, transcribes locally
/// using `tstt` (`model_path`), and returns the `BatchResponse` JSON consumed by `local.rs`.
pub fn transcribe_file(
    model_path: &Path,
    audio_path: &Path,
    model_id: &str,
    language: Option<&str>,
    cancel: &AtomicBool,
    mut on_progress: impl FnMut(f64),
) -> Result<Value, TsttError> {
    if cancel.load(Ordering::Relaxed) {
        return Err(TsttError::Cancelled);
    }

    let (raw_channels, src_rate) = decode_audio_channels(audio_path)?;
    if cancel.load(Ordering::Relaxed) {
        return Err(TsttError::Cancelled);
    }

    let mut channels_16k = Vec::with_capacity(raw_channels.len());
    for raw in raw_channels {
        channels_16k.push(resample_to_16k(&raw, src_rate)?);
    }

    let max_samples = channels_16k.iter().map(|c| c.len()).max().unwrap_or(0);
    let duration_sec = (max_samples as f64) / f64::from(TARGET_SAMPLE_RATE);

    let mut channel_segments = Vec::with_capacity(channels_16k.len());
    for ch in &channels_16k {
        channel_segments.push(segment_channel(ch)?);
    }
    let total_segments: usize = channel_segments.iter().map(|s| s.len()).sum();

    if total_segments == 0 {
        on_progress(1.0);
        return Ok(build_batch_response(
            duration_sec,
            model_id,
            vec![(String::new(), Vec::new()); channels_16k.len().max(1)],
        ));
    }

    if cancel.load(Ordering::Relaxed) {
        return Err(TsttError::Cancelled);
    }

    let mut model = TsttModel::load(model_path)?;
    model.set_threads(default_threads());
    model.set_language(language)?;
    on_progress(0.05);

    let mut decoded_channels = Vec::with_capacity(channel_segments.len());
    let mut done_segments = 0usize;

    for segments in channel_segments {
        let mut texts = Vec::new();
        let mut words = Vec::new();
        for seg in segments {
            if cancel.load(Ordering::Relaxed) {
                return Err(TsttError::Cancelled);
            }
            let text = model.transcribe(&seg.samples)?;
            done_segments += 1;
            on_progress(0.05 + 0.90 * (done_segments as f64 / total_segments as f64));
            let trimmed = text.trim();
            if !trimmed.is_empty() {
                texts.push(trimmed.to_string());
                words.extend(spread_words(trimmed, seg.start_sec, seg.end_sec));
            }
        }
        decoded_channels.push((texts.join(" "), words));
    }

    on_progress(1.0);
    Ok(build_batch_response(duration_sec, model_id, decoded_channels))
}

fn build_batch_response(
    duration_sec: f64,
    model_id: &str,
    channels: Vec<(String, Vec<BatchWord>)>,
) -> Value {
    let channel_values: Vec<Value> = channels
        .into_iter()
        .map(|(transcript, words)| {
            let word_values: Vec<Value> = words
                .into_iter()
                .map(|w| {
                    json!({
                        "word": w.word,
                        "start": w.start,
                        "end": w.end,
                        "confidence": w.confidence,
                        "punctuated_word": w.punctuated_word,
                    })
                })
                .collect();
            json!({
                "alternatives": [{
                    "transcript": transcript,
                    "confidence": 1.0,
                    "words": word_values,
                }]
            })
        })
        .collect();

    json!({
        "metadata": {
            "duration": duration_sec,
            "channels": channel_values.len(),
            "model_info": { "name": model_id },
        },
        "results": {
            "channels": channel_values,
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn language_is_detected_unless_one_is_named() {
        assert_eq!(AUTO_LANGUAGE, "auto");
        assert_eq!(language_code(None), "auto");
        assert_eq!(language_code(Some("  ")), "auto");
        assert_eq!(language_code(Some(AUTO_LANGUAGE)), "auto");
        assert_eq!(language_code(Some("fr")), "fr");
    }
    use std::sync::atomic::AtomicU64;

    static TEMP_SEQ: AtomicU64 = AtomicU64::new(0);

    fn temp_wav_path(prefix: &str) -> std::path::PathBuf {
        let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!(
            "tstt_engine_{prefix}_{}_{seq}.wav",
            std::process::id()
        ))
    }

    fn write_wav(path: &Path, sample_rate: u32, channels: u16, samples_interleaved: &[f32]) {
        let spec = hound::WavSpec {
            channels,
            sample_rate,
            bits_per_sample: 16,
            sample_format: hound::SampleFormat::Int,
        };
        let mut writer = hound::WavWriter::create(path, spec).unwrap();
        for &s in samples_interleaved {
            writer
                .write_sample((s.clamp(-1.0, 1.0) * 32767.0) as i16)
                .unwrap();
        }
        writer.finalize().unwrap();
    }

    #[test]
    fn spread_words_matches_channel_transcript_contract() {
        let words = spread_words("Hello, world! Don't stop.", 2.0, 6.0);
        assert_eq!(words.len(), 4);
        assert_eq!(words[0].word, "Hello");
        assert_eq!(words[0].punctuated_word, "Hello,");
        assert!((words[0].start - 2.0).abs() < 1e-9);
        assert!((words[0].end - 3.0).abs() < 1e-9);
        assert_eq!(words[1].word, "world");
        assert_eq!(words[2].word, "Don't");
        assert_eq!(words[3].word, "stop");
        assert_eq!(words[3].punctuated_word, "stop.");
        assert!((words[3].end - 6.0).abs() < 1e-9);
        assert!(spread_words("   ", 1.0, 2.0).is_empty());
    }

    #[test]
    fn resamples_48khz_sine_wave_to_16khz_cleanly() {
        let rate = 48_000u32;
        let frames = rate as usize; // 1.0 s
        let mono: Vec<f32> = (0..frames)
            .map(|i| (2.0 * std::f32::consts::PI * 440.0 * (i as f32 / rate as f32)).sin() * 0.5)
            .collect();
        let out = resample_to_16k(&mono, rate).unwrap();
        assert!((15_500..=16_500).contains(&out.len()), "len={}", out.len());
        assert!(rms_dbfs(&out) > -15.0);
    }

    #[test]
    fn stereo_silence_returns_two_empty_channels_in_batch_shape() {
        let wav = temp_wav_path("silence");
        let silence = vec![0.0_f32; 16_000 * 2]; // 1s stereo silence
        write_wav(&wav, 16_000, 2, &silence);

        let fake_model = temp_wav_path("unused_model");
        let cancel = AtomicBool::new(false);
        let mut last_progress = 0.0;
        let resp = transcribe_file(
            &fake_model,
            &wav,
            "cohere-transcribe-2.0-nano",
            Some("en"),
            &cancel,
            |p| last_progress = p,
        )
        .unwrap();
        let _ = std::fs::remove_file(&wav);

        assert_eq!(last_progress, 1.0);
        assert_eq!(resp["metadata"]["channels"], 2);
        assert_eq!(resp["metadata"]["model_info"]["name"], "cohere-transcribe-2.0-nano");
        let channels = resp["results"]["channels"].as_array().unwrap();
        assert_eq!(channels.len(), 2);
        assert_eq!(channels[0]["alternatives"][0]["transcript"], "");
        assert_eq!(channels[1]["alternatives"][0]["transcript"], "");
    }

    #[test]
    fn cancelled_token_aborts_immediately() {
        let wav = temp_wav_path("cancel");
        let tone: Vec<f32> = (0..16_000)
            .map(|i| (2.0 * std::f32::consts::PI * 300.0 * (i as f32 / 16_000.0)).sin() * 0.4)
            .collect();
        write_wav(&wav, 16_000, 1, &tone);

        let fake_model = temp_wav_path("unused_model");
        let cancel = AtomicBool::new(true);
        let err = transcribe_file(
            &fake_model,
            &wav,
            "cohere-transcribe-2.0-nano",
            Some("en"),
            &cancel,
            |_| {},
        )
        .unwrap_err();
        let _ = std::fs::remove_file(&wav);
        assert_eq!(err, TsttError::Cancelled);
    }

    #[test]
    fn missing_model_and_audio_errors_omit_parent_paths() {
        let model_err = TsttModel::load(Path::new("/Users/example-home/private/missing.tstt"))
            .err()
            .expect("missing model should error");
        let model_msg = model_err.to_string();
        assert!(model_msg.contains("missing.tstt"), "msg={model_msg}");
        assert!(!model_msg.contains("example-home"), "msg={model_msg}");
        assert!(!model_msg.contains("/Users/"), "msg={model_msg}");

        let audio_err = decode_audio_channels(Path::new("/Users/example-home/private/missing.wav"))
            .err()
            .expect("missing audio should error");
        let audio_msg = audio_err.to_string();
        assert!(audio_msg.contains("missing.wav"), "msg={audio_msg}");
        assert!(!audio_msg.contains("example-home"), "msg={audio_msg}");
        assert!(!audio_msg.contains("/Users/"), "msg={audio_msg}");
    }

    #[test]
    fn optional_real_model_end_to_end_smoke() {
        let Ok(model) = std::env::var("TSTT_TEST_MODEL") else {
            return;
        };
        let Ok(wav) = std::env::var("TSTT_TEST_WAV") else {
            return;
        };
        let model_id = std::env::var("TSTT_TEST_MODEL_ID")
            .unwrap_or_else(|_| "cohere-transcribe-2.0-nano".to_string());
        let expected = std::env::var("TSTT_TEST_EXPECTED").unwrap_or_else(|_| {
            "Congress began funding the Obscenity Initiative in fiscal 2005 and specified that the FBI must devote 10 agents to adult pornography.".to_string()
        });
        let cancel = AtomicBool::new(false);
        let mut updates = Vec::new();
        let resp = transcribe_file(
            Path::new(&model),
            Path::new(&wav),
            &model_id,
            Some("en"),
            &cancel,
            |p| updates.push(p),
        )
        .unwrap();
        let text = resp["results"]["channels"][0]["alternatives"][0]["transcript"]
            .as_str()
            .unwrap();
        assert_eq!(text, expected);
        assert!(!updates.is_empty());
        assert_eq!(updates.last().copied(), Some(1.0));
    }

    #[test]
    fn splitter_cuts_long_audio_at_quietest_dip_and_drops_silent_windows() {
        let rate = TARGET_SAMPLE_RATE as usize;
        // 25s signal: active tone for 15s, quiet dip around 16s, active tone for 9s -> 2 windows
        let mut samples = vec![0.2_f32; 25 * rate];
        for s in &mut samples[16 * rate..16 * rate + rate] {
            *s = 0.0;
        }
        let segs = segment_channel(&samples).unwrap();
        assert_eq!(segs.len(), 2);
        assert!(segs[0].start_sec == 0.0);
        assert!(segs[0].end_sec >= 15.8 && segs[0].end_sec <= 17.2, "cut at {}", segs[0].end_sec);
        assert!((segs[0].end_sec - segs[1].start_sec).abs() < 1e-6);
        assert!((segs[1].end_sec - 25.0).abs() < 1e-6);
    }
}
