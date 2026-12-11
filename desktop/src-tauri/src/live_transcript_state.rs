//! Live transcript state shared across recording segments.
//!
//! Kept free of `anarlog` dependencies so `cargo test --lib --no-default-features --locked`
//! exercises all state transitions on Linux CI as well as macOS.
#![cfg_attr(not(feature = "transcription"), allow(dead_code))]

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
    pub recording_id: Option<String>,
    pub status: LiveStatus,
    pub provider: Option<String>,
    pub reason: Option<String>,
    pub segments: Vec<LiveSegment>,
    pub partials: Vec<LivePartial>,
}

#[derive(Debug, Clone)]
pub struct RawSegmentUpsert {
    pub id: String,
    pub channel: i32,
    pub start_ms: i64,
    pub end_ms: i64,
    pub text: String,
}

#[derive(Debug, Clone)]
pub struct RawPartialWord {
    pub channel: i32,
    pub start_ms: i64,
    pub end_ms: i64,
    pub text: String,
}

#[derive(Debug, Default)]
pub struct LiveTranscriptState {
    recording_id: Option<String>,
    active_segment_id: Option<String>,
    segment_offset_ms: u64,
    status: LiveStatus,
    provider: Option<String>,
    reason: Option<String>,
    segments: Vec<LiveSegment>,
    partials: Vec<LivePartial>,
}

impl LiveTranscriptState {
    pub fn begin_recording(
        &mut self,
        recording_id: String,
        segment_id: String,
        provider: Option<String>,
        status: LiveStatus,
        reason: Option<String>,
    ) {
        self.recording_id = Some(recording_id);
        self.active_segment_id = Some(segment_id);
        self.segment_offset_ms = 0;
        self.status = status;
        self.provider = provider;
        self.reason = reason;
        self.segments.clear();
        self.partials.clear();
    }

    pub fn resume_segment(
        &mut self,
        segment_id: String,
        offset_ms: u64,
        provider: Option<String>,
        status: LiveStatus,
        reason: Option<String>,
    ) {
        self.active_segment_id = Some(segment_id);
        self.segment_offset_ms = offset_ms;
        self.status = status;
        self.provider = provider;
        self.reason = reason;
        self.partials.clear();
    }

    pub fn pause_segment(&mut self) {
        self.active_segment_id = None;
        self.partials.clear();
        if matches!(
            self.status,
            LiveStatus::Starting | LiveStatus::Live | LiveStatus::Degraded
        ) {
            self.status = LiveStatus::Paused;
        }
    }

    pub fn finish_recording(&mut self) {
        self.active_segment_id = None;
        self.partials.clear();
        self.status = LiveStatus::Stopped;
    }

    pub fn clear(&mut self) {
        *self = Self::default();
    }

    pub fn apply_lifecycle_started(
        &mut self,
        session_id: &str,
        requested_live: bool,
        live_active: bool,
        degraded: Option<String>,
    ) -> bool {
        if self.active_segment_id.as_deref() != Some(session_id) {
            return false;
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

        self.status != prev_status || self.reason != prev_reason
    }

    pub fn apply_segment_delta(
        &mut self,
        session_id: &str,
        upserts: Vec<RawSegmentUpsert>,
        removed_ids: Vec<String>,
    ) -> bool {
        if self.active_segment_id.as_deref() != Some(session_id) {
            return false;
        }
        let prev_segments = self.segments.clone();
        let prev_status = self.status;
        let prev_reason = self.reason.clone();

        if !removed_ids.is_empty() {
            let namespaced_removed: Vec<String> = removed_ids
                .into_iter()
                .map(|id| format!("{session_id}:{id}"))
                .collect();
            self.segments
                .retain(|seg| !namespaced_removed.contains(&seg.id));
        }

        let mut promoted = false;
        for upsert in upserts {
            let namespaced_id = format!("{session_id}:{}", upsert.id);
            let text = upsert.text.trim().to_string();
            if text.is_empty() {
                self.segments.retain(|seg| seg.id != namespaced_id);
                continue;
            }
            promoted = true;
            let raw_start = u64::try_from(upsert.start_ms.max(0)).unwrap_or(0);
            let raw_end = u64::try_from(upsert.end_ms.max(0))
                .unwrap_or(0)
                .max(raw_start);
            let seg = LiveSegment {
                id: namespaced_id,
                channel: LiveChannel::from_raw(upsert.channel),
                start_ms: self.segment_offset_ms.saturating_add(raw_start),
                end_ms: self.segment_offset_ms.saturating_add(raw_end),
                text,
            };
            if let Some(existing) = self.segments.iter_mut().find(|item| item.id == seg.id) {
                *existing = seg;
            } else {
                self.segments.push(seg);
            }
        }

        self.segments.sort_by(|a, b| {
            a.start_ms
                .cmp(&b.start_ms)
                .then(a.end_ms.cmp(&b.end_ms))
                .then(a.channel.sort_rank().cmp(&b.channel.sort_rank()))
                .then(a.id.cmp(&b.id))
        });

        if self.segments.len() > MAX_SEGMENTS {
            let excess = self.segments.len() - MAX_SEGMENTS;
            self.segments.drain(..excess);
        }

        if promoted && self.status == LiveStatus::Starting {
            self.status = LiveStatus::Live;
            self.reason = None;
        }

        self.segments != prev_segments
            || self.status != prev_status
            || self.reason != prev_reason
    }

    pub fn apply_partials(&mut self, session_id: &str, words: Vec<RawPartialWord>) -> bool {
        if self.active_segment_id.as_deref() != Some(session_id) {
            return false;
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

        partials_changed || self.status != prev_status || self.reason != prev_reason
    }

    pub fn snapshot(&self) -> LiveTranscriptSnapshot {
        LiveTranscriptSnapshot {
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

        assert!(state.apply_segment_delta(
            "seg-1",
            vec![
                RawSegmentUpsert {
                    id: "b".into(),
                    channel: 1,
                    start_ms: 2_000,
                    end_ms: 3_500,
                    text: "Remote reply".into(),
                },
                RawSegmentUpsert {
                    id: "a".into(),
                    channel: 0,
                    start_ms: 500,
                    end_ms: 1_500,
                    text: "Mic question".into(),
                },
            ],
            vec![],
        ));

        let snap = state.snapshot();
        assert_eq!(snap.status, LiveStatus::Live);
        assert_eq!(snap.segments.len(), 2);
        assert_eq!(snap.segments[0].id, "seg-1:a");
        assert_eq!(snap.segments[0].channel, LiveChannel::Mic);
        assert_eq!(snap.segments[1].id, "seg-1:b");
        assert_eq!(snap.segments[1].channel, LiveChannel::Remote);

        assert!(state.apply_segment_delta(
            "seg-1",
            vec![RawSegmentUpsert {
                id: "a".into(),
                channel: 0,
                start_ms: 500,
                end_ms: 1_800,
                text: "  Mic updated question  ".into(),
            }],
            vec!["b".into()],
        ));
        let snap = state.snapshot();
        assert_eq!(snap.segments.len(), 1);
        assert_eq!(snap.segments[0].text, "Mic updated question");
        assert_eq!(snap.segments[0].end_ms, 1_800);

        // Empty text removes segment.
        assert!(state.apply_segment_delta(
            "seg-1",
            vec![RawSegmentUpsert {
                id: "a".into(),
                channel: 0,
                start_ms: 500,
                end_ms: 1_800,
                text: "   ".into(),
            }],
            vec![],
        ));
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
            vec![RawSegmentUpsert {
                id: "u1".into(),
                channel: 0,
                start_ms: 1_000,
                end_ms: 2_000,
                text: "First part".into(),
            }],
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
        assert!(!state.apply_segment_delta(
            "seg-1",
            vec![RawSegmentUpsert {
                id: "u2".into(),
                channel: 0,
                start_ms: 3_000,
                end_ms: 3_500,
                text: "stale".into(),
            }],
            vec![],
        ));

        // Second segment uses same upstream id "u1" — namespacing keeps both and offsets timestamps.
        state.resume_segment(
            "seg-2".into(),
            60_000,
            Some("Whisper Tiny".into()),
            LiveStatus::Starting,
            None,
        );
        assert!(state.apply_segment_delta(
            "seg-2",
            vec![RawSegmentUpsert {
                id: "u1".into(),
                channel: 1,
                start_ms: 1_200,
                end_ms: 2_400,
                text: "Second part".into(),
            }],
            vec![],
        ));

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

        assert!(state.apply_partials(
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
        ));

        let snap = state.snapshot();
        assert_eq!(snap.status, LiveStatus::Live);
        assert_eq!(snap.partials.len(), 2);
        assert_eq!(snap.partials[0].channel, LiveChannel::Remote);
        assert_eq!(snap.partials[0].text, "Hey there");
        assert_eq!(snap.partials[0].start_ms, 1_000);
        assert_eq!(snap.partials[0].end_ms, 1_450);
        assert_eq!(snap.partials[1].channel, LiveChannel::Mic);
        assert_eq!(snap.partials[1].text, "one");

        assert!(state.apply_partials("seg-1", vec![]));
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

        assert!(!state.apply_lifecycle_started("other-seg", true, true, None));
        assert!(state.apply_lifecycle_started(
            "seg-1",
            true,
            false,
            Some("Live transcription paused.".into()),
        ));
        let snap = state.snapshot();
        assert_eq!(snap.status, LiveStatus::Degraded);
        assert_eq!(snap.reason.as_deref(), Some("Live transcription paused."));

        assert!(state.apply_lifecycle_started("seg-1", true, true, None));
        let snap = state.snapshot();
        assert_eq!(snap.status, LiveStatus::Live);
        assert_eq!(snap.reason, None);

        state.clear();
        assert_eq!(state.snapshot(), LiveTranscriptSnapshot::default());
    }
}
