---
"@tinychat/frontend": minor
"exo-desktop": minor
---

Write the live transcript during a recording with local `tstt` models (`Cohere Transcribe 2.0 Nano`, `Parakeet TDT 110M (English)` and `Cohere Transcribe 2.0`) ahead of Apple Speech. Each line follows the speaker's pauses, so a long sentence stays in one bubble. Cohere models detect the spoken language during the recording and after Stop, words settle as you talk, and the transcript continues at once after Pause.
