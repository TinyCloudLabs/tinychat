//! Live transcript state shared across recording segments.
//!
//! Kept free of `anarlog` dependencies so `cargo test --lib --no-default-features --locked`
//! exercises all state transitions on Linux CI as well as macOS.
#![cfg_attr(not(feature = "transcription"), allow(dead_code))]

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};

pub const LIVE_TRANSCRIPT_EVENT: &str = "exo://recorder-live-transcript";
const MAX_SEGMENTS: usize = 2000;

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
    pub channel: LiveChannel,
    pub start_ms: u64,
    pub end_ms: u64,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LivePartial {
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

/// Keeps Whisper running only when the user's post-stop engine is the same Whisper model.
pub fn should_stop_live_whisper_on_finish(
    selected_post_stop_model: Option<&str>,
    live_whisper_model: &str,
) -> bool {
    selected_post_stop_model != Some(live_whisper_model)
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

fn resolve_segment_from_upsert(
    session_id: &str,
    segment_offset_ms: u64,
    upsert: &RawSegmentUpsert,
) -> Option<LiveSegment> {
    let channel = LiveChannel::from_raw(upsert.channel);
    if !upsert.words.is_empty() {
        let final_words: Vec<&RawSegmentWord> = upsert
            .words
            .iter()
            .filter(|w| w.is_final && !w.text.trim().is_empty())
            .collect();
        let text = join_finalized_words(final_words.iter().map(|w| w.text.as_str()));
        if text.is_empty() {
            return None;
        }
        let raw_start = final_words
            .iter()
            .map(|w| u64::try_from(w.start_ms.max(0)).unwrap_or(0))
            .min()
            .unwrap_or(0);
        let raw_end = final_words
            .iter()
            .map(|w| u64::try_from(w.end_ms.max(0)).unwrap_or(0))
            .max()
            .unwrap_or(raw_start)
            .max(raw_start);
        let live_id = match final_words
            .first()
            .and_then(|w| w.id.as_deref())
            .map(str::trim)
            .filter(|id| !id.is_empty())
        {
            Some(word_id) => format!("{session_id}:{}:w:{word_id}", channel.sort_rank()),
            None => format!("{session_id}:{}:s:{raw_start}", channel.sort_rank()),
        };
        return Some(LiveSegment {
            id: live_id,
            channel,
            start_ms: segment_offset_ms.saturating_add(raw_start),
            end_ms: segment_offset_ms.saturating_add(raw_end),
            text,
        });
    }

    let text = upsert.text.trim().to_string();
    if text.is_empty() {
        return None;
    }
    let raw_start = u64::try_from(upsert.start_ms.max(0)).unwrap_or(0);
    let raw_end = u64::try_from(upsert.end_ms.max(0))
        .unwrap_or(0)
        .max(raw_start);
    Some(LiveSegment {
        id: format!("{session_id}:{}", upsert.id),
        channel,
        start_ms: segment_offset_ms.saturating_add(raw_start),
        end_ms: segment_offset_ms.saturating_add(raw_end),
        text,
    })
}

#[derive(Debug, Default)]
pub struct LiveTranscriptState {
    seq: u64,
    recording_id: Option<String>,
    active_segment_id: Option<String>,
    segment_offset_ms: u64,
    status: LiveStatus,
    provider: Option<String>,
    reason: Option<String>,
    segments: Vec<LiveSegment>,
    partials: Vec<LivePartial>,
    upstream_to_live_id: HashMap<String, String>,
}

impl LiveTranscriptState {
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
        provider: Option<String>,
        status: LiveStatus,
        reason: Option<String>,
    ) -> LiveTranscriptEvent {
        self.next_seq();
        self.recording_id = Some(recording_id);
        self.active_segment_id = Some(segment_id);
        self.segment_offset_ms = 0;
        self.status = status;
        self.provider = provider;
        self.reason = reason;
        self.segments.clear();
        self.partials.clear();
        self.upstream_to_live_id.clear();
        LiveTranscriptEvent::Snapshot(self.snapshot())
    }

    pub fn resume_segment(
        &mut self,
        segment_id: String,
        offset_ms: u64,
        provider: Option<String>,
        status: LiveStatus,
        reason: Option<String>,
    ) -> LiveTranscriptEvent {
        self.next_seq();
        self.active_segment_id = Some(segment_id);
        self.segment_offset_ms = offset_ms;
        self.status = status;
        self.provider = provider;
        self.reason = reason;
        self.partials.clear();
        self.upstream_to_live_id.clear();
        LiveTranscriptEvent::Snapshot(self.snapshot())
    }

    pub fn pause_segment(&mut self) -> LiveTranscriptEvent {
        self.next_seq();
        self.active_segment_id = None;
        self.partials.clear();
        self.upstream_to_live_id.clear();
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
        self.partials.clear();
        self.upstream_to_live_id.clear();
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

    pub fn apply_lifecycle_started(
        &mut self,
        session_id: &str,
        requested_live: bool,
        live_active: bool,
        degraded: Option<String>,
    ) -> Option<LiveTranscriptEvent> {
        if self.active_segment_id.as_deref() != Some(session_id) {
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
            if let Some(old_live_id) = self.upstream_to_live_id.remove(&removed_id) {
                orphaned_candidates.push(old_live_id);
            } else {
                let namespaced = format!("{session_id}:{removed_id}");
                if self.segments.iter().any(|seg| seg.id == namespaced) {
                    orphaned_candidates.push(namespaced);
                }
            }
        }

        for upsert in upserts {
            if let Some(seg) =
                resolve_segment_from_upsert(session_id, self.segment_offset_ms, &upsert)
            {
                promoted = true;
                let live_id = seg.id.clone();
                if let Some(prev_live_id) =
                    self.upstream_to_live_id.insert(upsert.id, live_id.clone())
                {
                    if prev_live_id != live_id {
                        orphaned_candidates.push(prev_live_id);
                    }
                }
                if let Some(existing) = self.segments.iter_mut().find(|item| item.id == live_id) {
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
            } else if let Some(old_live_id) = self.upstream_to_live_id.remove(&upsert.id) {
                orphaned_candidates.push(old_live_id);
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
                if !self.upstream_to_live_id.values().any(|id| id == &candidate) {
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
                self.upstream_to_live_id
                    .retain(|_, live_id| !drained_ids.contains(live_id));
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
    }

    #[test]
    fn partials_group_by_channel_and_clear_on_empty_or_finish() {
        let mut state = LiveTranscriptState::default();
        state.begin_recording(
            "note-1".into(),
            "seg-1".into(),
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
    fn stop_live_whisper_policy_keeps_only_matching_whisper_model() {
        assert!(!should_stop_live_whisper_on_finish(
            Some("QuantizedTinyEn"),
            "QuantizedTinyEn"
        ));
        assert!(should_stop_live_whisper_on_finish(
            Some("QuantizedBaseEn"),
            "QuantizedTinyEn"
        ));
        assert!(should_stop_live_whisper_on_finish(
            Some("apple-speech"),
            "QuantizedTinyEn"
        ));
        assert!(should_stop_live_whisper_on_finish(
            Some("soniqo-parakeet-batch"),
            "QuantizedTinyEn"
        ));
        assert!(should_stop_live_whisper_on_finish(
            Some("cohere-transcribe-2.0-nano"),
            "QuantizedTinyEn"
        ));
        assert!(should_stop_live_whisper_on_finish(
            Some("cohere-transcribe-2.0"),
            "QuantizedTinyEn"
        ));
        assert!(should_stop_live_whisper_on_finish(None, "QuantizedTinyEn"));
    }

    #[test]
    fn delta_and_partial_events_omit_unchanged_segments() {
        let mut state = LiveTranscriptState::default();
        let begin_ev = state.begin_recording(
            "note-1".into(),
            "seg-1".into(),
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
}
