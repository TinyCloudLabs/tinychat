// Fictional, local-only examples. The travel choice determines which slot Scout can offer.
import { useState, type ReactNode } from "react";
import { CompassIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { PrivateCloudCharacter } from "./PrivateCloudCharacter";

const primary = "min-h-11 h-auto whitespace-normal rounded-full bg-indigo-700 px-5 text-white hover:bg-indigo-800 dark:bg-indigo-300 dark:text-indigo-950 dark:hover:bg-indigo-200";

function Card({ icon, name, topic, title, done, children }: {
  icon: ReactNode; name: string; topic: string; title: string; done: boolean; children: ReactNode;
}) {
  return (
    <article className="rounded-2xl border border-border bg-card p-4 text-card-foreground shadow-sm sm:p-6">
      <div className="flex items-center gap-2 text-sm">
        {icon}
        <div className="flex flex-col sm:flex-row sm:items-baseline sm:gap-2">
          <strong>{name}</strong>
          <span className="text-xs text-muted-foreground">{topic}</span>
        </div>
        <span className={`ml-auto rounded-lg px-2 py-1 text-xs font-medium ${done
          ? "bg-emerald-500/10 text-emerald-800 dark:text-emerald-300"
          : "bg-amber-400/15 text-amber-900 dark:text-amber-200"}`}>
          {done ? "Planned" : "Needs you"}
        </span>
      </div>
      <h3 className="mt-3 font-display text-xl leading-snug tracking-tight sm:text-2xl">{title}</h3>
      {children}
    </article>
  );
}

function Option({ selected, onSelect, title, cost, result, detail }: {
  selected: boolean; onSelect: () => void; title: string; cost: string; result: string; detail: string;
}) {
  return (
    <button type="button" aria-pressed={selected} onClick={onSelect}
      className="rounded-xl border border-border px-4 py-3 text-left text-sm hover:border-indigo-400 aria-pressed:border-indigo-600 aria-pressed:bg-indigo-500/5 aria-pressed:ring-1 aria-pressed:ring-indigo-600 dark:aria-pressed:border-indigo-300 dark:aria-pressed:ring-indigo-300">
      <span className="flex items-baseline justify-between gap-2 font-semibold">
        <span>{title}</span><span>{cost}</span>
      </span>
      <span className="mt-2 block">{result}</span>
      <span className="mt-1 block text-muted-foreground">{detail}</span>
    </button>
  );
}

type TravelPlan = "keep" | "friday" | "written";

export function DecisionPreview() {
  const [early, setEarly] = useState(true);
  const [plan, setPlan] = useState<TravelPlan>();
  const [draft, setDraft] = useState<string>();
  const [partnerChoice, setPartnerChoice] = useState(false);
  const remaining = Number(!plan) + Number(!draft);
  const fridayTaken = plan === "friday";
  const slot = fridayTaken ? "Monday at 11 am" : "Friday at 10 am";

  function changePlan(next?: TravelPlan) {
    // Don't retain a reply proposing a time that is no longer available.
    if (fridayTaken !== (next === "friday")) setDraft(undefined);
    setPlan(next);
    setPartnerChoice(false);
  }

  return (
    <section aria-label="Demo feed" className="space-y-4">
      <div>
        <div className="flex items-baseline justify-between gap-2">
          <h2 className="font-display text-2xl tracking-tight sm:text-3xl">Your Feed</h2>
          <span role="status" className="text-xs text-muted-foreground sm:text-sm">
            {remaining ? `${remaining} decision${remaining === 1 ? "" : "s"} waiting` : "All caught up"}
          </span>
        </div>
        <p className="mt-1 text-sm text-muted-foreground">Sample cards. Try a choice here. Nothing is booked or sent.</p>
      </div>
      <Card name="TrustBot" topic="Travel + family" done={!!plan}
        icon={<PrivateCloudCharacter size="sm" interactive={false} staticMotion />}
        title={plan ? (plan === "keep" ? "Keep the original flight" : "Fly earlier and make kickoff") :
          partnerChoice ? "What about the partner call?" : "Fly home early for the game?"}>
        {plan ? (
          <>
            <p className="mt-2 text-sm">{plan === "keep" ? "Keep the noon call and reach the field at 5:55 pm." :
              `Reach the field by 5:05 pm for $86 extra. ${fridayTaken ? "Move the partner call to Friday at 10 am." : "Send a written update instead of meeting."}`}</p>
            <Button variant="link" className="mt-2 px-0" onClick={() => changePlan()}>Change plan</Button>
          </>
        ) : partnerChoice ? (
          <>
            <p className="my-3 text-sm">Moving the call takes your last opening this week. A written update keeps Friday free for an introduction.</p>
            <div className="flex flex-wrap gap-2">
              <Button className={primary} onClick={() => changePlan("written")}>Send an update instead</Button>
              <Button variant="outline" className="min-h-11 rounded-full" onClick={() => changePlan("friday")}>Move to Friday</Button>
              <Button variant="link" onClick={() => setPartnerChoice(false)}>Back</Button>
            </div>
          </>
        ) : (
          <>
            <p className="mt-2 text-[15px] leading-relaxed text-foreground/80">
              Your daughter’s kickoff moved to 5:30 pm Thursday. Your current flight gets you to the field 25 minutes late.
            </p>
            <div role="group" aria-label="Choose a flight" className="my-4 grid gap-3 sm:grid-cols-2">
              <Option selected={early} onSelect={() => setEarly(true)} title="Fly earlier" cost="+$86"
                result="5:05 pm · 25 minutes early" detail="Move the noon partner call." />
              <Option selected={!early} onSelect={() => setEarly(false)} title="Keep this flight" cost="$0"
                result="5:55 pm · 25 minutes late" detail="Keep the noon partner call." />
            </div>
            <p className="mb-4 rounded-xl bg-muted p-3 text-sm">
              {early ? "I’d fly earlier. You marked the game as a priority, and the team can meet Friday." :
                "You’ll save $86 and keep your call. You’ll get there just before halftime."}
            </p>
            <Button className={primary} onClick={() => early ? setPartnerChoice(true) : changePlan("keep")}>
              {early ? "Plan the earlier flight →" : "Keep my flight"}
            </Button>
          </>
        )}
      </Card>
      <Card name="Scout" topic="Founder introductions" done={!!draft}
        icon={<span className="grid size-9 place-items-center rounded-xl bg-emerald-500/10 text-emerald-800 dark:text-emerald-300"><CompassIcon aria-hidden className="size-5" /></span>}
        title={draft ? "Your draft reply" : "Which founder should you meet next?"}>
        {draft ? (
          <>
            <blockquote className="mt-3 border-l-2 border-indigo-400 pl-3 text-sm">{draft}</blockquote>
            <Button variant="link" className="mt-2 px-0" onClick={() => setDraft(undefined)}>Change reply</Button>
          </>
        ) : (
          <>
            <p className="mt-2 text-[15px] leading-relaxed text-foreground/80">
              {fridayTaken ? "Your partner call took Friday’s slot. Monday at 11 am is open." : "You have one opening on Friday at 10 am."}
              {" "}I narrowed 32 introductions to two.
            </p>
            <div className="mt-4 grid gap-3 sm:grid-cols-2">
              <div className="flex flex-col items-start rounded-xl border border-border p-4 text-sm">
                <strong>Fern · Seed</strong>
                <p className="my-2 flex-1">A founder you trust made the introduction. The round closes Friday.</p>
                <Button variant="outline" className="min-h-11 rounded-full" onClick={() => setDraft(fridayTaken
                  ? "Could you send Fern’s deck today? I’d like to read it before Friday’s close."
                  : "Would Friday at 10 am work for a call about Fern’s first customers?")}>
                  {fridayTaken ? "Draft a deck request" : "Draft a Friday invite"}
                </Button>
              </div>
              <div className="flex flex-col items-start rounded-xl border border-border p-4 text-sm">
                <strong>Harbor · Pre-seed</strong>
                <p className="my-2 flex-1">Two customers asked for this tool. You already back a similar team.</p>
                <Button variant="outline" className="min-h-11 rounded-full" onClick={() => setDraft(
                  `Could we start with a public demo of Harbor on ${slot}? I’d like to check for overlap first.`)}>
                  Draft a demo request
                </Button>
              </div>
            </div>
          </>
        )}
      </Card>
    </section>
  );
}
