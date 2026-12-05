// Additive agent documentation for Adaptive Feed display hints (`payload.display`) and
// interactive Adaptive Card Blocks (`payload.blocks`). Kept apart from `cardMdDefault.ts`
// to avoid merge conflicts and keep existing default card tests untouched.

export const ADAPTIVE_CARD_MD_APPENDIX = `## Adaptive display & interactive blocks

Cards may optionally attach \`payload.display\` (time-window routing) and \`payload.blocks\` (up to 6 safe interactive blocks, max 32 KiB total). Unknown or invalid blocks are stripped cleanly.

### \`payload.display\`
- \`windows\`: array of \`"morning" | "workday" | "evening" | "night"\`
- \`notBefore\`: ISO 8601 timestamp (held until that moment)
- \`topic\`: short lowercase slug (\`"gene-keys"\`, \`"health"\`, \`"meetings"\`, \`"overnight"\`, \`"meditation"\`)
- \`tags\`: up to 8 short lowercase slugs
- \`slot\`: optional slot name matching a rule in \`feed_policy\`
- \`dedupeKey\`: collapses revisions/refreshes so only the newest card shows

### \`payload.blocks\`
1. \`timer\`: \`{ "type": "timer", "id": "med-1", "label": "Evening breathwork", "durationSec": 600, "presetsSec": [300, 600, 900], "chime": true, "logCompletion": true }\`
2. \`metrics\`: \`{ "type": "metrics", "title": "Sleep", "items": [{ "label": "Sleep", "value": "7h 42m", "delta": "+34m vs 7d", "tone": "good", "sparkline": [6.8, 7.2, 7.7] }] }\`
3. \`schedule\`: \`{ "type": "schedule", "title": "Today's meetings", "items": [{ "start": "13:00", "title": "Contract review", "meta": "Meet · 45m", "joinUrl": "https://meet.google.com/..." }] }\`
4. \`excerpt\`: \`{ "type": "excerpt", "source": "Gene Keys · Key 22", "spectrum": { "shadow": "Dishonour", "gift": "Graciousness", "siddhi": "Grace" }, "heading": "Key 22", "quote": "...", "relevance": "...", "expandableBody": "...", "chatPrompt": "..." }\`
5. \`digest\`: \`{ "type": "digest", "title": "Overnight", "items": [{ "agent": "Ops", "summary": "9 tasks closed", "status": "ok" }] }\`
`;
