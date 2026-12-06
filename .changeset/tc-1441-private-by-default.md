---
"@tinychat/backend": patch
"@tinychat/frontend": patch
---

TC-1441 private by default: TrustBot's gateway attests every RedPill call whether or not history is on and never falls back to plain fetch; `/api/chat` and `/api/agent/chat` send `allow_fallbacks: false`; `completeChat` (summaries, speaker naming, memory extraction, compaction) returns only receipt-verified replies; hosted AssemblyAI takes an explicit `X-TinyCloud-NonPrivate-OptIn` header (logged when missing, enforced by `REQUIRE_NON_PRIVATE_OPT_IN_HEADER=true`) and an `ALLOW_NON_PRIVATE_TRANSCRIPTION=false` kill-switch; Powerful nudges say it is not private; first-run Mac Local notes wait for the model and transcribe once it is ready; Android backups exclude WebView storage, voice recordings and speech models from cloud backup.
