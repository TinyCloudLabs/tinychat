# Feed rules

An owner can turn a repeated answer into a rule. From then on the app answers matching cards from the same agent.

## Where rules run

The owner's app applies rules while the Feed is open on any of their signed-in devices
([ruleEnforcer.ts](../frontend/src/feed/ruleEnforcer.ts)). Only the owner's session can write an agent's response
database, so an answer given by a rule reaches the agent exactly as a tap does. An agent that publishes cards needs no
rule code.

`VITE_FEED_RULE_APPROVAL_ENABLED` (exact `"true"`) turns on approving rules and applying them, always together. Saved rules
stay listed and revocable either way.

## What a rule matches

A rule belongs to one agent and matches a card's `payload.type`, `payload.project` and, when the card has one,
`payload.ruleKey`. It gives one choice, while the card still offers that choice id under the same label.

The safety floor (`ruleFloorRefusal` in [feedRules.ts](../frontend/src/feed/feedRules.ts)) decides which cards a rule may
answer: `do`, `review`, `direction` and `answer` decisions with priority 2 to 5 and urgency 0 or 1. Cards that spend, grant
access, send, publish, ship or make a rule, outward-facing or destructive cards, drafts and editable choices always wait
for the owner.

## When a rule answers

The app reads the card as its agent last published it, and all rule records of that agent, right before it writes. It
answers when exactly one active rule matches and the owner has not spoken on the card. The write goes in only if nothing
was added to the agent's response database since that read. The response id comes from the card issuance, so any number of
tabs and devices give one answer. In every other case the card waits for the owner.

A rule ends when it expires or when the owner revokes it.

## What the agent reads

A normal `answer` response with the `choiceId`, plus a payload of type `feed.rule-answer`, version 1:

```json
{ "choiceId": "ok", "choiceLabel": "Looks good", "ruleId": "<rule id>" }
```

A later answer from the owner replaces it: the newest answer counts. Answers given by rules do not count toward new
rule suggestions.

## What the owner sees

Each use shows an update in the Feed with the card, the answer and a link that opens the rule (`?rules=<rule id>`) to revoke
it. The update stays on every device until the owner taps "Got it".
