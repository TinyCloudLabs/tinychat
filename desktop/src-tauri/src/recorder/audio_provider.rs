//! Routes desktop capture through anarlog's audio provider and meters its PCM.
//! Mic-only capture never opens ScreenCaptureKit when system audio is off.
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use super::silence_sender::silence_sender;
use audio_actual::{AudioProvider, CaptureConfig, CaptureStream, Error};
use futures_util::StreamExt;

#[derive(Default)]
pub struct Meter {
    pub level: f32,
    pub peak: f32,
    pub mic: (f32, f32),
    pub system: Option<(f32, f32)>,
}

impl Meter {
    fn amplitude(samples: &[f32]) -> (f32, f32) {
        if samples.is_empty() {
            return (0.0, 0.0);
        }
        let mut sum = 0.0_f32;
        let mut peak = 0.0_f32;
        for sample in samples.iter().copied().filter(|sample| sample.is_finite()) {
            sum += sample * sample;
            peak = peak.max(sample.abs());
        }
        (
            (sum / samples.len() as f32).sqrt().clamp(0.0, 1.0),
            peak.clamp(0.0, 1.0),
        )
    }

    pub fn observe(&mut self, mic: &[f32], speaker: &[f32], system_captured: bool) {
        let (mic_level, mic_peak) = Self::amplitude(mic);
        let (speaker_level, speaker_peak) = Self::amplitude(speaker);
        self.level = mic_level.max(speaker_level);
        self.peak = self.peak.max(mic_peak).max(speaker_peak);
        self.mic.0 = mic_level;
        self.mic.1 = self.mic.1.max(mic_peak);
        if system_captured {
            let system = self.system.get_or_insert((0.0, 0.0));
            system.0 = speaker_level;
            system.1 = system.1.max(speaker_peak);
        }
    }

    pub fn take(&mut self) -> (f32, f32, (f32, f32), Option<(f32, f32)>) {
        let reading = (self.level, self.peak.max(self.level), self.mic, self.system);
        let system_captured = self.system.is_some();
        *self = Self::default();
        if system_captured {
            self.system = Some((0.0, 0.0));
        }
        reading
    }

    pub fn reset(&mut self) {
        *self = Self::default();
    }
}

/// 16 kHz mono frame slice pushed from the audio capture callback to the live `tstt` worker.
#[derive(Debug, Clone)]
pub struct LiveAudioFrame {
    /// Position of the first sample since the worker's tap was attached. It keeps counting while
    /// frames are dropped, so later timestamps stay true.
    pub start_sample: u64,
    /// Microphone without the computer's own sound when echo cancellation runs.
    pub mic: Vec<f32>,
    pub speaker: Vec<f32>,
    pub system_captured: bool,
}

#[derive(Default)]
struct TapInner {
    generation: u64,
    /// `LiveAudioTap::captured` when the current worker attached.
    base: u64,
    sender: Option<std::sync::mpsc::SyncSender<LiveAudioFrame>>,
}

/// Non-blocking audio tap shared between `SelectableAudio` and the live `tstt` worker thread.
/// Audio capture always uses `try_lock` + `try_send` so recording can never stall or drop frames.
#[derive(Clone, Default)]
pub struct LiveAudioTap {
    inner: Arc<Mutex<TapInner>>,
    /// Samples captured so far. Outside the lock, so a frame that cannot be sent still counts.
    captured: Arc<AtomicU64>,
}

impl LiveAudioTap {
    pub fn attach(&self, sender: std::sync::mpsc::SyncSender<LiveAudioFrame>) -> u64 {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.generation = guard.generation.wrapping_add(1);
        guard.base = self.captured.load(Ordering::Acquire);
        guard.sender = Some(sender);
        guard.generation
    }

    pub fn detach(&self) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.sender = None;
    }

    pub fn detach_if_current(&self, generation: u64) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if guard.generation == generation {
            guard.sender = None;
        }
    }

    pub fn push(&self, mic: &[f32], speaker: &[f32], system_captured: bool) {
        let samples = mic.len().max(speaker.len()) as u64;
        let position = self.captured.fetch_add(samples, Ordering::AcqRel);
        let Ok(guard) = self.inner.try_lock() else {
            return;
        };
        let Some(tx) = guard.sender.as_ref() else {
            return;
        };
        let frame = LiveAudioFrame {
            start_sample: position.saturating_sub(guard.base),
            mic: mic.to_vec(),
            speaker: if system_captured {
                speaker.to_vec()
            } else {
                Vec::new()
            },
            system_captured,
        };
        let _ = tx.try_send(frame);
    }
}

pub struct SelectableAudio {
    actual: audio_actual::ActualAudio,
    system_audio: Arc<AtomicBool>,
    meter: Arc<Mutex<Meter>>,
    live_tap: LiveAudioTap,
}

impl SelectableAudio {
    pub fn new(
        system_audio: Arc<AtomicBool>,
        meter: Arc<Mutex<Meter>>,
        live_tap: LiveAudioTap,
    ) -> Self {
        Self {
            actual: audio_actual::ActualAudio,
            system_audio,
            meter,
            live_tap,
        }
    }

    fn metered(&self, stream: CaptureStream, system_captured: bool) -> CaptureStream {
        let meter = self.meter.clone();
        let live_tap = self.live_tap.clone();
        CaptureStream::new(stream.map(move |frame| {
            if let Ok(ref frame) = frame {
                if let Ok(mut meter) = meter.lock() {
                    meter.observe(&frame.raw_mic, &frame.raw_speaker, system_captured);
                }
                live_tap.push(&frame.preferred_mic(), &frame.raw_speaker, system_captured);
            }
            frame
        }))
    }
}

impl AudioProvider for SelectableAudio {
    fn open_capture(&self, config: CaptureConfig) -> Result<CaptureStream, Error> {
        let system_captured = self.system_audio.load(Ordering::SeqCst);
        let stream = if system_captured {
            self.actual.open_capture(config)
        } else {
            self.actual
                .open_mic_capture(config.mic_device, config.sample_rate, config.chunk_size)
        }?;
        Ok(self.metered(stream, system_captured))
    }
    fn open_speaker_capture(
        &self,
        sample_rate: u32,
        chunk_size: usize,
    ) -> Result<CaptureStream, Error> {
        self.actual.open_speaker_capture(sample_rate, chunk_size)
    }
    fn open_mic_capture(
        &self,
        device: Option<String>,
        sample_rate: u32,
        chunk_size: usize,
    ) -> Result<CaptureStream, Error> {
        self.actual
            .open_mic_capture(device, sample_rate, chunk_size)
            .map(|stream| self.metered(stream, false))
    }
    fn default_device_name(&self) -> String {
        self.actual.default_device_name()
    }
    fn list_mic_devices(&self) -> Vec<String> {
        self.actual.list_mic_devices()
    }
    fn play_silence(&self) -> std::sync::mpsc::Sender<()> {
        silence_sender(self.system_audio.load(Ordering::SeqCst), || {
            self.actual.play_silence()
        })
    }
    fn play_bytes(&self, bytes: &'static [u8]) -> std::sync::mpsc::Sender<()> {
        self.actual.play_bytes(bytes)
    }
    fn probe_mic(&self, device: Option<String>) -> Result<(), Error> {
        self.actual.probe_mic(device)
    }
    fn probe_speaker(&self) -> Result<(), Error> {
        self.actual.probe_speaker()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn meter_uses_pcm_rms_and_peak() {
        let mut meter = Meter::default();
        meter.observe(&[0.0, 0.5, -1.0, 0.5], &[], false);
        let (level, peak, mic, system) = meter.take();
        assert!(level > 0.5 && level < 1.0);
        assert_eq!(peak, 1.0);
        assert_eq!(mic.1, 1.0);
        assert_eq!(system, None);
        assert_eq!(meter.take(), (0.0, 0.0, (0.0, 0.0), None));
        meter.reset();
        assert_eq!(meter.take(), (0.0, 0.0, (0.0, 0.0), None));
        meter.observe(&[0.0; 4], &[0.5; 4], true);
        assert_eq!(meter.take(), (0.5, 0.5, (0.0, 0.0), Some((0.5, 0.5))));
    }

    #[test]
    fn meter_keeps_mic_and_system_separate() {
        let mut meter = Meter::default();
        meter.observe(&[0.0, 0.5, -1.0, 0.5], &[0.0, 1.0, 0.0, 0.0], true);
        let (level, peak, mic, system) = meter.take();
        assert!((mic.0 - (1.5_f32 / 4.0).sqrt()).abs() < 0.0001);
        assert_eq!(mic.1, 1.0);
        assert_eq!(system, Some((0.5, 1.0)));
        assert!((level - mic.0).abs() < 0.0001);
        assert_eq!(peak, 1.0);
        assert_eq!(meter.take(), (0.0, 0.0, (0.0, 0.0), Some((0.0, 0.0))));
        meter.observe(&[1.0; 4], &[0.0; 4], true);
        assert_eq!(meter.take(), (1.0, 1.0, (1.0, 1.0), Some((0.0, 0.0))));
    }

    #[test]
    fn live_audio_tap_is_non_blocking_and_respects_generation() {
        let tap = LiveAudioTap::default();
        let (tx1, rx1) = std::sync::mpsc::sync_channel(1);
        let gen1 = tap.attach(tx1);
        tap.push(&[0.25, -0.25], &[0.5, -0.5], true);
        // Channel capacity is 1; second push must drop silently without blocking.
        tap.push(&[0.1], &[0.2], true);

        let first = rx1.try_recv().expect("first frame should arrive");
        assert_eq!(first.mic, vec![0.25, -0.25]);
        assert_eq!(first.speaker, vec![0.5, -0.5]);
        assert!(first.system_captured);
        assert!(rx1.try_recv().is_err());

        let (tx2, rx2) = std::sync::mpsc::sync_channel(1);
        let gen2 = tap.attach(tx2);
        tap.detach_if_current(gen1);
        tap.push(&[0.75], &[0.9], false);
        let second = rx2.try_recv().expect("stale detach must not clear newer sender");
        assert_eq!(second.start_sample, 0, "positions restart with each worker");
        assert_eq!(second.mic, vec![0.75]);
        assert!(second.speaker.is_empty());
        assert!(!second.system_captured);

        tap.detach_if_current(gen2);
        tap.push(&[0.5], &[], false);
        assert!(rx2.try_recv().is_err());
    }

    #[test]
    fn dropped_frames_still_count_towards_later_positions() {
        let tap = LiveAudioTap::default();
        tap.push(&[0.0; 5], &[], false);
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        tap.attach(tx);
        tap.push(&[0.1; 4], &[0.1; 4], true);
        tap.push(&[0.2; 4], &[0.2; 4], true); // the queue is full
        assert_eq!(rx.try_recv().unwrap().start_sample, 0);
        {
            let _busy = tap.inner.lock().unwrap();
            tap.push(&[0.3; 4], &[0.3; 4], true); // the tap is busy
        }
        tap.push(&[0.4; 4], &[0.4; 4], true);
        let late = rx.try_recv().unwrap();
        assert_eq!(late.start_sample, 12);
        assert_eq!(late.mic, vec![0.4; 4]);
    }

    #[tokio::test]
    async fn live_transcript_hears_the_echo_cancelled_mic_and_the_meter_the_raw_one() {
        let meter = Arc::new(Mutex::new(Meter::default()));
        let tap = LiveAudioTap::default();
        let (tx, rx) = std::sync::mpsc::sync_channel(4);
        tap.attach(tx);
        let audio = SelectableAudio::new(
            Arc::new(AtomicBool::new(true)),
            Arc::clone(&meter),
            tap.clone(),
        );
        let frame = |aec_mic: Option<Vec<f32>>| {
            Ok(audio_actual::CaptureFrame {
                raw_mic: vec![0.5; 4].into(),
                raw_speaker: vec![0.25; 4].into(),
                aec_mic: aec_mic.map(Into::into),
            })
        };
        let source = futures_util::stream::iter([frame(Some(vec![0.125; 4])), frame(None)]);
        let captured: Vec<_> = audio
            .metered(CaptureStream::new(source), true)
            .collect()
            .await;
        assert_eq!(captured.len(), 2);

        let cancelled = rx.try_recv().unwrap();
        assert_eq!(cancelled.mic, vec![0.125; 4]);
        assert_eq!(cancelled.speaker, vec![0.25; 4]);
        assert_eq!(rx.try_recv().unwrap().mic, vec![0.5; 4], "raw mic without echo cancellation");

        let (_, _, mic, system) = meter.lock().unwrap().take();
        assert_eq!(mic, (0.5, 0.5));
        assert_eq!(system, Some((0.25, 0.25)));
    }
}
