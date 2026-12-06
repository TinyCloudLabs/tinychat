---
"@tinychat/frontend": minor
---

Feed: every tap can teach. A card can offer up to five short reasons (`payload.reasonChips`). After you answer, one optional tap sends the reason to the agent. When you give the same answer to three similar cards from one agent (same type, project and optional `payload.ruleKey`), the Feed offers to make it a rule. A rule exists only after you review exactly what it does and approve it. It lasts 30 days or until you revoke it.

Rules are stored in your own space. Agents can read them but never write them. Rules never cover spending, access, sending, publishing, shipping or other rules, nor anything outward-facing or destructive, drafts, P0/P1 or urgent cards. A Rules list shows every rule, and you can revoke one with a single tap. `/chat/feed?rules=<id>` opens the list on that rule.
