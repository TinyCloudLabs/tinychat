# Feed rules

An owner can turn a repeated answer into a rule. From then on the app answers matching cards from the same agent.

## Where rules run

The owner's app applies rules while the Feed is open on any of their signed-in devices
([ruleEnforcer.ts](../frontend/src/feed/ruleEnforcer.ts)). Only the owner's session can write an agent's response
database, so an answer given by a rule reaches the agent in the same place as a tap, marked as the rule's (see "What the
agent reads").

`VITE_FEED_RULE_APPROVAL_ENABLED` (exact `"true"`) turns on approving rules and applying them, always together. Saved rules
stay listed and revocable either way.

## What a rule matches

A rule belongs to one agent and matches a card's `payload.type`, `payload.project` and, when the card has one,
`payload.ruleKey`. It gives one choice, while the card still offers that choice id under the same label.

The safety floor (`ruleFloorRefusal` in [feedRules.ts](../frontend/src/feed/feedRules.ts)) decides which cards a rule may
answer. It is used when a rule is suggested, when it is saved and when it answers. A card is inside the floor when all of
these hold:

- It is a `do`, `review`, `direction` or `answer` decision with priority 2 to 5 and urgency 0 or 1.
- `payload.outward` and `payload.destructive` are both present and exactly `false`.
- It has no `payload.decisionTrigger`, no draft, no proposed rule, and the choice is not editable.
- None of its text is about spending, granting access, sending, publishing, shipping, merging, deploying or deleting
  ([ruleText.ts](../frontend/src/feed/ruleText.ts)). This reads the title, summary, body, every choice's label and id, and
  any other text in the card, in any letter case, form or spacing. The words are English; text in another script waits for
  the owner.

Every other card waits for the owner. To let rules answer routine cards, an agent sets `outward: false` and
`destructive: false` on the cards where both are true.

[ruleFloorCases.json](../frontend/src/feed/ruleFloorCases.json) lists cards and texts with the expected result. The app and
the publisher's `--check-rules` are both tested against it.

## When a rule answers

The app reads the card as its agent last published it, and all rule records of that agent, right before it writes. It
answers when an active rule matches and the owner has not spoken on the card. Several matching rules with the same answer
count as one; with different answers, the card waits. The write goes in only if nothing
was added to the agent's response database since that read. The response id comes from the card issuance, so any number of
tabs and devices give one answer. In every other case the card waits for the owner.

A rule ends when it expires or when the owner revokes it.

## What the agent reads

A normal `answer` response with the `choiceId`, plus a payload of type `feed.rule-answer`, version 1:

```json
{ "choiceId": "ok", "choiceLabel": "Looks good", "ruleId": "<rule id>" }
```

The owner's own answer never carries this payload. The response id also starts with `rule:`.

An owner's later answer replaces the rule's. It arrives as a `followup` whose `supersedesResponseId` is the rule's answer,
or as a second `answer`; either way the owner's answer counts, whatever the order of delivery. Answers given by rules do
not count toward new rule suggestions.

## What a rule's answer means

A rule's answer is a standing preference for a routine choice. It lets the agent go on with the card's own question and
stop waiting on it.

It is not the owner's approval of an action. It does not authorise spending, granting access, sending, publishing,
shipping, merging, deploying or deleting, whatever the card says. For any of these, the agent asks the owner and waits for
an answer the owner gave.

A reader of answers treats a response as the owner's own only when it has no payload, or a payload type it knows to be the
owner's. A `feed.rule` type in any letter case, another version, or a type it does not know is not the owner's approval.

## What the owner sees

Each use shows an update in the Feed with the card, the answer and a link that opens the rule (`?rules=<rule id>`) to revoke
it. The update stays on every device until the owner taps "Got it".
