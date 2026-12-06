---
"@tinychat/frontend": minor
---

Feed: a card can lead with the draft it asks about (`payload.draft`: a post, email, pull request or text, with an optional title and length limit). The draft is shown first, rendered as safe Markdown, with Approve, Edit and Skip right under it and the card's summary and brief after them. Edit opens the draft in the inline editor, keeps to its length limit, and sends the edited words back with the answer. Cards with a draft are never approved in a batch. Cards without a draft are unchanged.
