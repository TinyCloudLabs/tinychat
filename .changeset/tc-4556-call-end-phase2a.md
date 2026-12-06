---
"@tinychat/frontend": minor
---

Stop a recording shortly after its call ends on the Mac: a "Call ended?" card counts down 20 seconds with "Keep recording" and "Stop now", then stops the recording and the receipt says "Stopped when the call ended." A new "Stop when a call ends" switch under Automatic stop (on by default on macOS, independent of the call offer) turns it off. Recordings without a detected call, paused recordings, kept recordings and rejoined calls are never stopped.
