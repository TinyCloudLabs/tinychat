---
"@tinychat/frontend": patch
---

Offer a compact floating download pill when no local transcription model is installed yet, recommending Cohere Transcribe 2.0 on eligible desktops (Nano on lower-memory Macs) and Cohere Transcribe 2.0 Nano on iOS and supported desktop browsers (or the native local model pack on Android). Downloads run in the background with dismissible progress status and enable the model automatically once ready.
