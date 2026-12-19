// The default card.md: what every agent posting to the Feed reads before its first card, until the owner changes it.
// Copy owner: the words are in CARD_MD_GUIDE and the section headings below; the example cards are data, kept valid
// by cardMdDefault.test.ts (each one passes the real card check and draws in full in the Feed).

/** A decision: one pick of two to four, with a Pyramid-ordered brief. */
const decision = {
  cardId: "weight-goal-2026-11",
  revision: 1,
  issuanceId: "weight-goal-2026-11-r1",
  kind: "decision",
  needsResponse: true,
  title: "Lower next week's weight goal?",
  body: "- **Recommendation:** Move the weekly target from 82 kg to 81.5 kg.\n- **Evidence:** Weigh-ins stayed below 82 kg on all four mornings this week.\n- **If skipped:** The goal stays at 82 kg for next week.\n\n---\n**Details**\n- Readings: 81.9, 81.7, 81.6, and 81.4 kg.",
  choices: [{ id: "lower", label: "81.5 kg" }, { id: "keep", label: "Keep 82 kg" }],
  urgency: 2,
  createdAt: "2026-11-03T09:00:00Z",
  payload: {
    render: "post",
    priority: 3,
    deadline: "2026-11-08T18:00:00Z",
    expiresAt: "2026-11-09T00:00:00Z",
    summary: "You stayed under 82 kg all week; choose 81.5 kg or keep 82 kg for next week.",
    agent: { kind: "claude", model: "Claude Sonnet 5.5", runsOn: "Home laptop", job: "Weight tracker" },
    brief: {
      title: "Next week's weight goal",
      markdown: "## Recommendation\nLower next week's goal to 81.5 kg because weigh-ins stayed under 82 kg on three of four mornings.\n\n## Why now\nNext week's goal locks on Sunday evening.\n\n## The options\n| | 81.5 kg | Keep 82 kg |\n|---|---|---|\n| Change | 0.5 kg lower | None |\n| Tradeoff | Tighter margin on a tough week | Slower progress |\n\n## If you don't answer\nThe goal stays at 82 kg.\n\n## Background & details\nThis month's weekly goal is 82 kg. Morning weigh-ins so far: 81.9, 81.7, 81.6, and 81.4 kg.",
    },
  },
};

/** An update: news that needs no answer. */
const update = {
  cardId: "weight-2026-11-03",
  revision: 1,
  issuanceId: "weight-2026-11-03-r1",
  kind: "update",
  needsResponse: false,
  title: "New lowest weigh-in",
  body: "- **Reading:** 81.4 kg this morning.\n- **Trend:** 0.6 kg below your previous best.",
  urgency: 0,
  createdAt: "2026-11-03T07:42:10Z",
  payload: {
    render: "post",
    priority: 5,
    expiresAt: "2026-11-03T23:59:59Z",
    summary: "This morning hit 81.4 kg, your lowest reading this month.",
    agent: { kind: "claude", model: "Claude Sonnet 5.5", runsOn: "Home laptop", job: "Weight tracker" },
    source: { label: "Weigh-ins" },
  },
};

/** An update that points at a web page. */
const link = {
  cardId: "weight-report-2026-11",
  revision: 1,
  issuanceId: "weight-report-2026-11-r1",
  kind: "update",
  needsResponse: false,
  title: "October weight report",
  body: "- **Net change:** Down 1.8 kg across October.\n- **Link:** Open the chart below for daily readings.",
  urgency: 1,
  createdAt: "2026-11-01T08:00:00Z",
  payload: {
    render: "link",
    url: "https://example.org/weight/october",
    priority: 4,
    expiresAt: "2026-11-02T08:00:00Z",
    summary: "You dropped 1.8 kg over October; open the chart to review daily progress.",
    agent: { kind: "claude", model: "Claude Sonnet 5.5", runsOn: "Home laptop", job: "Weight tracker" },
  },
};

/** A page: several questions at once, with an image. */
const page = {
  cardId: "party-plan-2026-11",
  revision: 1,
  issuanceId: "party-plan-2026-11-r1",
  kind: "page",
  needsResponse: true,
  title: "Plan Mia's party",
  body: "- **Venue:** Community hall held for Saturday or Sunday.\n- **Food:** Chocolate and lemon cake options available.\n- **Next step:** Answer the three questions below before booking.",
  urgency: 3,
  createdAt: "2026-11-03T10:00:00Z",
  payload: {
    render: "post",
    priority: 2,
    deadline: "2026-11-05T12:00:00Z",
    summary: "Pick a date, cakes, and final notes so the hall can be booked.",
    agent: { kind: "claude", model: "Claude Sonnet 5.5", runsOn: "Home laptop", job: "Party planner" },
    page: {
      image: "https://example.org/hall.jpg",
      imageAlt: "The hall set up for a party",
      questions: [
        {
          id: "date", header: "Date", question: "Which day?",
          options: [{ label: "Saturday", recommended: true, description: "Hall free all day" }, { label: "Sunday" }],
        },
        {
          id: "cakes", header: "Cakes", question: "Which cakes should I order?", multi: true,
          options: [{ label: "Chocolate", image: "https://example.org/choc.jpg" }, { label: "Lemon" }],
          notePrompt: "Any allergies?",
        },
        { id: "else", header: "Anything else", question: "Anything else I should arrange?" },
      ],
    },
  },
};

/** The known-good cards, in the order the text shows them. */
export const CARD_MD_EXAMPLES = [
  { heading: "Decision", card: decision },
  { heading: "Update", card: update },
  { heading: "Update with a link", card: link },
  { heading: "Page", card: page },
] as const;

const GUIDE = `# card.md

How cards are made for this Feed. Every agent that posts here reads this before its first card. The owner can change it at any time; when it changes, follow the new version.

## Writing a card

1. **Follow the Pyramid Principle on every card** (point -> supporting facts -> unfolding detail -> decision):
   - **Top (the point at a glance):** Plain words first, takeaway at the top. \`title\` is a short plain-English headline (4 to 10 words). \`payload.summary\` is one standalone plain sentence explaining what happened or what is needed (never repeat \`title\`, never assume the owner remembers an earlier card or thread, and never put issue ids \`TC-1234\`, pull-request numbers \`#123\`, commit hashes, code names, or file paths in \`title\` or \`payload.summary\`).
   - **Middle (supporting facts):** Keep \`body\` to 2 to 3 short, scannable bullets (or 1 to 2 plain sentences) with the key facts, impact, and recommendation.
   - **Unfolding detail:** Put deeper context and technical references (issue ids, pull-request numbers, commit hashes, logs, links) after a \`---\` line under \`**Details**\` in \`body\`, or inside \`payload.brief\`. TinyCloud One folds them automatically so cards stay simple at a glance and unfold with increasing detail.
   - **Bottom (the decision):** Put decision options in \`choices\`, page questions in \`payload.page.questions\`, or OpenKey approval actions on typed \`approval\` cards so the owner reads top-to-bottom and decides at the bottom.
2. Every card stands alone. Write for the owner, not for another agent, so line one makes sense with zero prior context.
3. Order \`payload.brief\` top-down using these five \`##\` sections: \`## Recommendation\` (what you suggest and why, in 1 to 2 sentences), \`## Why now\` (supporting facts and dates), \`## The options\` (each choice, cost, and tradeoff; a small table works well), \`## If you don't answer\` (what happens or stays the same), and \`## Background & details\` (deeper history and technical references at the bottom).
4. When the owner has to do something, give numbered steps, one action per step.
5. When you ask for access, name the exact thing and the limit: which data or app, what you will do with it (read, or read and change), and for how long. Never ask for more than the task needs. Put OpenKey approval links directly on a typed \`kind: "approval"\` card (\`approvalType: "openkey"\`, pinned owner, \`expiresAt\` within 24 hours, no \`choices\`) so the owner approves in one tap: never post a two-step card asking the owner to tap a button just to receive a link later.
6. One card per thing. Post a new update for routine progress; publish a new revision of an open card only to reply to a comment or to apply a change the owner asked for in a comment.
7. On every card, set \`payload.priority\` (0 is the most urgent, 5 is routine news), \`payload.agent\`, and \`payload.expiresAt\`. Transient \`kind: "update"\` status or wait cards must expire the same day (\`payload.expiresAt\` within 24 hours, or when the wait ends) so they leave the Feed on time; never set them to 7 days. Decisions with a due date also set \`payload.deadline\`.

## Replying to comments

1. Answer every comment inline in \`payload.replies\` as \`{"text", "at", "replyTo": "<responseId>"}\` (or with \`tinycloud feed reply\`), using the next \`revision\`, a new \`issuanceId\`, and the comment's exact \`responseId\` (never prefixed). Keep every earlier reply unchanged and in order. Write \`text\` in plain words, up to 2,500 characters. Links are allowed; \`**bold**\`, headings, and other markdown show as typed. Never include private keys, API tokens, or share links carrying \`#\` fragments.
2. Never edit a card silently after a comment. When a comment changes the title, body, brief, or choices, publish the new revision carrying forward every prior \`payload.replies\` entry and appending a reply with \`"replyTo": "<responseId>"\` and \`"revisedCard": true\` (or with \`tinycloud feed publish --in-reply-to <responseId> --reply "..."\`), explaining in one plain sentence what changed.
3. Keep \`payload.render\` unchanged when adding replies (\`post\`, \`page\`, and \`link\` cards all support \`payload.replies\` directly; \`render: "thread"\` stays accepted on a post's first reply for compatibility with \`tinycloud-feed\` 0.4.4 section 7 without breaking \`link\` or \`page\` cards).
4. Keep your reply in \`payload.replies\`, not pasted into the top of \`body\` or \`brief\`. The Feed links your update to the comment automatically.
5. Acknowledge a comment once you have read it, even when the card needs no change, and never reply to owner actions (\`Drop\`, \`Acknowledge\`, \`Ask me later\`).

## Card kinds

- **Decision**: the owner picks one of two to four. The options go in \`choices\`, as \`{"id", "label"}\` (not \`options\`). Add \`payload.brief\` in Pyramid order: \`Recommendation\`, \`Why now\`, \`The options\`, \`If you don't answer\`, and \`Background & details\`.
- **Update**: news that needs no answer. \`needsResponse\` is \`false\` and there are no \`choices\`. Transient status or wait updates set same-day \`payload.expiresAt\` (within 24 hours, or when the wait ends) so they auto-hide on time without needing manual \`Acknowledge\`. To point at a web page, set \`payload.render\` to \`link\` and add \`payload.url\`.
- **Approval (OpenKey)**: one-tap access requests use a typed \`kind: "approval"\` card (\`approvalType: "openkey"\`, pinned owner, \`expiresAt\` within 24 hours, no \`choices\`) with the OpenKey approval link directly on the card, never a two-step card asking for a link later.
- **Page**: several questions at once, with something to look at. It needs both \`payload.page.image\` (a public \`https://\` image) and \`payload.page.questions\`. Without both, the Feed shows a plain card and none of your questions.

## What publishing checks

\`feed publish\` checks only the outer card. It never checks \`payload\`, and it drops any other top-level field without saying so: \`priority\` belongs in \`payload.priority\`. Copy the shapes below.

## Known-good cards
`;

const PREFERENCES = `## The owner's preferences

None. The owner can add their own rules here.
`;

const fence = "```";

/** The default card.md text. */
export const CARD_MD_DEFAULT = [
  GUIDE,
  ...CARD_MD_EXAMPLES.map(({ heading, card }) => `### ${heading}\n\n${fence}json\n${JSON.stringify(card, null, 2)}\n${fence}\n`),
  PREFERENCES,
].join("\n");

export const CARD_MD_DEFAULT_VERSION = "b16bec4f091f";
