//! Live transcript state shared across recording segments.
//!
//! Kept free of `anarlog` dependencies so `cargo test --lib --no-default-features --locked`
//! exercises all state transitions on Linux CI as well as macOS.
#![cfg_attr(not(feature = "transcription"), allow(dead_code))]

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};

pub const LIVE_TRANSCRIPT_EVENT: &str = "exo://recorder-live-transcript";
pub const PAUSE_BREAK_GAP_MS: u64 = 900;
const MAX_SEGMENTS: usize = 2000;

pub const LIVE_APPLE_SPEECH_MODEL_ID: &str = "apple-speech";
pub const LIVE_COHERE_2B_MODEL_ID: &str = "cohere-transcribe-2.0";
pub const LIVE_COHERE_NANO_MODEL_ID: &str = "cohere-transcribe-2.0-nano";
pub const LIVE_PARAKEET_110M_MODEL_ID: &str = "parakeet-tdt-110m-en";
pub const LIVE_UNAVAILABLE_DOWNLOAD_REASON: &str =
    "Select Download live transcript to see words as you talk. Your recording still transcribes when you stop.";
pub const LIVE_UNAVAILABLE_REASON: &str =
    "Live transcripts are unavailable on this device. Your recording still transcribes when you stop.";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum LiveDriver {
    #[default]
    None,
    Anarlog,
    Tstt,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct LiveModelAvailability {
    pub selected_model: Option<String>,
    /// This device can run at least one `tstt` model.
    pub tstt_supported: bool,
    pub downloaded_tstt_models: Vec<String>,
    pub apple_speech_ready: bool,
    pub apple_speech_supported: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LiveBackendChoice {
    Tstt {
        model_id: String,
        gentle_partials: bool,
    },
    AppleSpeech,
    Unavailable {
        reason: String,
    },
}

/// Chooses the live transcription backend without modifying the user's post-stop model choice.
/// Downloaded in-process `tstt` models always take precedence over Apple Speech so real-time
/// output matches our local model stack and pause-based line breaking.
pub fn choose_live_backend(availability: &LiveModelAvailability) -> LiveBackendChoice {
    let has = |id: &str| availability.downloaded_tstt_models.iter().any(|m| m == id);

    if let Some(selected) = availability.selected_model.as_deref() {
        if (selected == LIVE_COHERE_NANO_MODEL_ID || selected == LIVE_PARAKEET_110M_MODEL_ID)
            && has(selected)
        {
            return LiveBackendChoice::Tstt {
                model_id: selected.to_string(),
                gentle_partials: false,
            };
        }
    }
    if has(LIVE_COHERE_NANO_MODEL_ID) {
        return LiveBackendChoice::Tstt {
            model_id: LIVE_COHERE_NANO_MODEL_ID.to_string(),
            gentle_partials: false,
        };
    }
    if has(LIVE_PARAKEET_110M_MODEL_ID) {
        return LiveBackendChoice::Tstt {
            model_id: LIVE_PARAKEET_110M_MODEL_ID.to_string(),
            gentle_partials: false,
        };
    }
    if has(LIVE_COHERE_2B_MODEL_ID) {
        return LiveBackendChoice::Tstt {
            model_id: LIVE_COHERE_2B_MODEL_ID.to_string(),
            gentle_partials: true,
        };
    }
    if availability.apple_speech_ready {
        return LiveBackendChoice::AppleSpeech;
    }
    let reason = if availability.tstt_supported || availability.apple_speech_supported {
        LIVE_UNAVAILABLE_DOWNLOAD_REASON
    } else {
        LIVE_UNAVAILABLE_REASON
    };
    LiveBackendChoice::Unavailable {
        reason: reason.to_string(),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LiveChannel {
    Mic,
    Remote,
    Mixed,
}

impl LiveChannel {
    pub fn from_raw(channel: i32) -> Self {
        match channel {
            0 => Self::Mic,
            1 => Self::Remote,
            _ => Self::Mixed,
        }
    }

    fn sort_rank(self) -> u8 {
        match self {
            Self::Mic => 0,
            Self::Remote => 1,
            Self::Mixed => 2,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum LiveStatus {
    #[default]
    Idle,
    Starting,
    Live,
    Paused,
    Unavailable,
    Degraded,
    Stopped,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveSegment {
    pub id: String,
    /// Counts up with every Resume. Lines never continue from one take into the next.
    pub take: u32,
    pub channel: LiveChannel,
    pub start_ms: u64,
    pub end_ms: u64,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LivePartial {
    pub take: u32,
    pub channel: LiveChannel,
    pub start_ms: u64,
    pub end_ms: u64,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct LiveTranscriptSnapshot {
    #[serde(default)]
    pub seq: u64,
    pub recording_id: Option<String>,
    pub status: LiveStatus,
    pub provider: Option<String>,
    pub reason: Option<String>,
    pub segments: Vec<LiveSegment>,
    pub partials: Vec<LivePartial>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum LiveTranscriptEvent {
    Snapshot(LiveTranscriptSnapshot),
    #[serde(rename_all = "camelCase")]
    SegmentDelta {
        seq: u64,
        recording_id: Option<String>,
        status: LiveStatus,
        provider: Option<String>,
        reason: Option<String>,
        upserts: Vec<LiveSegment>,
        removed_ids: Vec<String>,
    },
    #[serde(rename_all = "camelCase")]
    Partials {
        seq: u64,
        recording_id: Option<String>,
        status: LiveStatus,
        provider: Option<String>,
        reason: Option<String>,
        partials: Vec<LivePartial>,
    },
}

#[derive(Debug, Clone)]
pub struct RawSegmentWord {
    pub id: Option<String>,
    pub text: String,
    pub start_ms: i64,
    pub end_ms: i64,
    pub is_final: bool,
}

#[derive(Debug, Clone)]
pub struct RawSegmentUpsert {
    pub id: String,
    pub channel: i32,
    pub start_ms: i64,
    pub end_ms: i64,
    pub text: String,
    pub words: Vec<RawSegmentWord>,
}

#[derive(Debug, Clone)]
pub struct RawPartialWord {
    pub channel: i32,
    pub start_ms: i64,
    pub end_ms: i64,
    pub text: String,
}

fn join_finalized_words<'a>(words: impl Iterator<Item = &'a str>) -> String {
    let mut out = String::new();
    for raw in words {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        if out.is_empty() {
            out.push_str(trimmed);
        } else if raw.starts_with(' ') {
            out.push(' ');
            out.push_str(trimmed);
        } else if trimmed.starts_with([',', '.', ';', ':', '!', '?', ')', '}', ']', '\'']) {
            out.push_str(trimmed);
        } else {
            out.push(' ');
            out.push_str(trimmed);
        }
    }
    out
}

fn resolve_segments_from_upsert(
    session_id: &str,
    take: u32,
    segment_offset_ms: u64,
    upsert: &RawSegmentUpsert,
) -> Vec<LiveSegment> {
    let channel = LiveChannel::from_raw(upsert.channel);
    if !upsert.words.is_empty() {
        let final_words: Vec<&RawSegmentWord> = upsert
            .words
            .iter()
            .filter(|w| w.is_final && !w.text.trim().is_empty())
            .collect();
        if final_words.is_empty() {
            return Vec::new();
        }
        let mut chunks: Vec<Vec<&RawSegmentWord>> = Vec::new();
        for word in final_words {
            let word_start = u64::try_from(word.start_ms.max(0)).unwrap_or(0);
            let should_split = chunks
                .last()
                .and_then(|chunk| chunk.last())
                .is_some_and(|prev| {
                    let prev_start = u64::try_from(prev.start_ms.max(0)).unwrap_or(0);
                    let prev_end = u64::try_from(prev.end_ms.max(0))
                        .unwrap_or(0)
                        .max(prev_start);
                    word_start.saturating_sub(prev_end) >= PAUSE_BREAK_GAP_MS
                });
            if should_split || chunks.is_empty() {
                chunks.push(vec![word]);
            } else {
                chunks.last_mut().unwrap().push(word);
            }
        }
        let mut resolved = Vec::with_capacity(chunks.len());
        for chunk in chunks {
            let text = join_finalized_words(chunk.iter().map(|w| w.text.as_str()));
            if text.is_empty() {
                continue;
            }
            let raw_start = chunk
                .iter()
                .map(|w| u64::try_from(w.start_ms.max(0)).unwrap_or(0))
                .min()
                .unwrap_or(0);
            let raw_end = chunk
                .iter()
                .map(|w| u64::try_from(w.end_ms.max(0)).unwrap_or(0))
                .max()
                .unwrap_or(raw_start)
                .max(raw_start);
            let live_id = match chunk
                .first()
                .and_then(|w| w.id.as_deref())
                .map(str::trim)
                .filter(|id| !id.is_empty())
            {
                Some(word_id) => format!("{session_id}:{}:w:{word_id}", channel.sort_rank()),
                None => format!("{session_id}:{}:s:{raw_start}", channel.sort_rank()),
            };
            resolved.push(LiveSegment {
                id: live_id,
                take,
                channel,
                start_ms: segment_offset_ms.saturating_add(raw_start),
                end_ms: segment_offset_ms.saturating_add(raw_end),
                text,
            });
        }
        return resolved;
    }

    let text = upsert.text.trim().to_string();
    if text.is_empty() {
        return Vec::new();
    }
    let raw_start = u64::try_from(upsert.start_ms.max(0)).unwrap_or(0);
    let raw_end = u64::try_from(upsert.end_ms.max(0))
        .unwrap_or(0)
        .max(raw_start);
    vec![LiveSegment {
        id: format!("{session_id}:{}", upsert.id),
        take,
        channel,
        start_ms: segment_offset_ms.saturating_add(raw_start),
        end_ms: segment_offset_ms.saturating_add(raw_end),
        text,
    }]
}

#[derive(Debug, Default)]
pub struct LiveTranscriptState {
    seq: u64,
    recording_id: Option<String>,
    active_segment_id: Option<String>,
    take: u32,
    segment_offset_ms: u64,
    driver: LiveDriver,
    status: LiveStatus,
    provider: Option<String>,
    reason: Option<String>,
    segments: Vec<LiveSegment>,
    partials: Vec<LivePartial>,
    upstream_to_live_ids: HashMap<String, Vec<String>>,
}

impl LiveTranscriptState {
    pub fn driver(&self) -> LiveDriver {
        self.driver
    }

    fn next_seq(&mut self) -> u64 {
        self.seq = self.seq.saturating_add(1);
        self.seq
    }

    fn partials_event(&self) -> LiveTranscriptEvent {
        LiveTranscriptEvent::Partials {
            seq: self.seq,
            recording_id: self.recording_id.clone(),
            status: self.status,
            provider: self.provider.clone(),
            reason: self.reason.clone(),
            partials: self.partials.clone(),
        }
    }

    pub fn begin_recording(
        &mut self,
        recording_id: String,
        segment_id: String,
        driver: LiveDriver,
        provider: Option<String>,
        status: LiveStatus,
        reason: Option<String>,
    ) -> LiveTranscriptEvent {
        self.next_seq();
        self.recording_id = Some(recording_id);
        self.active_segment_id = Some(segment_id);
        self.take = 0;
        self.segment_offset_ms = 0;
        self.driver = driver;
        self.status = status;
        self.provider = provider;
        self.reason = reason;
        self.segments.clear();
        self.partials.clear();
        self.upstream_to_live_ids.clear();
        LiveTranscriptEvent::Snapshot(self.snapshot())
    }

    pub fn resume_segment(
        &mut self,
        segment_id: String,
        offset_ms: u64,
        driver: LiveDriver,
        provider: Option<String>,
        status: LiveStatus,
        reason: Option<String>,
    ) -> LiveTranscriptEvent {
        self.next_seq();
        self.active_segment_id = Some(segment_id);
        self.take = self.take.saturating_add(1);
        self.segment_offset_ms = offset_ms;
        self.driver = driver;
        self.status = status;
        self.provider = provider;
        self.reason = reason;
        self.partials.clear();
        self.upstream_to_live_ids.clear();
        LiveTranscriptEvent::Snapshot(self.snapshot())
    }

    pub fn pause_segment(&mut self) -> LiveTranscriptEvent {
        self.next_seq();
        self.active_segment_id = None;
        self.driver = LiveDriver::None;
        self.partials.clear();
        self.upstream_to_live_ids.clear();
        if matches!(
            self.status,
            LiveStatus::Starting | LiveStatus::Live | LiveStatus::Degraded
        ) {
            self.status = LiveStatus::Paused;
        }
        self.partials_event()
    }

    pub fn finish_recording(&mut self) -> LiveTranscriptEvent {
        self.next_seq();
        self.active_segment_id = None;
        self.driver = LiveDriver::None;
        self.partials.clear();
        self.upstream_to_live_ids.clear();
        self.status = LiveStatus::Stopped;
        self.partials_event()
    }

    pub fn clear(&mut self) -> LiveTranscriptEvent {
        let next_seq = self.seq.saturating_add(1);
        *self = Self {
            seq: next_seq,
            ..Self::default()
        };
        LiveTranscriptEvent::Snapshot(self.snapshot())
    }

    pub fn mark_tstt_live(&mut self, session_id: &str) -> Option<LiveTranscriptEvent> {
        if self.active_segment_id.as_deref() != Some(session_id)
            || self.driver != LiveDriver::Tstt
        {
            return None;
        }
        if self.status == LiveStatus::Live && self.reason.is_none() {
            return None;
        }
        self.status = LiveStatus::Live;
        self.reason = None;
        self.next_seq();
        Some(self.partials_event())
    }

    pub fn mark_tstt_degraded(
        &mut self,
        session_id: &str,
        reason: String,
    ) -> Option<LiveTranscriptEvent> {
        if self.active_segment_id.as_deref() != Some(session_id)
            || self.driver != LiveDriver::Tstt
        {
            return None;
        }
        let changed = self.status != LiveStatus::Degraded
            || self.reason.as_deref() != Some(reason.as_str())
            || !self.partials.is_empty();
        if !changed {
            return None;
        }
        self.status = LiveStatus::Degraded;
        self.reason = Some(reason);
        self.partials.clear();
        self.next_seq();
        Some(self.partials_event())
    }

    pub fn apply_lifecycle_started(
        &mut self,
        session_id: &str,
        requested_live: bool,
        live_active: bool,
        degraded: Option<String>,
    ) -> Option<LiveTranscriptEvent> {
        if self.active_segment_id.as_deref() != Some(session_id)
            || self.driver == LiveDriver::Tstt
        {
            return None;
        }
        let prev_status = self.status;
        let prev_reason = self.reason.clone();

        if live_active {
            self.status = LiveStatus::Live;
            self.reason = None;
        } else if requested_live && degraded.is_some() {
            self.status = LiveStatus::Degraded;
            self.reason = degraded;
        } else if !requested_live {
            self.status = LiveStatus::Unavailable;
            if self.reason.is_none() {
                self.reason = degraded;
            }
        }

        if self.status != prev_status || self.reason != prev_reason {
            self.next_seq();
            Some(self.partials_event())
        } else {
            None
        }
    }

    pub fn apply_segment_delta(
        &mut self,
        session_id: &str,
        upserts: Vec<RawSegmentUpsert>,
        removed_ids: Vec<String>,
    ) -> Option<LiveTranscriptEvent> {
        if self.active_segment_id.as_deref() != Some(session_id) {
            return None;
        }
        let prev_status = self.status;
        let prev_reason = self.reason.clone();
        let mut orphaned_candidates: Vec<String> = Vec::new();
        let mut changed_ids: HashSet<String> = HashSet::new();
        let mut removed_live_ids: Vec<String> = Vec::new();
        let mut segments_changed = false;
        let mut promoted = false;

        for removed_id in removed_ids {
            if let Some(old_live_ids) = self.upstream_to_live_ids.remove(&removed_id) {
                orphaned_candidates.extend(old_live_ids);
            } else {
                let namespaced = format!("{session_id}:{removed_id}");
                if self.segments.iter().any(|seg| seg.id == namespaced) {
                    orphaned_candidates.push(namespaced);
                }
            }
        }

        for upsert in upserts {
            let resolved = resolve_segments_from_upsert(
                session_id,
                self.take,
                self.segment_offset_ms,
                &upsert,
            );
            if !resolved.is_empty() {
                promoted = true;
                let new_live_ids: Vec<String> = resolved.iter().map(|seg| seg.id.clone()).collect();
                let new_id_set: HashSet<&str> = new_live_ids.iter().map(String::as_str).collect();
                if let Some(prev_live_ids) =
                    self.upstream_to_live_ids.insert(upsert.id, new_live_ids.clone())
                {
                    for prev_live_id in prev_live_ids {
                        if !new_id_set.contains(prev_live_id.as_str()) {
                            orphaned_candidates.push(prev_live_id);
                        }
                    }
                }
                for seg in resolved {
                    let live_id = seg.id.clone();
                    if let Some(existing) = self.segments.iter_mut().find(|item| item.id == live_id)
                    {
                        if *existing != seg {
                            *existing = seg;
                            changed_ids.insert(live_id);
                            segments_changed = true;
                        }
                    } else {
                        self.segments.push(seg);
                        changed_ids.insert(live_id);
                        segments_changed = true;
                    }
                }
            } else if let Some(old_live_ids) = self.upstream_to_live_ids.remove(&upsert.id) {
                orphaned_candidates.extend(old_live_ids);
            } else {
                let namespaced = format!("{session_id}:{}", upsert.id);
                if self.segments.iter().any(|seg| seg.id == namespaced) {
                    orphaned_candidates.push(namespaced);
                }
            }
        }

        if !orphaned_candidates.is_empty() {
            let mut seen_candidates = HashSet::new();
            for candidate in orphaned_candidates {
                if !seen_candidates.insert(candidate.clone()) {
                    continue;
                }
                if !self
                    .upstream_to_live_ids
                    .values()
                    .flat_map(|ids| ids.iter())
                    .any(|id| id == &candidate)
                {
                    let before_len = self.segments.len();
                    self.segments.retain(|seg| seg.id != candidate);
                    if self.segments.len() != before_len {
                        changed_ids.remove(&candidate);
                        removed_live_ids.push(candidate);
                        segments_changed = true;
                    }
                }
            }
        }

        if segments_changed {
            self.segments.sort_by(|a, b| {
                a.start_ms
                    .cmp(&b.start_ms)
                    .then(a.end_ms.cmp(&b.end_ms))
                    .then(a.channel.sort_rank().cmp(&b.channel.sort_rank()))
                    .then(a.id.cmp(&b.id))
            });

            if self.segments.len() > MAX_SEGMENTS {
                let excess = self.segments.len() - MAX_SEGMENTS;
                let mut drained_ids = HashSet::with_capacity(excess);
                for seg in self.segments.drain(..excess) {
                    changed_ids.remove(&seg.id);
                    drained_ids.insert(seg.id.clone());
                    removed_live_ids.push(seg.id);
                }
                self.upstream_to_live_ids.retain(|_, live_ids| {
                    live_ids.retain(|id| !drained_ids.contains(id));
                    !live_ids.is_empty()
                });
            }
        }

        if promoted && self.status == LiveStatus::Starting {
            self.status = LiveStatus::Live;
            self.reason = None;
        }

        let status_or_reason_changed = self.status != prev_status || self.reason != prev_reason;
        if !segments_changed && !status_or_reason_changed {
            return None;
        }

        self.next_seq();
        let upserts = if changed_ids.is_empty() {
            Vec::new()
        } else {
            self.segments
                .iter()
                .filter(|seg| changed_ids.contains(&seg.id))
                .cloned()
                .collect()
        };
        let mut seen_removed = HashSet::new();
        let removed_ids = removed_live_ids
            .into_iter()
            .filter(|id| {
                seen_removed.insert(id.clone()) && !self.segments.iter().any(|seg| &seg.id == id)
            })
            .collect();

        Some(LiveTranscriptEvent::SegmentDelta {
            seq: self.seq,
            recording_id: self.recording_id.clone(),
            status: self.status,
            provider: self.provider.clone(),
            reason: self.reason.clone(),
            upserts,
            removed_ids,
        })
    }

    pub fn apply_partials(
        &mut self,
        session_id: &str,
        words: Vec<RawPartialWord>,
    ) -> Option<LiveTranscriptEvent> {
        if self.active_segment_id.as_deref() != Some(session_id) {
            return None;
        }
        let prev_status = self.status;
        let prev_reason = self.reason.clone();

        let mut grouped: Vec<(LiveChannel, u64, u64, Vec<&str>)> = Vec::new();
        for word in &words {
            let token = word.text.trim();
            if token.is_empty() {
                continue;
            }
            let channel = LiveChannel::from_raw(word.channel);
            let raw_start = u64::try_from(word.start_ms.max(0)).unwrap_or(0);
            let raw_end = u64::try_from(word.end_ms.max(0))
                .unwrap_or(0)
                .max(raw_start);
            let start_ms = self.segment_offset_ms.saturating_add(raw_start);
            let end_ms = self.segment_offset_ms.saturating_add(raw_end);

            if let Some(entry) = grouped.iter_mut().find(|item| item.0 == channel) {
                entry.1 = entry.1.min(start_ms);
                entry.2 = entry.2.max(end_ms);
                entry.3.push(token);
            } else {
                grouped.push((channel, start_ms, end_ms, vec![token]));
            }
        }

        let mut next: Vec<LivePartial> = grouped
            .into_iter()
            .map(|(channel, start_ms, end_ms, tokens)| LivePartial {
                take: self.take,
                channel,
                start_ms,
                end_ms,
                text: tokens.join(" "),
            })
            .collect();

        next.sort_by(|a, b| {
            a.start_ms
                .cmp(&b.start_ms)
                .then(a.channel.sort_rank().cmp(&b.channel.sort_rank()))
        });

        let partials_changed = next != self.partials;
        if !next.is_empty() && self.status == LiveStatus::Starting {
            self.status = LiveStatus::Live;
            self.reason = None;
        }
        self.partials = next;

        if partials_changed || self.status != prev_status || self.reason != prev_reason {
            self.next_seq();
            Some(self.partials_event())
        } else {
            None
        }
    }

    /// Adds a finished piece of a sentence that goes on, together with the live words after it.
    /// Both reach the page in one event, so no word leaves the screen in between.
    pub fn apply_split(
        &mut self,
        session_id: &str,
        piece: RawSegmentUpsert,
        live_words: Vec<RawPartialWord>,
    ) -> Option<LiveTranscriptEvent> {
        let delta = self.apply_segment_delta(session_id, vec![piece], Vec::new());
        let partials = self.apply_partials(session_id, live_words);
        if delta.is_some() && partials.is_some() {
            Some(LiveTranscriptEvent::Snapshot(self.snapshot()))
        } else {
            delta.or(partials)
        }
    }

    pub fn snapshot(&self) -> LiveTranscriptSnapshot {
        LiveTranscriptSnapshot {
            seq: self.seq,
            recording_id: self.recording_id.clone(),
            status: self.status,
            provider: self.provider.clone(),
            reason: self.reason.clone(),
            segments: self.segments.clone(),
            partials: self.partials.clone(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn synthetic_upsert(
        id: &str,
        channel: i32,
        start_ms: i64,
        end_ms: i64,
        text: &str,
    ) -> RawSegmentUpsert {
        RawSegmentUpsert {
            id: id.into(),
            channel,
            start_ms,
            end_ms,
            text: text.into(),
            words: vec![],
        }
    }

    #[test]
    fn segment_deltas_upsert_update_remove_and_sort_across_channels() {
        let mut state = LiveTranscriptState::default();
        state.begin_recording(
            "note-1".into(),
            "seg-1".into(),
            LiveDriver::Anarlog,
            Some("Apple Speech".into()),
            LiveStatus::Starting,
            None,
        );

        assert!(state
            .apply_segment_delta(
                "seg-1",
                vec![
                    synthetic_upsert("b", 1, 2_000, 3_500, "Remote reply"),
                    synthetic_upsert("a", 0, 500, 1_500, "Mic question"),
                ],
                vec![],
            )
            .is_some());

        let snap = state.snapshot();
        assert_eq!(snap.status, LiveStatus::Live);
        assert_eq!(snap.segments.len(), 2);
        assert_eq!(snap.segments[0].id, "seg-1:a");
        assert_eq!(snap.segments[0].channel, LiveChannel::Mic);
        assert_eq!(snap.segments[1].id, "seg-1:b");
        assert_eq!(snap.segments[1].channel, LiveChannel::Remote);

        assert!(state
            .apply_segment_delta(
                "seg-1",
                vec![synthetic_upsert(
                    "a",
                    0,
                    500,
                    1_800,
                    "  Mic updated question  ",
                )],
                vec!["b".into()],
            )
            .is_some());
        let snap = state.snapshot();
        assert_eq!(snap.segments.len(), 1);
        assert_eq!(snap.segments[0].text, "Mic updated question");
        assert_eq!(snap.segments[0].end_ms, 1_800);

        // Empty text removes segment.
        assert!(state
            .apply_segment_delta(
                "seg-1",
                vec![synthetic_upsert("a", 0, 500, 1_800, "   ")],
                vec![],
            )
            .is_some());
        assert!(state.snapshot().segments.is_empty());
    }

    #[test]
    fn pause_and_resume_preserve_history_offset_timestamps_and_ignore_stale_session() {
        let mut state = LiveTranscriptState::default();
        state.begin_recording(
            "note-1".into(),
            "seg-1".into(),
            LiveDriver::Anarlog,
            Some("Whisper Tiny".into()),
            LiveStatus::Starting,
            None,
        );
        state.apply_segment_delta(
            "seg-1",
            vec![synthetic_upsert("u1", 0, 1_000, 2_000, "First part")],
            vec![],
        );
        state.apply_partials(
            "seg-1",
            vec![RawPartialWord {
                channel: 0,
                start_ms: 2_100,
                end_ms: 2_300,
                text: "trailing".into(),
            }],
        );
        state.pause_segment();
        assert_eq!(state.snapshot().status, LiveStatus::Paused);
        assert!(state.snapshot().partials.is_empty());

        // Stale events from paused segment must be ignored.
        assert!(state
            .apply_segment_delta(
                "seg-1",
                vec![synthetic_upsert("u2", 0, 3_000, 3_500, "stale")],
                vec![],
            )
            .is_none());

        // Second segment uses same upstream id "u1" — namespacing keeps both and offsets timestamps.
        state.resume_segment(
            "seg-2".into(),
            60_000,
            LiveDriver::Anarlog,
            Some("Whisper Tiny".into()),
            LiveStatus::Starting,
            None,
        );
        assert!(state
            .apply_segment_delta(
                "seg-2",
                vec![synthetic_upsert("u1", 1, 1_200, 2_400, "Second part")],
                vec![],
            )
            .is_some());

        let snap = state.snapshot();
        assert_eq!(snap.segments.len(), 2);
        assert_eq!(snap.segments[0].id, "seg-1:u1");
        assert_eq!(snap.segments[0].start_ms, 1_000);
        assert_eq!(snap.segments[1].id, "seg-2:u1");
        assert_eq!(snap.segments[1].start_ms, 61_200);
        assert_eq!(snap.segments[1].end_ms, 62_400);
        assert_eq!((snap.segments[0].take, snap.segments[1].take), (0, 1));
        state.apply_partials(
            "seg-2",
            vec![RawPartialWord {
                channel: 1,
                start_ms: 2_400,
                end_ms: 2_600,
                text: "more".into(),
            }],
        );
        assert_eq!(state.snapshot().partials[0].take, 1);
    }

    #[test]
    fn partials_group_by_channel_and_clear_on_empty_or_finish() {
        let mut state = LiveTranscriptState::default();
        state.begin_recording(
            "note-1".into(),
            "seg-1".into(),
            LiveDriver::Anarlog,
            None,
            LiveStatus::Starting,
            None,
        );

        assert!(state
            .apply_partials(
                "seg-1",
                vec![
                    RawPartialWord {
                        channel: 1,
                        start_ms: 1_000,
                        end_ms: 1_200,
                        text: " Hey ".into(),
                    },
                    RawPartialWord {
                        channel: 0,
                        start_ms: 1_500,
                        end_ms: 1_700,
                        text: "one".into(),
                    },
                    RawPartialWord {
                        channel: 1,
                        start_ms: 1_250,
                        end_ms: 1_450,
                        text: "there".into(),
                    },
                    RawPartialWord {
                        channel: 0,
                        start_ms: 1_750,
                        end_ms: 1_900,
                        text: "   ".into(),
                    },
                ],
            )
            .is_some());

        let snap = state.snapshot();
        assert_eq!(snap.status, LiveStatus::Live);
        assert_eq!(snap.partials.len(), 2);
        assert_eq!(snap.partials[0].channel, LiveChannel::Remote);
        assert_eq!(snap.partials[0].text, "Hey there");
        assert_eq!(snap.partials[0].start_ms, 1_000);
        assert_eq!(snap.partials[0].end_ms, 1_450);
        assert_eq!(snap.partials[1].channel, LiveChannel::Mic);
        assert_eq!(snap.partials[1].text, "one");

        assert!(state.apply_partials("seg-1", vec![]).is_some());
        assert!(state.snapshot().partials.is_empty());

        state.apply_partials(
            "seg-1",
            vec![RawPartialWord {
                channel: 0,
                start_ms: 2_000,
                end_ms: 2_100,
                text: "active".into(),
            }],
        );
        state.finish_recording();
        let snap = state.snapshot();
        assert_eq!(snap.status, LiveStatus::Stopped);
        assert!(snap.partials.is_empty());
    }

    #[test]
    fn lifecycle_started_and_clear_update_status() {
        let mut state = LiveTranscriptState::default();
        state.begin_recording(
            "note-1".into(),
            "seg-1".into(),
            LiveDriver::Anarlog,
            Some("Apple Speech".into()),
            LiveStatus::Starting,
            None,
        );

        assert!(state
            .apply_lifecycle_started("other-seg", true, true, None)
            .is_none());
        assert!(state
            .apply_lifecycle_started(
                "seg-1",
                true,
                false,
                Some("Live transcription paused.".into()),
            )
            .is_some());
        let snap = state.snapshot();
        assert_eq!(snap.status, LiveStatus::Degraded);
        assert_eq!(snap.reason.as_deref(), Some("Live transcription paused."));

        assert!(state
            .apply_lifecycle_started("seg-1", true, true, None)
            .is_some());
        let snap = state.snapshot();
        assert_eq!(snap.status, LiveStatus::Live);
        assert_eq!(snap.reason, None);
        let prev_seq = snap.seq;

        let cleared = state.clear();
        let snap = state.snapshot();
        assert!(snap.seq > prev_seq);
        assert_eq!(
            snap,
            LiveTranscriptSnapshot {
                seq: snap.seq,
                ..LiveTranscriptSnapshot::default()
            }
        );
        assert_eq!(cleared, LiveTranscriptEvent::Snapshot(snap));
    }

    #[test]
    fn partial_words_in_segment_delta_do_not_duplicate_active_partials() {
        let mut state = LiveTranscriptState::default();
        state.begin_recording(
            "note-1".into(),
            "seg-1".into(),
            LiveDriver::Anarlog,
            Some("Apple Speech".into()),
            LiveStatus::Starting,
            None,
        );

        // 1) All-partial segment must not appear in segments; partials own active speech.
        let partials_ev = state
            .apply_partials(
                "seg-1",
                vec![RawPartialWord {
                    channel: 0,
                    start_ms: 100,
                    end_ms: 400,
                    text: "hello".into(),
                }],
            )
            .expect("partials should emit");
        assert!(matches!(partials_ev, LiveTranscriptEvent::Partials { .. }));

        assert!(state
            .apply_segment_delta(
                "seg-1",
                vec![RawSegmentUpsert {
                    id: "0:none:none:start:100:end:400".into(),
                    channel: 0,
                    start_ms: 100,
                    end_ms: 400,
                    text: "hello".into(),
                    words: vec![RawSegmentWord {
                        id: None,
                        text: "hello".into(),
                        start_ms: 100,
                        end_ms: 400,
                        is_final: false,
                    }],
                }],
                vec![],
            )
            .is_none());
        let snap = state.snapshot();
        assert!(snap.segments.is_empty());
        assert_eq!(snap.partials.len(), 1);
        assert_eq!(snap.partials[0].text, "hello");

        // 2) Mixed final + partial words: segment contains ONLY finalized words & bounds.
        let seg_ev = state
            .apply_segment_delta(
                "seg-1",
                vec![RawSegmentUpsert {
                    id: "0:none:none:f1:end:900".into(),
                    channel: 0,
                    start_ms: 100,
                    end_ms: 900,
                    text: "Hello world".into(),
                    words: vec![
                        RawSegmentWord {
                            id: Some("f1".into()),
                            text: "Hello".into(),
                            start_ms: 100,
                            end_ms: 450,
                            is_final: true,
                        },
                        RawSegmentWord {
                            id: None,
                            text: " world".into(),
                            start_ms: 500,
                            end_ms: 900,
                            is_final: false,
                        },
                    ],
                }],
                vec!["0:none:none:start:100:end:400".into()],
            )
            .expect("finalized word should emit segment delta");
        assert!(matches!(seg_ev, LiveTranscriptEvent::SegmentDelta { .. }));
        state.apply_partials(
            "seg-1",
            vec![RawPartialWord {
                channel: 0,
                start_ms: 500,
                end_ms: 900,
                text: "world".into(),
            }],
        );
        let snap = state.snapshot();
        assert_eq!(snap.segments.len(), 1);
        let stable_id = snap.segments[0].id.clone();
        assert_eq!(snap.segments[0].text, "Hello");
        assert_eq!(snap.segments[0].start_ms, 100);
        assert_eq!(snap.segments[0].end_ms, 450);
        assert_eq!(snap.partials.len(), 1);
        assert_eq!(snap.partials[0].text, "world");

        // 3) Partial-only churn rewrites upstream segment id without touching finalized words -> no-op.
        assert!(state
            .apply_segment_delta(
                "seg-1",
                vec![RawSegmentUpsert {
                    id: "0:none:none:f1:end:1200".into(),
                    channel: 0,
                    start_ms: 100,
                    end_ms: 1200,
                    text: "Hello world now".into(),
                    words: vec![
                        RawSegmentWord {
                            id: Some("f1".into()),
                            text: "Hello".into(),
                            start_ms: 100,
                            end_ms: 450,
                            is_final: true,
                        },
                        RawSegmentWord {
                            id: None,
                            text: " world".into(),
                            start_ms: 500,
                            end_ms: 850,
                            is_final: false,
                        },
                        RawSegmentWord {
                            id: None,
                            text: " now".into(),
                            start_ms: 900,
                            end_ms: 1200,
                            is_final: false,
                        },
                    ],
                }],
                vec!["0:none:none:f1:end:900".into()],
            )
            .is_none());
        assert_eq!(state.snapshot().segments[0].id, stable_id);

        // 4) Finalizing the partial word updates the same segment in place and clears partials.
        let clear_partials = state
            .apply_partials("seg-1", vec![])
            .expect("clearing partials emits");
        assert!(matches!(
            clear_partials,
            LiveTranscriptEvent::Partials { partials, .. } if partials.is_empty()
        ));
        let promoted = state
            .apply_segment_delta(
                "seg-1",
                vec![RawSegmentUpsert {
                    id: "0:none:none:f1:f2".into(),
                    channel: 0,
                    start_ms: 100,
                    end_ms: 950,
                    text: "Hello world,".into(),
                    words: vec![
                        RawSegmentWord {
                            id: Some("f1".into()),
                            text: "Hello".into(),
                            start_ms: 100,
                            end_ms: 450,
                            is_final: true,
                        },
                        RawSegmentWord {
                            id: Some("f2".into()),
                            text: " world,".into(),
                            start_ms: 500,
                            end_ms: 950,
                            is_final: true,
                        },
                    ],
                }],
                vec!["0:none:none:f1:end:1200".into()],
            )
            .expect("promotion emits SegmentDelta");
        match promoted {
            LiveTranscriptEvent::SegmentDelta {
                upserts,
                removed_ids,
                ..
            } => {
                assert_eq!(upserts.len(), 1);
                assert_eq!(upserts[0].id, stable_id);
                assert_eq!(upserts[0].text, "Hello world,");
                assert_eq!(upserts[0].end_ms, 950);
                assert!(removed_ids.is_empty());
            }
            other => panic!("expected SegmentDelta, got {other:?}"),
        }

        // 5) Replacing an upstream segment with a different first finalized word removes old id.
        let replaced = state
            .apply_segment_delta(
                "seg-1",
                vec![RawSegmentUpsert {
                    id: "0:none:none:f3:f3".into(),
                    channel: 0,
                    start_ms: 1_000,
                    end_ms: 1_400,
                    text: "Next".into(),
                    words: vec![RawSegmentWord {
                        id: Some("f3".into()),
                        text: "Next".into(),
                        start_ms: 1_000,
                        end_ms: 1_400,
                        is_final: true,
                    }],
                }],
                vec!["0:none:none:f1:f2".into()],
            )
            .expect("replacement emits SegmentDelta");
        match replaced {
            LiveTranscriptEvent::SegmentDelta {
                upserts,
                removed_ids,
                ..
            } => {
                assert_eq!(removed_ids, vec![stable_id]);
                assert_eq!(upserts.len(), 1);
                assert_eq!(upserts[0].text, "Next");
            }
            other => panic!("expected SegmentDelta, got {other:?}"),
        }
    }

    #[test]
    fn a_split_reaches_the_page_with_its_live_words_in_one_event() {
        let mut state = LiveTranscriptState::default();
        state.begin_recording(
            "note-1".into(),
            "seg-1".into(),
            LiveDriver::Tstt,
            Some("Cohere Transcribe 2.0 Nano".into()),
            LiveStatus::Live,
            None,
        );
        let live = |start_ms, end_ms, text: &str| RawPartialWord {
            channel: 0,
            start_ms,
            end_ms,
            text: text.into(),
        };
        state.apply_partials("seg-1", vec![live(0, 15_800, "the main reason why I think")]);

        let piece = synthetic_upsert("a", 0, 0, 15_000, "The main reason why");
        let event = state
            .apply_split("seg-1", piece.clone(), vec![live(15_000, 15_800, "I think")])
            .expect("one event");
        let LiveTranscriptEvent::Snapshot(page) = event else {
            panic!("finished and live words come together: {event:?}");
        };
        assert_eq!(page.segments.len(), 1);
        assert_eq!(page.segments[0].text, "The main reason why");
        assert_eq!(page.partials.len(), 1);
        assert_eq!(page.partials[0].text, "I think");
        assert_eq!(page.partials[0].start_ms, page.segments[0].end_ms);
        assert_eq!(page, state.snapshot());

        // Nothing new, or another segment: no event.
        assert!(state
            .apply_split("seg-1", piece.clone(), vec![live(15_000, 15_800, "I think")])
            .is_none());
        assert!(state.apply_split("seg-0", piece, vec![]).is_none());
    }

    #[test]
    fn delta_and_partial_events_omit_unchanged_segments() {
        let mut state = LiveTranscriptState::default();
        let begin_ev = state.begin_recording(
            "note-1".into(),
            "seg-1".into(),
            LiveDriver::Anarlog,
            Some("Apple Speech".into()),
            LiveStatus::Starting,
            None,
        );
        let begin_json = serde_json::to_value(&begin_ev).unwrap();
        assert_eq!(begin_json["kind"], "snapshot");
        assert_eq!(begin_json["seq"], 1);

        state.apply_segment_delta(
            "seg-1",
            vec![synthetic_upsert("a", 0, 100, 400, "First")],
            vec![],
        );

        let partial_ev = state
            .apply_partials(
                "seg-1",
                vec![RawPartialWord {
                    channel: 0,
                    start_ms: 500,
                    end_ms: 800,
                    text: "draft".into(),
                }],
            )
            .expect("partial event");
        let partial_json = serde_json::to_value(&partial_ev).unwrap();
        assert_eq!(partial_json["kind"], "partials");
        assert!(partial_json.get("segments").is_none());
        assert_eq!(partial_json["partials"][0]["text"], "draft");

        let second_ev = state
            .apply_segment_delta(
                "seg-1",
                vec![synthetic_upsert("b", 1, 900, 1_300, "Second")],
                vec![],
            )
            .expect("second segment delta");
        let second_json = serde_json::to_value(&second_ev).unwrap();
        assert_eq!(second_json["kind"], "segmentDelta");
        assert_eq!(second_json["recordingId"], "note-1");
        assert_eq!(second_json["upserts"].as_array().unwrap().len(), 1);
        assert_eq!(second_json["upserts"][0]["id"], "seg-1:b");
        assert!(second_json["removedIds"].as_array().unwrap().is_empty());
    }

    #[test]
    fn start_and_resume_claim_busy_lock_before_resolving_live_capture() {
        let engine = include_str!("recorder/engine.rs");
        let start_body = engine
            .split("pub async fn recorder_start(")
            .nth(1)
            .and_then(|s| s.split("#[tauri::command]").next())
            .expect("recorder_start body");
        let start_claim = start_body
            .find("claim_start(")
            .expect("claim_start in recorder_start");
        let start_resolve = start_body
            .find("resolve_live_capture(")
            .expect("resolve_live_capture in recorder_start");
        assert!(start_claim < start_resolve);

        let resume_body = engine
            .split("pub async fn recorder_resume(")
            .nth(1)
            .and_then(|s| s.split("#[tauri::command]").next())
            .expect("recorder_resume body");
        let resume_claim = resume_body
            .find("claim_resume(")
            .expect("claim_resume in recorder_resume");
        let resume_resolve = resume_body
            .find("resolve_live_capture(")
            .expect("resolve_live_capture in recorder_resume");
        assert!(resume_claim < resume_resolve);
    }

    #[test]
    fn finalized_words_split_on_pause_gap_and_clean_up_on_update_or_removal() {
        let mut state = LiveTranscriptState::default();
        state.begin_recording(
            "note-1".into(),
            "seg-1".into(),
            LiveDriver::Anarlog,
            Some("Apple Speech".into()),
            LiveStatus::Starting,
            None,
        );

        // 899 ms gap stays on one line.
        let ev = state
            .apply_segment_delta(
                "seg-1",
                vec![RawSegmentUpsert {
                    id: "u-short".into(),
                    channel: 0,
                    start_ms: 100,
                    end_ms: 2_000,
                    text: "Still together".into(),
                    words: vec![
                        RawSegmentWord {
                            id: Some("w1".into()),
                            text: "Still".into(),
                            start_ms: 100,
                            end_ms: 400,
                            is_final: true,
                        },
                        RawSegmentWord {
                            id: Some("w2".into()),
                            text: " together".into(),
                            start_ms: 1_299,
                            end_ms: 2_000,
                            is_final: true,
                        },
                    ],
                }],
                vec![],
            )
            .expect("should emit single merged segment");
        match ev {
            LiveTranscriptEvent::SegmentDelta { upserts, .. } => {
                assert_eq!(upserts.len(), 1);
                assert_eq!(upserts[0].id, "seg-1:0:w:w1");
                assert_eq!(upserts[0].text, "Still together");
            }
            other => panic!("expected SegmentDelta, got {other:?}"),
        }

        // 900 ms gap splits into separate lines with deterministic IDs.
        let split_ev = state
            .apply_segment_delta(
                "seg-1",
                vec![RawSegmentUpsert {
                    id: "u-split".into(),
                    channel: 1,
                    start_ms: 3_000,
                    end_ms: 7_000,
                    text: "First line Second line Third line".into(),
                    words: vec![
                        RawSegmentWord {
                            id: Some("a1".into()),
                            text: "First".into(),
                            start_ms: 3_000,
                            end_ms: 3_300,
                            is_final: true,
                        },
                        RawSegmentWord {
                            id: Some("a2".into()),
                            text: " line".into(),
                            start_ms: 3_350,
                            end_ms: 3_700,
                            is_final: true,
                        },
                        RawSegmentWord {
                            id: Some("b1".into()),
                            text: "Second".into(),
                            start_ms: 4_600,
                            end_ms: 4_900,
                            is_final: true,
                        },
                        RawSegmentWord {
                            id: None,
                            text: "Third".into(),
                            start_ms: 6_200,
                            end_ms: 6_600,
                            is_final: true,
                        },
                    ],
                }],
                vec![],
            )
            .expect("should split into three segments");
        match split_ev {
            LiveTranscriptEvent::SegmentDelta { upserts, .. } => {
                assert_eq!(upserts.len(), 3);
                assert_eq!(upserts[0].id, "seg-1:1:w:a1");
                assert_eq!(upserts[0].text, "First line");
                assert_eq!(upserts[1].id, "seg-1:1:w:b1");
                assert_eq!(upserts[1].text, "Second");
                assert_eq!(upserts[2].id, "seg-1:1:s:6200");
                assert_eq!(upserts[2].text, "Third");
            }
            other => panic!("expected SegmentDelta, got {other:?}"),
        }

        // Updating upstream upsert so the third line disappears removes only the orphaned line.
        let update_ev = state
            .apply_segment_delta(
                "seg-1",
                vec![RawSegmentUpsert {
                    id: "u-split".into(),
                    channel: 1,
                    start_ms: 3_000,
                    end_ms: 5_100,
                    text: "First line Second updated".into(),
                    words: vec![
                        RawSegmentWord {
                            id: Some("a1".into()),
                            text: "First".into(),
                            start_ms: 3_000,
                            end_ms: 3_300,
                            is_final: true,
                        },
                        RawSegmentWord {
                            id: Some("a2".into()),
                            text: " line".into(),
                            start_ms: 3_350,
                            end_ms: 3_700,
                            is_final: true,
                        },
                        RawSegmentWord {
                            id: Some("b1".into()),
                            text: "Second".into(),
                            start_ms: 4_600,
                            end_ms: 4_900,
                            is_final: true,
                        },
                        RawSegmentWord {
                            id: Some("b2".into()),
                            text: " updated".into(),
                            start_ms: 4_950,
                            end_ms: 5_100,
                            is_final: true,
                        },
                    ],
                }],
                vec![],
            )
            .expect("should update b1 and remove orphaned s:6200");
        match update_ev {
            LiveTranscriptEvent::SegmentDelta {
                upserts,
                removed_ids,
                ..
            } => {
                assert_eq!(upserts.len(), 1);
                assert_eq!(upserts[0].id, "seg-1:1:w:b1");
                assert_eq!(upserts[0].text, "Second updated");
                assert_eq!(removed_ids, vec!["seg-1:1:s:6200"]);
            }
            other => panic!("expected SegmentDelta, got {other:?}"),
        }

        // Removing the upstream id removes all remaining split segments cleanly.
        let remove_ev = state
            .apply_segment_delta("seg-1", vec![], vec!["u-split".into()])
            .expect("removal should drop both split lines");
        match remove_ev {
            LiveTranscriptEvent::SegmentDelta { removed_ids, .. } => {
                let mut sorted = removed_ids;
                sorted.sort();
                assert_eq!(sorted, vec!["seg-1:1:w:a1", "seg-1:1:w:b1"]);
            }
            other => panic!("expected SegmentDelta, got {other:?}"),
        }
        assert_eq!(state.snapshot().segments.len(), 1);
    }

    #[test]
    fn tstt_driver_ignores_anarlog_batch_lifecycle_and_supports_mark_helpers() {
        let mut state = LiveTranscriptState::default();
        state.begin_recording(
            "note-1".into(),
            "seg-1".into(),
            LiveDriver::Tstt,
            Some("Cohere Transcribe 2.0 Nano".into()),
            LiveStatus::Starting,
            None,
        );

        // Anarlog runs in Batch mode and reports live_active=false; must be ignored.
        assert!(state
            .apply_lifecycle_started("seg-1", false, false, Some("batch".into()))
            .is_none());
        assert_eq!(state.snapshot().status, LiveStatus::Starting);
        assert_eq!(state.snapshot().reason, None);

        // mark_tstt_live ignores wrong session and transitions matching session to Live.
        assert!(state.mark_tstt_live("other-seg").is_none());
        assert!(state.mark_tstt_live("seg-1").is_some());
        assert_eq!(state.snapshot().status, LiveStatus::Live);
        assert!(state.mark_tstt_live("seg-1").is_none());

        // Still ignores anarlog lifecycle while Live.
        assert!(state
            .apply_lifecycle_started("seg-1", false, false, None)
            .is_none());
        assert_eq!(state.snapshot().status, LiveStatus::Live);

        // Active partial clears when degraded.
        state.apply_partials(
            "seg-1",
            vec![RawPartialWord {
                channel: 0,
                start_ms: 100,
                end_ms: 400,
                text: "draft".into(),
            }],
        );
        assert!(state
            .mark_tstt_degraded("seg-1", "Live transcript could not start.".into())
            .is_some());
        let snap = state.snapshot();
        assert_eq!(snap.status, LiveStatus::Degraded);
        assert_eq!(
            snap.reason.as_deref(),
            Some("Live transcript could not start.")
        );
        assert!(snap.partials.is_empty());

        // Pause resets driver to None.
        state.pause_segment();
        assert_eq!(state.driver(), LiveDriver::None);
        assert!(state.mark_tstt_live("seg-1").is_none());
    }

    #[test]
    fn choose_live_backend_prioritizes_tstt_over_apple_speech() {
        // 1. Selected nano or parakeet when downloaded wins.
        let selected_parakeet = LiveModelAvailability {
            selected_model: Some(LIVE_PARAKEET_110M_MODEL_ID.into()),
            tstt_supported: true,
            downloaded_tstt_models: vec![
                LIVE_COHERE_NANO_MODEL_ID.into(),
                LIVE_PARAKEET_110M_MODEL_ID.into(),
            ],
            apple_speech_ready: true,
            apple_speech_supported: true,
        };
        assert_eq!(
            choose_live_backend(&selected_parakeet),
            LiveBackendChoice::Tstt {
                model_id: LIVE_PARAKEET_110M_MODEL_ID.into(),
                gentle_partials: false,
            }
        );

        // 2. Otherwise nano beats parakeet, 2B, and Apple Speech.
        let all_downloaded = LiveModelAvailability {
            selected_model: Some(LIVE_COHERE_2B_MODEL_ID.into()),
            tstt_supported: true,
            downloaded_tstt_models: vec![
                LIVE_COHERE_2B_MODEL_ID.into(),
                LIVE_COHERE_NANO_MODEL_ID.into(),
                LIVE_PARAKEET_110M_MODEL_ID.into(),
            ],
            apple_speech_ready: true,
            apple_speech_supported: true,
        };
        assert_eq!(
            choose_live_backend(&all_downloaded),
            LiveBackendChoice::Tstt {
                model_id: LIVE_COHERE_NANO_MODEL_ID.into(),
                gentle_partials: false,
            }
        );

        // 3. Parakeet beats 2B and Apple Speech when Nano is absent.
        let parakeet_and_2b = LiveModelAvailability {
            selected_model: None,
            tstt_supported: true,
            downloaded_tstt_models: vec![
                LIVE_COHERE_2B_MODEL_ID.into(),
                LIVE_PARAKEET_110M_MODEL_ID.into(),
            ],
            apple_speech_ready: true,
            apple_speech_supported: true,
        };
        assert_eq!(
            choose_live_backend(&parakeet_and_2b),
            LiveBackendChoice::Tstt {
                model_id: LIVE_PARAKEET_110M_MODEL_ID.into(),
                gentle_partials: false,
            }
        );

        // 4. 2B beats Apple Speech and enables gentle partials.
        let only_2b = LiveModelAvailability {
            selected_model: None,
            tstt_supported: true,
            downloaded_tstt_models: vec![LIVE_COHERE_2B_MODEL_ID.into()],
            apple_speech_ready: true,
            apple_speech_supported: true,
        };
        assert_eq!(
            choose_live_backend(&only_2b),
            LiveBackendChoice::Tstt {
                model_id: LIVE_COHERE_2B_MODEL_ID.into(),
                gentle_partials: true,
            }
        );

        // 5. Apple Speech is used only when no tstt model is downloaded.
        let only_apple = LiveModelAvailability {
            selected_model: Some(LIVE_APPLE_SPEECH_MODEL_ID.into()),
            tstt_supported: true,
            downloaded_tstt_models: vec![],
            apple_speech_ready: true,
            apple_speech_supported: true,
        };
        assert_eq!(
            choose_live_backend(&only_apple),
            LiveBackendChoice::AppleSpeech
        );

        // 6. Nothing downloaded: guide to the download only when this device can run a model.
        for (tstt_supported, apple_speech_supported, reason) in [
            (true, false, LIVE_UNAVAILABLE_DOWNLOAD_REASON),
            (false, true, LIVE_UNAVAILABLE_DOWNLOAD_REASON),
            (false, false, LIVE_UNAVAILABLE_REASON),
        ] {
            let nothing_ready = LiveModelAvailability {
                tstt_supported,
                apple_speech_supported,
                ..LiveModelAvailability::default()
            };
            assert_eq!(
                choose_live_backend(&nothing_ready),
                LiveBackendChoice::Unavailable {
                    reason: reason.into(),
                }
            );
        }
    }

    #[test]
    fn live_transcript_ends_before_the_recorder_is_free_again() {
        let engine = include_str!("recorder/engine.rs");
        for (name, end, flush) in [
            ("recorder_stop", "finish_recording", true),
            ("recorder_stop_durable", "finish_recording", true),
            ("recorder_discard_durable", "clear", false),
        ] {
            let body = engine
                .split(&format!("pub async fn {name}("))
                .nth(1)
                .and_then(|s| s.split("#[tauri::command]").next())
                .unwrap_or_else(|| panic!("{name} body"));
            let at = |needle: &str| {
                body.find(needle)
                    .unwrap_or_else(|| panic!("{needle} in {name}"))
            };
            let worker = at(&format!("tstt_live::finish_recording(&app, {flush})"));
            let transcript = at(&format!("live_transcript::{end}(&app)"));
            let free = body.rfind("state.busy = false;").expect("busy is cleared");
            assert!(worker < transcript && transcript < free, "{name}");
        }
    }
}
