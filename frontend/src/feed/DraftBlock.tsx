// Draft first (Sam): the post, email, pull request or text a card asks about, in full, at the top of the card, with
// Approve / Edit / Skip right under it. Its Markdown goes through the Feed's own reader (BriefMarkdown.tsx): nothing is
// injected as HTML, and links follow the Feed's link rules. Loaded on demand, with the brief reader.
import { BriefMarkdown } from "./BriefMarkdown";
import { DRAFT_KIND_WORD, type CardDraft } from "./cardLifecycle";

export function DraftBlock({ draft }: { draft: CardDraft }) {
  const word = DRAFT_KIND_WORD[draft.kind];
  return <section aria-label={draft.title ? `Draft ${word}: ${draft.title}` : `Draft ${word}`} data-card-draft className="mt-4 min-w-0 rounded-xl border border-border bg-background px-3.5 py-3">
    <p className="text-[11px] font-semibold uppercase leading-4 tracking-[0.04em] text-muted-foreground">Draft {word}</p>
    {draft.title && <h3 className="mt-1 break-words text-[15px] font-semibold leading-[1.35]">{draft.title}</h3>}
    <div className="mt-2 min-w-0 break-words text-sm leading-relaxed"><BriefMarkdown markdown={draft.markdown} /></div>
  </section>;
}
