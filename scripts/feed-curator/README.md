# Adaptive Feed Live Curator (`scripts/feed-curator`)

Reads the owner's live TinyCloud personal data (`threads.feed_policy`, Gene Keys profile & book keys, connected feed agent outputs, and recent meetings), synthesizes schema-validated Adaptive Feed cards (`carousel` via concise `payload.dsl`, `digest`, and evening `timer`), and optionally publishes them into `feed_output_curator`.

## Usage

### Safe read-only dry-run (default)
```bash
bun scripts/feed-curator/curate.ts --profile feed-discovery --person sam --dry-run
```

### Save full synthesized cards to JSON for inspection
```bash
bun scripts/feed-curator/curate.ts --profile feed-discovery --person sam --out ./curated-cards.json
```

### Publish validated cards to the owner's Feed (explicit opt-in)
```bash
bun scripts/feed-curator/curate.ts --profile feed-discovery --person sam --publish
```

## Curator Assignment & Courier Tuning Loop

In TinyCloud One's **Tune feed** sheet, you can assign the live Curator role to:
1. **Private Agent** — TinyCloud One's built-in Private Agent (`Main`) holds your feed-tuning chats directly inside the app.
2. **Your Agent (Courier)** — Pair or select an existing agent over Courier (`courierPeersApi` / `CourierPeers`) with a dedicated tuning thread (`Feed Tuning & Curation`) and standing job prompt. Your saved `FeedPolicyV1.curator` binding syncs automatically to connected feed agents alongside `feed_policy`.
