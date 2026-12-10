---
"@tinychat/frontend": patch
---

Auto-apply agreed speaker names onto unnamed voice-note speakers (marked `Suggested` without overwriting existing names), replace permanent session-long lockouts in `namingRunner` and `calendarLink` `linkRunner` with cooldown backoff and scheduled background retries so long-running desktop sessions recover automatically after sleep or transient auth/network errors, and add sanitized non-PII diagnostic logging for speaker-naming failures.
