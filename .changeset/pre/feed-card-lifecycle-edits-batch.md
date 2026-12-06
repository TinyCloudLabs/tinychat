---
"@tinychat/frontend": minor
---

Feed: a card whose agent marks it resolved or superseded (`payload.resolution`, published as a new revision) leaves Needs you and shows the reason, and a card can show the pull request it waits on (`payload.waitingOn`). An expired resolution counts as expired, the same as `payload.expiresAt`. An editable choice ("Request edits", `choices[].edit` or `payload.edit`) opens the agent's draft in an inline text box, and the answer carries the edited text, held to the choice's length limit in the text box and in the store. Approve several lets you approve low-risk cards that opted in (`payload.batch`) together: there is a confirm step, each card is sent as its own answer, and each card reports its own result. Spend, access, send, publish, ship, rule, P0–P1 and urgent cards always need their own tap.
