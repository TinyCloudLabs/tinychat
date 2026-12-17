# Connectors for a private assistant

Product proposal for the five-account pilot. The next capability to build is **a reliable meeting brief**, followed by follow-through on commitments. Start with one primary assistant. A second assistant earns a place when the owner wants a separate purpose, set of sources or disclosure boundary.

## What should feel different

Imagine a founder who has a partner call at 10 and a family appointment at noon. Yesterday’s transcript contains a promise to share pricing. A private note says the company can accept a smaller pilot. An outside agent has posted a pricing benchmark. The founder should be able to ask once for a briefing before each partner call.

> **Decide before 10 AM · Offer a shorter pilot?**
>
> You promised a price today. Last week the partner asked for a shorter term. Your private notes suggest you have room to move. I’d offer a 30-day pilot and keep the annual price.
>
> Source links · Last meeting · Your note · Benchmark from the connected research agent
>
> Review options · Draft privately · Dismiss

The assistant can use those sources together only with the owner's permission. The private note and appointment never need to reach the partner or the outside agent. If the owner wants a draft, preview the exact text and recipient before sending. If the partner changes the time, update the original brief. After the call, capture the outcome and carry forward only unfinished commitments.

## What the repository supports

| Surface | Evidence and limits |
| --- | --- |
| Meeting sources | [Registry](../frontend/src/lib/connectors/registry.ts) and [source controls](../frontend/src/capture/meetingSources/MeetingSourcesDialog.tsx) cover Google Meet, Fireflies and build-dependent Granola. A linked account can have zero imports. Reading saved meetings uses a separate permission. |
| Google Calendar | [Calendar linking](calendar-linking.md) matches events to recordings. [Auto-join](calendar-autojoin-implementation.md) can arrange capture with separate consent. Neither gives the assistant an upcoming-event query. |
| Telegram | [Inbox reader](../backend/src/trustbot-reads/telegram.ts) lists and reads collected chats. [Separate OpenKey consent](../frontend/src/bots/telegramReadConsent.ts) permits reads for up to 30 days. [Inbox](https://github.com/TinyCloudLabs/inbox#telegram-login-acceptance-tc-1658) handles collection separately and its documented real-account login test is outstanding. One cannot link Telegram or send messages directly. The grant covers synced chats unless excluded. The owner can inspect recent titles in Telegram settings and exclude individual chats. An empty title list alone cannot distinguish absent imports from a lapsed grant. |
| Chat tools | The [gateway](../bots/src/gateway.ts) lists tools and enforces each call. The [primary assistant](../bots/src/meeting-reads.ts) can request access to meetings, Feed and chats, and uploads when off. Telegram requires a separate grant. Additional assistants do not inherit these reads. |
| Private Feed | [Posting](../bots/src/feed-posts.ts) and reading are separate. A suggestion, a question and a request to approve an external action have different consequences. A private note never authorizes a send. |
| Scheduled work | The [scheduled worker](../bots/src/feed-task-runtime.ts) reads Feed summaries and checks the snapshot again. It cannot yet prepare a brief from a future event and transcript, nor does it run an arbitrary chat session on a timer. |

## First use to test now

Start with one conversation and an existing source. In the pilot, a successful meeting import and an available primary private chat can offer two editable drafts before the first meeting card. “Prepare for a meeting” asks who the owner is meeting and keeps the answer in Chat. “Recap my last meeting” asks for one private Feed card under the existing posting rule. Nothing runs on import or on opening a draft. The owner can change the meeting or the destination before sending. A meeting read still needs its own grant.

Compare these shortcuts with simply mentioning a return meeting in Chat. Count the turns to a useful answer, including clarifications and permission prompts. A useful answer names a previous commitment, identifies what changed in a related team discussion, cites both calls by title and date, and suggests a question. If the records don’t support a claim, the assistant should say so. Try namesakes, a missing transcript and expired access. Watch for fabricated calendar access or private notes turning up in connected agent preferences. Use synthetic fixtures for automation and keep pilot measurements free of prompts and names.

Only after the first result, offer “Do this again” and identify the trigger, sources, destination and how to stop it. That is a proposed follow-up. Choosing a Feed priority today changes the order of connected cards. It does not start a job.

## What to build in order

1. **Start from the data already there.** Offer “Give me your take on my last call” and “What did I promise?” as explicit tasks. Show the sources used, a recommendation, the owner of the next action and any deadline. Let the owner correct it. An uploaded note or selected transcript should work before adding a provider.
2. **Calendar plus meeting notes.** Add a separate, read-only view of upcoming events for a selected calendar. Start with a seven-day window. Offer one brief on demand, then an opt-in 30-minute lead time and a recap after a new transcript arrives. Distinguish an agenda from an actual outcome. Support reschedules, cancellations, recurring instances and time zones. Keep auto-join independent.
3. **Conversations with commitments.** Start with Telegram chats the owner chooses if Inbox is already populated. Otherwise prioritize selected email threads or a dedicated Gmail label. Avoid broad inbox onboarding. Show “You owe a reply” and “Waiting on someone else” with source links. Add Slack or Microsoft 365 when the pilot's missed commitments cluster there.
4. **Long-lived personal context.** Use uploads now. Add a selected Drive folder or Notion pages for deal terms, personal plans or recurring decisions. Use explicit selections, cite the version, and reflect edits and removals. A general drive crawl is unnecessary for this workflow.
5. **Developer and specialist work.** For GitHub and Linear, accept scoped review requests, blockers and failed checks as connected-agent cards first. Let the private assistant prioritize them against the owner's calendar. Ask before sending private context back. Add direct repository reads only if the card and its link repeatedly prove insufficient.

Push back on generic write access, unrestricted plug-ins and additional live chat channels until people reliably act on the read-only briefs. A good early alternative to another integration is a share action that passes a single document or thread into One.

## What to show for every capability

- **Source** — which account, which items and the last successful sync. Separate unknown, empty, stale and failed. Give the relevant next action such as importing, retrying or reconnecting.
- **Assistant** — who can use which data, when access expires and how to stop it. A listed tool can still be off. A grant can exist with no imported records. Neither proves a successful read.
- **Assignment** — what will run, when it last ran, next run, result and a pause control. An inaccessible source should produce one actionable notice instead of repeated empty briefs.
- **Disclosure** — indicate where inference runs, which model received which material, and which connected agents or outside services received anything. Confirm external actions through the actual approval flow. Revocation prevents future access but cannot retract copies already sent.

A user should be able to ask “What can you do?” without triggering a data read. A separate **Check access** action can test the actual scoped path, show the result and time without exposing private text, and offer a remedy. Keep source setup, reads, scheduling and sending independently reversible.

## Engineering sequence and acceptance test

1. Reuse existing calendar parsing. Do not repurpose the calendar-link token or auto-join consent. Derive a minimal upcoming-event projection in a distinct storage path so a broad meeting database read cannot accidentally include the calendar. Limit fields to time, topic, event identity and explicitly selected participants. Enforce narrowing at the storage or service boundary and describe which one enforces it. A provider scope may be broader than a time filter.
2. Bind authority to the owner, named assistant, resource, action and expiry. Check it at each read, before model processing and before publication. Handle changed data and revoked grants during a run. Keep credentials and raw delegation proofs outside the model. Separate owner-approved unattended work from an interactive session.
3. Use a durable task keyed by owner, assistant, provider event instance and routine. Update one card per instance as inputs change. Deduplicate meeting imports across providers. Treat source text as untrusted. Keep reminders, open decisions and executable approvals distinct.
4. Test with synthetic events before a live opt-in trial. With the app closed and the bot restarted, one upcoming meeting yields one timely card. Moving the meeting updates it. Cancelling suppresses it. Revoking access mid-run prevents publication. A second assistant cannot read the same source by default. An outside agent cannot see the private brief. Nothing is sent externally.
5. In the pilot, count time to the first useful card, repeat use next week, acted-on versus dismissed briefs, missed commitments, stale or duplicate cards and unexpected authorization prompts. Ask which source would have changed the last decision. Collect counts with consent and keep message bodies, attendee names and document contents out of analytics.
