---
"@tinychat/backend": patch
"@tinychat/frontend": patch
---

Private by default. TrustBot's calls to TinyCloud's hosted model are attested with history on or off. `/api/chat` and `/api/agent/chat` send `allow_fallbacks: false`. Summaries, speaker naming, memory and compaction use receipt-verified replies. Hosted AssemblyAI takes an `X-TinyCloud-NonPrivate-OptIn` header (logged when missing, required with `REQUIRE_NON_PRIVATE_OPT_IN_HEADER=true`) and can be turned off with `ALLOW_NON_PRIVATE_TRANSCRIPTION=false`. Where Private transcription suggests Powerful, it says what Powerful does with the audio. A first recording on a Mac with no local model waits for the model, then transcribes on the Mac.

Details: TC-1441
