---
"@tinychat/frontend": patch
"exo-desktop": patch
---

Mac and phone betas can now suggest speaker names using OpenKey match-only permissions. In Settings → Summaries & Speaker Names, connect OpenKey for this session and invite each enrolled peer. Mac and phone share approvals; web approvals are separate. The beta includes the verified TitaNet model (about 100 MB). Matching sends a voice embedding and grant reference to OpenKey, not the recording. Look for “Matched by voiceprint” in the transcript. Unmatched speakers still use calendar and transcript suggestions.
