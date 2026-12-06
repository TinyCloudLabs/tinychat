// Home card (TC-4549): the account still holds connector keys sealed to its whole encryption network, so it asks to move
// them onto their own keys with the Connectors page's one-hour approval, unchanged. Behind VITE_MASTER_KEY_NUDGE (off).
// It shows only after a probe finds a legacy key; unknown, absent and current show nothing and never prompt. "Not now" and
// a declined approval hide it for a week, per owner on this device (lib/masterKeyMove/snooze.ts).
import { useEffect, useState, useSyncExternalStore } from "react";
import { InfoIcon } from "lucide-react";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import type { StepUpConnect } from "@/apps/stepUp";
import {
  FEATURE_ACCESS_BUSY, FEATURE_ACCESS_CONTINUE, FEATURE_ACCESS_NOT_NOW, FEATURE_ACCESS_WRONG_ACCOUNT, LEGACY_KEYS_FAILED,
  LEGACY_KEYS_MOVED, LEGACY_KEYS_NOTHING, LEGACY_KEYS_RETRY, LEGACY_KEYS_TITLE, MASTER_MOVE_BODY, MASTER_MOVE_DECLINED,
  MASTER_MOVE_PARTIAL, MASTER_MOVE_WORKING,
} from "@/lib/homeStrings";
import { homeWorkBusyNow, useInFlightWork } from "@/lib/inFlightWork";
import { isHomeReauthorizing, subscribeHomeReauthorizing } from "@/lib/homeReauthorizing";
import { masterKeyNudgeEnabled } from "@/lib/masterKeyMove/flag";
import { moveMasterKeyData, type MasterKeyMoveOutcome, type MasterKeyMoveTcw } from "@/lib/masterKeyMove/move";
import { probeMasterKeyData } from "@/lib/masterKeyMove/probe";
import { masterMoveStore, type MasterMoveStore } from "@/lib/masterKeyMove/snooze";

/** How long the finished line stays after the card hides. */
const DONE_STATUS_MS = 6_000;

type Phase = "ask" | "asking" | "busy" | MasterKeyMoveOutcome;
type CardState = { tcw: MasterKeyMoveTcw | null; phase: Phase | "none" | "probing" };

const OUTCOME_LINE: Partial<Record<Phase, string>> = {
  nothing: LEGACY_KEYS_NOTHING,
  moved: LEGACY_KEYS_MOVED,
  declined: MASTER_MOVE_DECLINED,
  partial: MASTER_MOVE_PARTIAL,
  failed: LEGACY_KEYS_FAILED,
  "wrong-account": FEATURE_ACCESS_WRONG_ACCOUNT,
  busy: FEATURE_ACCESS_BUSY,
};

export interface MasterKeyMoveCardProps {
  tcw: TinyCloudWeb | null;
  store?: MasterMoveStore;
  connect?: StepUpConnect;
  doneStatusMs?: number;
}

export function MasterKeyMoveCard({ tcw, store = masterMoveStore, connect, doneStatusMs = DONE_STATUS_MS }: MasterKeyMoveCardProps) {
  const enabled = masterKeyNudgeEnabled();
  const client = enabled ? (tcw as MasterKeyMoveTcw | null) : null;
  const did = client?.session()?.address ? tcw?.did : undefined;
  const [state, setState] = useState<CardState>({ tcw: null, phase: "none" });

  useEffect(() => {
    let alive = true;
    setState({ tcw: client, phase: "none" });
    if (!client || !did || store.isSnoozed(did)) return () => { alive = false; };
    setState({ tcw: client, phase: "probing" });
    void probeMasterKeyData(client).then((verdict) => {
      if (!alive) return;
      if (verdict === "legacy") {
        // A done mark that the headers contradict is stale; the headers decide.
        if (store.read(did).doneAt) store.clearDone(did);
        setState({ tcw: client, phase: "ask" });
      } else {
        setState({ tcw: client, phase: "none" });
      }
    }, () => { if (alive) setState({ tcw: client, phase: "none" }); });
    return () => { alive = false; };
  }, [client, did, store]);

  const current: CardState = state.tcw === client ? state : { tcw: client, phase: "none" };
  const finished = current.phase === "moved" || current.phase === "nothing";
  useEffect(() => {
    if (!finished) return;
    const timer = setTimeout(() => {
      setState((now) => (now.tcw === client && (now.phase === "moved" || now.phase === "nothing") ? { tcw: client, phase: "none" } : now));
    }, doneStatusMs);
    return () => clearTimeout(timer);
  }, [finished, client, doneStatusMs]);

  if (!client || !did || current.phase === "none" || current.phase === "probing") return null;
  return <CardBody tcw={client} did={did} phase={current.phase} setPhase={(phase) => setState({ tcw: client, phase })} store={store} connect={connect} />;
}

function CardBody({ tcw, did, phase, setPhase, store, connect }: {
  tcw: MasterKeyMoveTcw;
  did: string;
  phase: Phase;
  setPhase: (phase: Phase | "none") => void;
  store: MasterMoveStore;
  connect?: StepUpConnect;
}) {
  const working = useInFlightWork(true) !== null;
  const openKeyBusy = useSyncExternalStore(subscribeHomeReauthorizing, isHomeReauthorizing);
  const asking = phase === "asking";
  const finishedLine = phase === "moved" || phase === "nothing" || phase === "declined";

  const move = async () => {
    // Read again at the moment of asking: a recording or upload must not be cut off, and one OpenKey screen at a time.
    if (homeWorkBusyNow()) { setPhase("busy"); return; }
    if (isHomeReauthorizing()) return;
    const address = tcw.session()?.address;
    if (!address) return;
    setPhase("asking");
    const outcome = await moveMasterKeyData(tcw, address, connect).catch((): MasterKeyMoveOutcome => "failed");
    if (outcome === "moved" || outcome === "nothing") store.markDone(did);
    else if (outcome === "declined") store.snooze(did);
    setPhase(outcome);
  };
  const notNow = () => {
    store.snooze(did);
    setPhase("none");
  };

  const line = OUTCOME_LINE[phase] ?? MASTER_MOVE_BODY;
  if (finishedLine) {
    return <p role="status" data-testid="master-key-move-done" className="mb-4 px-4 text-sm text-muted-foreground">{line}</p>;
  }
  const retry = phase === "partial" || phase === "failed" || phase === "wrong-account";
  return (
    <div
      role="status"
      data-testid="master-key-move-card"
      className="mb-4 flex items-start gap-3 rounded-2xl bg-card px-4 py-3 text-sm leading-[1.45] shadow-[inset_0_0_0_1px_hsl(var(--border))]"
    >
      <InfoIcon aria-hidden className="mt-px size-5 shrink-0 text-muted-foreground" />
      <div className="min-w-0">
        <p className="font-semibold">{LEGACY_KEYS_TITLE}</p>
        <p>{line}</p>
        {working && phase !== "busy" && <p>{FEATURE_ACCESS_BUSY}</p>}
        <div className="flex flex-wrap gap-x-4">
          <button
            type="button"
            disabled={asking || working || openKeyBusy}
            aria-busy={asking}
            onClick={() => void move()}
            className="mt-2 min-h-11 underline disabled:no-underline disabled:opacity-60"
          >
            {asking ? MASTER_MOVE_WORKING : retry ? LEGACY_KEYS_RETRY : FEATURE_ACCESS_CONTINUE}
          </button>
          {!asking && (
            <button type="button" onClick={notNow} className="mt-2 min-h-11 underline">{FEATURE_ACCESS_NOT_NOW}</button>
          )}
        </div>
      </div>
    </div>
  );
}
