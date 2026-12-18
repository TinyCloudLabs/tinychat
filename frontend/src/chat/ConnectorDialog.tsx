// Connect + Disconnect dialogs for the Connectors page.
// Spec §9 — Radix Dialog conventions matched from `ImportDialog.tsx`.
//
// TWO connect machines live here, selected by the registry row (`usesOAuthConnect`):
//
//   API-KEY (Fireflies): key entry → validate → (unlock secrets) → save →
//     initial sync → done. `validateKey` distinguishes invalid-key vs
//     network-error and shows distinct inline messages; we NEVER store an
//     unvalidated key. Once the key has been saved to secrets the connector is
//     "connected"; a sync failure from that point leaves it
//     connected-with-error and the user can retry via "Sync now" on the card.
//
//   OAUTH (Google Meet, gmeet plan §4.1 / §6 WP-C): authorize → wait-callback →
//     exchange → save-token → initial-sync → done. A SECOND phase set rather
//     than a rename: the machine above hardwires `FirefliesClient.validateKey`
//     and `syncFireflies`, and there is no key field in an OAuth flow at all.
//     Load-bearing details, each of which is a bug when it is missing:
//       - the popup is opened SYNCHRONOUSLY from the click and only then
//         navigated (an `await` before `window.open` is blocked by default);
//       - the `message` listener validates BOTH the backend origin AND the
//         minted `state`, and accepts nothing but `{ code, state }`. Tokens
//         arrive only in the authenticated exchange response, never by
//         postMessage;
//       - the PKCE verifier never leaves this module's memory, and is dropped
//         after one exchange attempt;
//       - the refresh token is persisted through `connectorSecrets` under the
//         registry row's OWN `secretName`/`secretScope`, so the flip commit
//         changes what is written without touching this file. The access token
//         stays in memory for the session.
//     The phone app uses a system browser and a gated deep link. Tauri uses a
//     system browser and a one-shot 127.0.0.1 listener. Both share the verifier
//     refs and `runExchange`; the web uses a popup or same-tab return.
//
// Both connect flows write to the same store and reuse the same wallet-unlock
// choke point; nothing here logs a token, a transcript or a meeting title.
//
// Disconnect flow: AlertDialog confirm with a "Also delete the N synced
// meetings from my space" checkbox (default OFF), which selects between the
// two teardown plans in `connectorLifecycle.ts`. The dialog performs no step
// itself and decides no order: it supplies the dependencies, renders the
// orchestrator's progress, and reports success ONLY from `progress.done`.
//
// Both dialogs are CONTROLLED (open + onOpenChange props) so the card owns the
// "which dialog is open" state and can refresh row data on close.

import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type FC } from "react";
import type { SessionStore } from "@tinyboilerplate/client";
import { createConnectorWebhooksClient } from "@/lib/connectors/webhooksApi";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  ExternalLinkIcon,
  InfoIcon,
  Loader2Icon,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import { GranolaCsvImport } from "@/chat/GranolaCsvImport";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import * as connectorStore from "@/lib/connectors/connectorStore";
import {
  deleteConnectorKey,
  getConnectorKey,
  isSecretsUnlocked,
  saveConnectorKey,
  unlockSecrets,
  type SecretsErr,
} from "@/lib/connectors/connectorSecrets";
import {
  defaultFirefliesClientOptions,
  FirefliesClient,
  type FirefliesUser,
} from "@/lib/connectors/firefliesClient";
import { createFirefliesImportGrantsTeardown } from "@/lib/connectors/firefliesImportGrantsApi";
import { syncFireflies } from "@/lib/connectors/firefliesSync";
import { GranolaClient } from "@/lib/connectors/granolaClient";
import { granolaConnectorEnabled } from "@/lib/connectors/granolaFeature";
import { GRANOLA_CSV_STRINGS } from "@/lib/connectors/granolaCsvStrings";
import { GRANOLA_PLAN_INACTIVE, GRANOLA_SYNC_FAILED } from "@/lib/connectors/granolaStatus";
import { saveGranolaConnection, syncGranola } from "@/lib/connectors/granolaSync";
import { GmeetClient } from "@/lib/connectors/gmeetClient";
import {
  capacitorNativeOAuthPorts,
  googleAuthorizeSurface,
  nativeGoogleOAuthEnabled,
  nativeOAuthState,
  startNativeOAuth,
  usesSystemBrowserOAuth,
  type NativeOAuthAttempt,
  type NativeOAuthPorts,
} from "@/lib/connectors/googleOAuthNative";
import { secretsAvailable, SECRETS_UNAVAILABLE_IN_APP_MESSAGE } from "@/lib/openkeyNative";
import { appPlatform } from "@/lib/platform";
import { cancelDesktopGoogleOAuth, encodeDesktopRefreshToken, googleRefreshGrant, startDesktopGoogleOAuth } from "@/lib/connectors/googleOAuthDesktop";
import { popupOAuthState } from "@/lib/connectors/googleOAuthState";
import { clearSameTabReturn, pendingSameTabReturn, sameTabState, saveSameTabVerifier } from "@/lib/connectors/googleOAuthSameTab";
import {
  GOOGLE_CALENDAR_LINK_PURPOSE,
  readCalendarLinkStatus,
  saveCalendarLinkConnection,
} from "@/lib/connectors/googleCalendarLink";
import { calendarLinkingEnabled } from "@/lib/calendarLink/calendarLinkFeature";
import { calendarLinkRunner } from "@/lib/calendarLink/linkRunner";
import {
  isGmeetNotesSyncInFlight,
  onGmeetNotesProgress,
  onGmeetNotesSettled,
  syncGoogleMeet,
  type GmeetNotesSettled,
  type GmeetSyncError,
  type GmeetSyncProgress,
  type GmeetSyncStore,
  type GmeetSyncSummary,
} from "@/lib/connectors/gmeetSync";
import { getGmeetMeetingCount, onGmeetMeetingCount } from "@/lib/connectors/gmeetLiveCount";
import {
  createGmeetSyncLogRecorder,
  gmeetSyncProgressPercent,
  summarizeGmeetSyncResult,
  type GmeetSyncLogRecorder,
  type GmeetSyncStage,
} from "@/lib/connectors/gmeetSyncLog";
import { resolveDiagnosticBuildInfo } from "@/lib/buildInfo";
import { useOriginMoveDeferral } from "@/shell/OriginMoveNotice";
import {
  GOOGLE_MEET_CONSENT_COPY,
  GOOGLE_CALENDAR_AUTOJOIN_CONSENT_COPY,
  GOOGLE_CALENDAR_LINK_CONSENT_COPY,
  CALENDAR_LINK_UNAVAILABLE_COPY,
  GOOGLE_TESTING_MODE_REAUTH_COPY,
  transcriptAwareConsentCopy,
  type BackgroundSyncConsentCopy,
} from "@/lib/connectors/consentCopy";
import { subscribeTranscriptConsent, transcriptConsentState } from "@/lib/transcriptDeliveryState";
import {
  disconnectRetry,
  disconnectStatusMessage,
  initialDisconnectProgress,
  runDisconnect,
  type DisconnectDeps,
  type DisconnectMode,
  type DisconnectProgress,
  type DisconnectStep,
  type DisconnectWebhooks,
} from "@/lib/connectors/connectorLifecycle";
import type {
  ConnectorDescriptor,
  SyncProgress,
  SyncResult,
} from "@/lib/connectors/types";
import {
  readBackgroundDrainGeneration,
  removeBackgroundDrainConnectorRecord,
} from "./useBackgroundDrain";
import {
  GMEET_CONNECTOR_ID,
  mintGmeetAccessToken,
} from "./useGmeetSessionSync";

const FIREFLIES_API_KEY_URL =
  "https://app.fireflies.ai/integrations/custom/fireflies";

/** Where a user removes TinyChat themselves if our upstream revoke ever fails. */
const GOOGLE_THIRD_PARTY_ACCESS_URL =
  "https://myaccount.google.com/permissions";

const GOOGLE_OAUTH_START_PATH = "/api/connectors/google/oauth/start";
const GOOGLE_OAUTH_EXCHANGE_PATH = "/api/connectors/google/oauth/exchange";
const GOOGLE_OAUTH_REVOKE_PATH = "/api/connectors/google/oauth/revoke";

// `createApiClient`'s CSRF header, spelled here for the same reason
// `webhooksApi.ts` spells it: the constants are not exported from
// `@tinyboilerplate/client`.
const REQUEST_HEADER_NAME = "X-Requested-With";
const REQUEST_HEADER_VALUE = "XMLHttpRequest";

/**
 * G3 GATE (plan §2b) — the testing-mode weekly re-auth caveat.
 *
 * The copy EXISTS now and renders from one flag, because G3 requires it live in
 * the dialog before the Google app opens beyond the team. It ships hidden: in
 * internal mode Google does not expire the token weekly, and showing a warning
 * that is currently false is its own kind of dishonesty. Flipping this to
 * `true` is the whole change when the app moves to testing mode.
 */
const SHOW_GOOGLE_TESTING_MODE_CAVEAT: boolean = false;

/** How often the wait-callback phase checks whether the popup went away. */
const POPUP_CLOSED_POLL_MS = 600;

/**
 * Which connect machine a row gets. Driven by the registry id, not by the
 * secret name: the flip commit changes `secretName` on this same row, and this
 * predicate must not move with it.
 */
export function usesOAuthConnect(descriptor: ConnectorDescriptor): boolean {
  return descriptor.id === GMEET_CONNECTOR_ID;
}

// ── Connect ───────────────────────────────────────────────────────────────

type ConnectPhase =
  | "key-entry"
  | "validating"
  | "verified"
  | "saving"
  | "syncing"
  | "done"
  | "error";

interface ConnectErrorState {
  kind:
    | "invalid-key"
    | "network"
    | "storage"
    | "rate-limited"
    | "auth"
    | "unknown";
  message: string;
  retryAfterMs?: number;
}

interface ConnectorConnectDialogProps {
  /** Which Google consent the OAuth machine runs. `calendar-link` saves its own secret and never touches Meet or autojoin. */
  purpose?: "browser" | "autojoin" | "calendar-link";
  tcw: TinyCloudWeb;
  descriptor: ConnectorDescriptor;
  /** Backend session for connectors that proxy requests. */
  backendUrl: string;
  sessionStore: SessionStore;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Granola starts connecting on a valid form submission, not on dialog open. */
  onGranolaConnectingChange?: (connecting: boolean) => void;
  /** Granola: open on the API key step, as a reconnect does. */
  startWithKey?: boolean;
  /** Granola: meetings were imported from a CSV, so the parent can refresh. */
  onImported?: () => void;
  /**
   * Fires after save+sync finishes (both ok and connected-with-error paths)
   * so the parent card can refetch the persisted connection row.
   */
  onConnected: () => void;
}

/** Only connectors with their own credential flow may accept credentials. */
export const ConnectorConnectDialog: FC<ConnectorConnectDialogProps> = (props) => {
  if (usesOAuthConnect(props.descriptor)) return <OAuthConnectDialog {...props} />;
  if (props.descriptor.id === "fireflies") return <FirefliesConnectDialog {...props} />;
  if (props.descriptor.id === "granola" && granolaConnectorEnabled()) {
    return <GranolaConnectDialog {...props} />;
  }
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Connect {props.descriptor.name}</DialogTitle>
          <DialogDescription>This connection is not available yet.</DialogDescription>
        </DialogHeader>
      </DialogContent>
    </Dialog>
  );
};

const GRANOLA_API_KEY_URL = "https://docs.granola.ai/help-center/sharing/integrations/granola-api";
const GRANOLA_KEY_DETAILS = "Your API key is kept in TinyCloud's encrypted secrets. Each sync sends it through the TinyCloud One server to Granola, and that server never stores or logs it.";

const GranolaConnectDialog: FC<ConnectorConnectDialogProps> = ({
  tcw, descriptor, backendUrl, sessionStore, open, onOpenChange, onConnected, onGranolaConnectingChange,
  startWithKey, onImported,
}) => {
  const [phase, setPhase] = useState<Exclude<ConnectPhase, "verified">>("key-entry");
  const [apiKey, setApiKey] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState<SyncProgress | null>(null);
  const [keyOpen, setKeyOpen] = useState(startWithKey === true);
  const [csvBusy, setCsvBusy] = useState(false);
  const [summary, setSummary] = useState<SyncResult | null>(null);
  const inFlight = useRef<AbortController | null>(null);
  useEffect(() => () => {
    inFlight.current?.abort();
    inFlight.current = null;
  }, []);

  const busy = phase === "validating" || phase === "saving" || phase === "syncing";
  const available = secretsAvailable();
  const submit = async () => {
    const key = apiKey.trim();
    if (!open || !available || busy || !key || inFlight.current) return;
    const controller = new AbortController();
    inFlight.current = controller;
    const { signal } = controller;
    const generation = readBackgroundDrainGeneration();
    const isCurrent = () => inFlight.current === controller && generation === readBackgroundDrainGeneration();
    const cancelled = () => signal.aborted || !isCurrent();
    setError(null);
    setPhase("validating");
    onGranolaConnectingChange?.(true);

    try {
      const client = new GranolaClient({ apiKey: key, backendUrl, sessionStore });
      const validated = await client.validateKey(signal);
      if (cancelled()) return;
      if (!validated.ok) {
        setError(validated.error.kind === "invalid-key"
          ? "Granola didn’t accept this key. Check that it’s an active API key, then try again."
          : validated.error.code === "SUBSCRIPTION_INACTIVE"
            ? GRANOLA_PLAN_INACTIVE
            : validated.error.message);
        setPhase("key-entry");
        return;
      }

      setPhase("saving");
      if (!isSecretsUnlocked(tcw) && !(await unlockSecrets<SecretsErr>(tcw)).ok) {
        if (!cancelled()) {
          setError("Couldn't unlock your secrets. Try again.");
          setPhase("key-entry");
        }
        return;
      }
      const saved = await saveGranolaConnection(tcw, key, () => !cancelled());
      if (cancelled()) return;
      if (!saved) {
        setError("Couldn't save the API key. Try again.");
        setPhase("key-entry");
        return;
      }

      setApiKey("");
      setPhase("syncing");
      const webhooks = createConnectorWebhooksClient(backendUrl, { sessionStore });
      const synced = await syncGranola({
        client, tcw, store: connectorStore, signal, isCurrent, onProgress: setProgress,
        checkPurge: (id, timestamp, signal) => webhooks.checkPurge(id, timestamp, "granola", signal),
      });
      if (!isCurrent()) return;
      onConnected();
      if (signal.aborted) {
        onOpenChange(false);
      } else if (synced.ok) {
        setSummary(synced.data);
        setPhase("done");
      } else {
        setError(synced.error.message);
        setPhase("error");
      }
    } catch {
      if (cancelled()) return;
      setError(GRANOLA_SYNC_FAILED);
      setPhase("key-entry");
    } finally {
      if (isCurrent()) onGranolaConnectingChange?.(false);
      inFlight.current = null;
    }
  };

  const keyStep = phase === "key-entry" || phase === "validating";
  const showKeyForm = available && keyStep && keyOpen;
  const closeBlocked = busy || csvBusy;
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!closeBlocked) onOpenChange(next); }}>
      <DialogContent className="max-h-[90dvh] max-w-md overflow-y-auto" hideCloseButton={closeBlocked}>
        <DialogHeader>
          <DialogTitle>Connect {descriptor.name}</DialogTitle>
          <DialogDescription>{GRANOLA_CSV_STRINGS.dialogDescription}</DialogDescription>
        </DialogHeader>
        {keyStep && (
          <GranolaCsvImport
            tcw={tcw} backendUrl={backendUrl} sessionStore={sessionStore}
            disabled={busy} onBusyChange={setCsvBusy} onImported={onImported}
          />
        )}
        {keyStep && !keyOpen && (
          <section aria-labelledby="granola-auto-heading" className="flex flex-col gap-1 border-t border-border pt-3">
            <strong id="granola-auto-heading" className="text-sm">{GRANOLA_CSV_STRINGS.autoHeading}</strong>
            <p className="text-xs text-muted-foreground">{GRANOLA_CSV_STRINGS.autoPlan}</p>
            <Button type="button" variant="outline" size="sm" className="mt-1 self-start" disabled={csvBusy} onClick={() => setKeyOpen(true)}>
              {GRANOLA_CSV_STRINGS.connectWithKey}
            </Button>
          </section>
        )}
        {!available && keyOpen ? (
          <p className="text-xs text-muted-foreground">{SECRETS_UNAVAILABLE_IN_APP_MESSAGE}</p>
        ) : showKeyForm ? (
          <form id="granola-key-form" className="flex flex-col gap-2" onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}>
            <p className="text-xs text-muted-foreground">{GRANOLA_KEY_DETAILS}</p>
            <label htmlFor="granola-api-key" className="text-sm font-medium">Granola API key</label>
            <input
              id="granola-api-key" type="password" autoComplete="off" spellCheck={false}
              value={apiKey} onChange={(event) => setApiKey(event.target.value)}
              disabled={busy} placeholder="grn_…" aria-invalid={error !== null}
              aria-describedby={error ? "granola-key-help granola-key-error" : "granola-key-help"}
              className="min-h-11 w-full rounded-md border border-border bg-background px-3 py-2 text-body outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60 fine:min-h-0 fine:text-sm"
            />
            <p id="granola-key-help" className="text-xs text-muted-foreground">
              Paste the key from the Granola desktop app: Settings → Connectors → API keys, with “Personal notes” on. API keys need a Granola Business or Enterprise plan.
            </p>
            <p className="text-xs text-muted-foreground">
              <a href={GRANOLA_API_KEY_URL} target="_blank" rel="noreferrer"
                className="inline-flex min-h-11 items-center gap-1 text-primary underline-offset-4 hover:underline fine:min-h-0">
                Where to find your API key
                <ExternalLinkIcon className="size-3" aria-hidden />
              </a>
            </p>
            {error && <p id="granola-key-error" role="alert" className="text-xs text-destructive">{error}</p>}
          </form>
        ) : phase === "saving" ? <SavingPanel />
          : phase === "syncing" ? <SyncingPanel progress={progress} />
          : phase === "done" && summary ? <DonePanel summary={summary} />
          : phase === "error" && error ? <SyncFailedPanel error={{ kind: "network", message: error }} /> : null}
        {(keyOpen || !keyStep) && (
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            {!available || phase === "done" || phase === "error" ? (
              <Button size="sm" onClick={() => onOpenChange(false)}>Done</Button>
            ) : phase === "syncing" ? (
              <Button variant="outline" size="sm" onClick={() => inFlight.current?.abort()}>Stop sync</Button>
            ) : phase !== "saving" ? (
              <>
                <Button variant="outline" size="sm" disabled={busy} onClick={() => onOpenChange(false)}>Cancel</Button>
                <Button type="submit" form="granola-key-form" size="sm" disabled={busy || !apiKey.trim()} className="gap-1.5">
                  {busy && <Loader2Icon className="size-4 animate-spin" aria-hidden />}
                  Continue
                </Button>
              </>
            ) : null}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
};

const FirefliesConnectDialog: FC<ConnectorConnectDialogProps> = ({
  tcw,
  descriptor,
  backendUrl,
  sessionStore,
  open,
  onOpenChange,
  onConnected,
}) => {
  const [phase, setPhase] = useState<ConnectPhase>("key-entry");
  const [apiKey, setApiKey] = useState("");
  const [user, setUser] = useState<FirefliesUser | null>(null);
  const [progress, setProgress] = useState<SyncProgress | null>(null);
  const [summary, setSummary] = useState<SyncResult | null>(null);
  const [error, setError] = useState<ConnectErrorState | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const reset = useCallback(() => {
    setPhase("key-entry");
    setApiKey("");
    setUser(null);
    setProgress(null);
    setSummary(null);
    setError(null);
    abortRef.current = null;
  }, []);

  // Reset every time the dialog is (re)opened — a stale phase from the last
  // run would flash before the parent's onOpenChange lands otherwise.
  useEffect(() => {
    if (!open) reset();
  }, [open, reset]);

  // Block closing during phases that would strand irreversible progress.
  // "saving" is a mid-secrets write; "syncing" is a mid-SQL/KV write loop
  // (sequential — TinyCloud drops concurrent responses).
  const busy =
    phase === "validating" || phase === "saving" || phase === "syncing";

  const handleOpenChange = useCallback(
    (next: boolean) => {
      if (busy) return;
      onOpenChange(next);
    },
    [busy, onOpenChange],
  );

  const handleClose = useCallback(() => {
    if (busy) return;
    onOpenChange(false);
  }, [busy, onOpenChange]);

  const handleContinue = useCallback(async () => {
    setError(null);
    setPhase("validating");
    const client = new FirefliesClient({ apiKey, ...defaultFirefliesClientOptions() });
    const validate = await client.validateKey();
    if (!validate.ok) {
      const kind =
        validate.error.kind === "invalid-key"
          ? "invalid-key"
          : validate.error.kind === "network-error"
            ? "network"
            : "unknown";
      setError({ kind, message: validate.error.message });
      setPhase("key-entry");
      return;
    }
    setUser(validate.data);
    setPhase("verified");
  }, [apiKey]);

  const handleSaveAndSync = useCallback(async () => {
    const generation = readBackgroundDrainGeneration();
    setError(null);
    setPhase("saving");
    if (!isSecretsUnlocked(tcw)) {
      const unlock = await unlockSecrets<SecretsErr>(tcw);
      if (!unlock.ok) {
        setError({
          kind: "storage",
          message: unlock.error?.message ?? "Couldn't open your secrets. Try again.",
        });
        setPhase("verified");
        return;
      }
    }
    const save = await saveConnectorKey<SecretsErr>(tcw, descriptor, apiKey);
    if (!save.ok) {
      setError({
        kind: "storage",
        message: save.error?.message ?? "Could not save API key",
      });
      setPhase("verified");
      return;
    }
    // Save landed — the connector is now "connected" from the store's POV.
    // Any sync failure below leaves the connector connected-with-error; the
    // user can retry via "Sync now" on the card.
    setPhase("syncing");
    setProgress({ phase: "listing", done: 0, total: null });
    const ac = new AbortController();
    abortRef.current = ac;
    let syncRes: Awaited<ReturnType<typeof syncFireflies>>;
    try {
      const client = new FirefliesClient({ apiKey, ...defaultFirefliesClientOptions() });
      syncRes = await syncFireflies({
        client,
        store: connectorStore,
        checkPurge: createConnectorWebhooksClient(backendUrl, { sessionStore }).checkPurge,
        tcw,
        onProgress: setProgress,
        signal: ac.signal,
        isCurrent: () => generation === readBackgroundDrainGeneration(),
        allowMissingConnection: true,
        manualRequest: true,
      });
    } catch (cause) {
      setError({
        kind: "network",
        message: cause instanceof Error ? cause.message : "Fireflies sync failed",
      });
      setPhase("error");
      onConnected();
      return;
    } finally {
      abortRef.current = null;
    }
    // Refresh the parent's row state whether or not sync succeeded — the
    // engine's updateSyncState ran either way.
    onConnected();
    if (!syncRes.ok) {
      const kind =
        syncRes.error.kind === "auth"
          ? "auth"
          : syncRes.error.kind === "rate-limited"
            ? "rate-limited"
            : syncRes.error.kind === "storage"
              ? "storage"
              : "network";
      setError({
        kind,
        message: syncRes.error.message,
        retryAfterMs: syncRes.error.retryAfterMs,
      });
      setPhase("error");
      return;
    }
    setSummary(syncRes.data);
    setPhase("done");
  }, [apiKey, backendUrl, descriptor, onConnected, sessionStore, tcw]);

  const handleStopSync = useCallback(() => {
    abortRef.current?.abort();
  }, []);

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="max-w-md" hideCloseButton={busy}>
        <DialogHeader>
          <DialogTitle>Connect {descriptor.name}</DialogTitle>
          <DialogDescription>
            {descriptor.description} Your API key is stored in TinyCloud’s
            encrypted secrets — never in plain storage or the backend.
          </DialogDescription>
        </DialogHeader>

        {!secretsAvailable() ? (
          <p
            data-testid="api-key-connect-unavailable-in-app"
            className="flex items-start gap-2 rounded-md border border-border bg-muted/30 p-2 text-xs text-muted-foreground"
          >
            <InfoIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden />
            <span>{SECRETS_UNAVAILABLE_IN_APP_MESSAGE}</span>
          </p>
        ) : (
          <>
            {(phase === "key-entry" || phase === "validating") && (
              <KeyEntryPanel
                apiKey={apiKey}
                onChange={setApiKey}
                onSubmit={handleContinue}
                validating={phase === "validating"}
                error={error}
              />
            )}
            {phase === "verified" && user && (
              <VerifiedPanel user={user} error={error} />
            )}
            {phase === "saving" && <SavingPanel />}
            {phase === "syncing" && <SyncingPanel progress={progress} />}
            {phase === "done" && summary && <DonePanel summary={summary} />}
            {phase === "error" && error && <SyncFailedPanel error={error} />}
          </>
        )}

        <ConnectFooter
          phase={phase}
          canContinue={apiKey.trim().length > 0}
          onContinue={handleContinue}
          onSaveAndSync={handleSaveAndSync}
          onClose={handleClose}
          onStopSync={handleStopSync}
        />
      </DialogContent>
    </Dialog>
  );
};

const KeyEntryPanel: FC<{
  apiKey: string;
  onChange: (v: string) => void;
  onSubmit: () => void;
  validating: boolean;
  error: ConnectErrorState | null;
}> = ({ apiKey, onChange, onSubmit, validating, error }) => (
  <form
    className="flex flex-col gap-2"
    onSubmit={(e) => {
      e.preventDefault();
      if (!validating && apiKey.trim().length > 0) onSubmit();
    }}
  >
    <label htmlFor="fireflies-api-key" className="text-sm font-medium">
      Fireflies API key
    </label>
    <input
      id="fireflies-api-key"
      type="password"
      autoComplete="off"
      spellCheck={false}
      value={apiKey}
      onChange={(e) => onChange(e.target.value)}
      disabled={validating}
      placeholder="ff-…"
      // 16px on touch (no iOS focus zoom); compact text with a mouse.
      className="min-h-11 w-full rounded-md border border-border bg-background px-3 py-2 text-body outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60 fine:min-h-0 fine:text-sm"
    />
    <p className="text-xs text-muted-foreground">
      <a
        href={FIREFLIES_API_KEY_URL}
        target="_blank"
        rel="noreferrer"
        className="inline-flex min-h-11 items-center gap-1 text-primary underline-offset-4 hover:underline fine:min-h-0"
      >
        Find your API key here
        <ExternalLinkIcon className="size-3" aria-hidden />
      </a>
    </p>
    {validating && (
      <p className="flex items-center gap-2 text-xs text-muted-foreground">
        <Loader2Icon className="size-3.5 animate-spin" aria-hidden />
        Verifying key with Fireflies…
      </p>
    )}
    {error && !validating && (
      <p role="alert" className="text-xs text-destructive">
        {formatConnectError(error)}
      </p>
    )}
    {/* Hidden submit so Enter on the input triggers the form. The visible
        button lives in the footer. */}
    <button type="submit" className="sr-only" aria-hidden tabIndex={-1}>
      Continue
    </button>
  </form>
);

const VerifiedPanel: FC<{
  user: FirefliesUser;
  error: ConnectErrorState | null;
}> = ({ user, error }) => (
  <div className="flex flex-col gap-3">
    <div className="flex items-start gap-2 rounded-md border border-border bg-muted/30 p-3 text-sm">
      <CheckCircle2Icon
        className="mt-0.5 size-4 text-primary"
        aria-hidden
      />
      <div className="min-w-0">
        <p className="font-medium">Verified with Fireflies</p>
        <p className="truncate text-xs text-muted-foreground">
          Signed in as {user.name ?? user.email ?? "your Fireflies account"}.
        </p>
      </div>
    </div>
    <p className="text-xs text-muted-foreground">
      TinyCloud One may ask you to approve in OpenKey, then saves this key,
      encrypted, and starts the first sync.
    </p>
    {error && (
      <p role="alert" className="text-xs text-destructive">
        {formatConnectError(error)}
      </p>
    )}
  </div>
);

const SavingPanel: FC = () => (
  <div className="flex flex-col items-center gap-2 py-4 text-sm text-muted-foreground">
    <Loader2Icon className="size-5 animate-spin" aria-hidden />
    Saving your API key to encrypted secrets…
  </div>
);

const SyncingPanel: FC<{ progress: SyncProgress | null }> = ({ progress }) => {
  const done = progress?.done ?? 0;
  const total = progress?.total ?? null;
  const label =
    progress?.phase === "listing"
      ? "Finding new meetings…"
      : total != null && total > 0
        ? `Syncing ${done}/${total} meetings…`
        : total === 0
          ? "No new meetings to sync."
          : "Syncing meetings…";
  const pct = total && total > 0 ? Math.round((done / total) * 100) : null;
  return (
    <div className="flex flex-col gap-2 py-2">
      <p className="flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2Icon className="size-4 animate-spin" aria-hidden />
        {label}
      </p>
      {pct != null && (
        <div
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={total ?? 0}
          aria-valuenow={done}
          aria-label="Initial sync progress"
          className="h-2 w-full overflow-hidden rounded-full bg-muted"
        >
          <div
            className="h-full bg-primary transition-[width] duration-200"
            style={{ width: `${pct}%` }}
          />
        </div>
      )}
    </div>
  );
};

const DonePanel: FC<{ summary: SyncResult }> = ({ summary }) => (
  <div className="flex flex-col gap-1 py-2 text-sm">
    <p className="flex items-center gap-2 text-foreground">
      <CheckCircle2Icon className="size-4 text-primary" aria-hidden />
      {summary.added} meeting{summary.added === 1 ? "" : "s"} synced.
    </p>
    {summary.skipped > 0 && (
      <p className="text-muted-foreground">
        Skipped {summary.skipped} already in your space.
      </p>
    )}
    {summary.errors.length > 0 && (
      <details className="mt-1 text-destructive">
        <summary className="cursor-pointer text-xs">
          {summary.errors.length} meeting
          {summary.errors.length === 1 ? "" : "s"} failed to sync. Show details
        </summary>
        <ul className="mt-1 space-y-0.5 pl-4 text-xs">
          {summary.errors.map((e, i) => (
            <li key={i}>{e}</li>
          ))}
        </ul>
      </details>
    )}
  </div>
);

const SyncFailedPanel: FC<{ error: ConnectErrorState }> = ({ error }) => (
  <div className="flex flex-col gap-2 py-2 text-sm">
    <p className="flex items-start gap-2 text-destructive">
      <AlertTriangleIcon className="mt-0.5 size-4 shrink-0" aria-hidden />
      <span>
        Connected, but the initial sync failed: {formatConnectError(error)}
      </span>
    </p>
    <p className="text-xs text-muted-foreground">
      Your API key is saved. Retry from “Sync now” on the Connectors card.
    </p>
  </div>
);

const ConnectFooter: FC<{
  phase: ConnectPhase;
  canContinue: boolean;
  onContinue: () => void;
  onSaveAndSync: () => void;
  onClose: () => void;
  onStopSync: () => void;
}> = ({
  phase,
  canContinue,
  onContinue,
  onSaveAndSync,
  onClose,
  onStopSync,
}) => (
  <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
    {(phase === "key-entry" || phase === "validating") && (
      <>
        <Button
          variant="outline"
          size="sm"
          onClick={onClose}
          disabled={phase === "validating"}
        >
          Cancel
        </Button>
        <Button
          size="sm"
          onClick={onContinue}
          disabled={!canContinue || phase === "validating"}
          className="gap-1.5"
        >
          {phase === "validating" && (
            <Loader2Icon className="size-3.5 animate-spin" aria-hidden />
          )}
          {phase === "validating" ? "Verifying…" : "Continue"}
        </Button>
      </>
    )}
    {phase === "verified" && (
      <>
        <Button variant="outline" size="sm" onClick={onClose}>
          Cancel
        </Button>
        <Button size="sm" onClick={onSaveAndSync}>
          Save &amp; sync
        </Button>
      </>
    )}
    {phase === "saving" && (
      <Button variant="outline" size="sm" disabled className="gap-1.5">
        <Loader2Icon className="size-3.5 animate-spin" aria-hidden />
        Saving…
      </Button>
    )}
    {phase === "syncing" && (
      <Button variant="outline" size="sm" onClick={onStopSync}>
        Stop sync
      </Button>
    )}
    {(phase === "done" || phase === "error") && (
      <Button size="sm" onClick={onClose}>
        Close
      </Button>
    )}
  </div>
);

// ── Connect (OAuth variant) ───────────────────────────────────────────────

type OAuthConnectPhase =
  | "authorize"
  | "wait-callback"
  | "exchange"
  | "save-token"
  | "initial-sync"
  | "finishing"
  | "done"
  | "error";

/**
 * Failure kinds this machine can render. The three Google needs told apart —
 * RECONNECT-NEEDED (`invalid_grant`, a revoked or expired grant), NO-ACCESS
 * (403 — the account cannot see that thing) and SLOW-DOWN (429) — are separate
 * on purpose: Listen flattened them and could not tell a user which of the
 * three had happened. Nothing here ever carries token material: the proxy
 * answers with Google's `error`/`error_description` fields only.
 */
interface OAuthErrorState {
  kind:
    | "popup-blocked"
    | "desktop-error"
    /** Native app only: the system browser could not be opened. */
    | "browser-unavailable"
    /** Native app only: this build doesn't run Google OAuth in the app yet. */
    | "native-unavailable"
    | "crypto-unavailable"
    | "cancelled"
    | "session"
    | "feature-dark"
    /** Google rejected THIS deployment's client credentials, not the user. */
    | "google-credentials"
    | "reconnect-needed"
    | "no-access"
    | "slow-down"
    | "no-refresh-token"
    /** Sync finished without any connector_state row: the card cannot show it connected. */
    | "connection-not-saved"
    /** Calendar linking only: Google returned a grant without the calendar permission. */
    | "calendar-scope"
    /** Calendar linking only: this server does not mount the shared Google OAuth routes. */
    | "calendar-link-unavailable"
    | "storage"
    | "network"
    | "unknown";
  /** Google's own words when we have them, else "". Never rendered alone. */
  message: string;
  retryAfterMs?: number;
}

/** The post-connect, host-only auto-transcription offer (S4, G1: IN). */
interface AutoTranscriptionState {
  status: "idle" | "declined" | "working" | "on" | "not-host" | "failed";
  message?: string;
}

/** Assembled explicitly so a signature drift in connectorStore fails to compile
 *  here rather than at the first sync (same shape `useGmeetSessionSync` builds). */
const GMEET_STORE: GmeetSyncStore = {
  getConnection: connectorStore.getConnection,
  putTranscriptBody: connectorStore.putTranscriptBody,
  upsertMeeting: connectorStore.upsertMeeting,
  isMeetingDeleted: connectorStore.isMeetingDeleted,
  deleteSourceMeeting: connectorStore.deleteSourceMeeting,
  updateSyncState: connectorStore.updateSyncState,
  countMeetings: connectorStore.countMeetings,
  getDriveCursor: connectorStore.getDriveCursor,
  putDriveCursor: connectorStore.putDriveCursor,
  findGmeetNotesAssociation: connectorStore.findGmeetNotesAssociation,
  attachGmeetNotes: connectorStore.attachGmeetNotes,
  removeGmeetNotes: connectorStore.removeGmeetNotes,
  loadGmeetNotesIndex: connectorStore.loadGmeetNotesIndex,
  getDriveProgress: connectorStore.getDriveProgress,
  putDriveProgress: connectorStore.putDriveProgress,
};

const OAuthConnectDialog: FC<ConnectorConnectDialogProps> = ({
  purpose = "browser",
  tcw,
  descriptor,
  backendUrl,
  sessionStore,
  open,
  onOpenChange,
  onConnected,
}) => {
  const [phase, setPhase] = useState<OAuthConnectPhase>("authorize");
  // From the popup to the end of the first sync, this page holds the PKCE verifier and the popup posts back to
  // this origin: a held tinycloud.chat page must not move mid-flow.
  useOriginMoveDeferral(phase !== "authorize" && phase !== "done" && phase !== "error");
  const transcriptConsent = useSyncExternalStore(
    subscribeTranscriptConsent, transcriptConsentState, transcriptConsentState,
  );
  const autojoin = purpose === "autojoin";
  const calendarLink = purpose === "calendar-link";
  const [error, setError] = useState<OAuthErrorState | null>(null);
  const [progress, setProgress] = useState<GmeetSyncProgress | null>(null);
  const [summary, setSummary] = useState<GmeetSyncSummary | null>(null);
  // The run's client-side log (counters only, see gmeetSyncLog.ts) and the
  // bar's running-maximum percentage. Both reset with the dialog.
  const [syncLog, setSyncLog] = useState<GmeetSyncLogRecorder | null>(null);
  // Saved meetings (what the Library shows), live while the background Notes reconcile keeps saving.
  const savedMeetings = useSyncExternalStore(onGmeetMeetingCount, () => getGmeetMeetingCount(tcw), () => getGmeetMeetingCount(tcw));
  const [syncPercent, setSyncPercent] = useState(0);
  const [buildLabel, setBuildLabel] = useState<string | null>(null);
  const [notesProgress, setNotesProgress] = useState<GmeetSyncProgress | null>(null);
  const [notesSettled, setNotesSettled] = useState<GmeetNotesSettled | null>(null);
  const [canRetrySync, setCanRetrySync] = useState(false);
  const [autoTranscription, setAutoTranscription] = useState<AutoTranscriptionState>({
    status: "idle",
  });
  const [meetingCode, setMeetingCode] = useState("");

  // Everything below is memory-only for the life of this dialog, and cleared on
  // close. The verifier in particular NEVER leaves this module — the code that
  // rides postMessage is useless without it.
  const popupRef = useRef<Window | null>(null);
  const stateRef = useRef<string | null>(null);
  const verifierRef = useRef<string | null>(null);
  const desktopRedirectUriRef = useRef<string | null>(null);
  const codeHandledRef = useRef(false);
  const accessTokenRef = useRef<string | null>(null);
  const refreshTokenRef = useRef<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  // Unsubscribes from the deferred Notes reconcile's live progress and outcome.
  const stopNotesWatchRef = useRef<(() => void) | null>(null);
  // Native app only: the system-browser attempt in flight (the popup's twin).
  const nativeAttemptRef = useRef<NativeOAuthAttempt | null>(null);
  // Native app only: bumped by every new click, cancel, reset and unmount. An
  // attempt re-checks it after each await, so one that was abandoned while it
  // was minting or waiting on /autojoin/begin never opens a browser.
  const nativeGenerationRef = useRef(0);

  const closePopup = useCallback(() => {
    const popup = popupRef.current;
    popupRef.current = null;
    if (popup !== null && !popup.closed) popup.close();
  }, []);

  const cancelNativeAttempt = useCallback(() => {
    nativeGenerationRef.current += 1;
    const attempt = nativeAttemptRef.current;
    nativeAttemptRef.current = null;
    attempt?.cancel();
  }, []);

  const reset = useCallback(() => {
    closePopup();
    cancelNativeAttempt();
    if (appPlatform() === "tauri") cancelDesktopGoogleOAuth();
    // A closed dialog leaves nothing in flight either: the "done" phase is
    // closable while the auto-transcription PATCH is still running, and a
    // request nobody is waiting on should not outlive the surface that made it.
    abortRef.current?.abort();
    setPhase("authorize");
    setError(null);
    setProgress(null);
    setSummary(null);
    setSyncLog(null);
    setSyncPercent(0);
    setNotesProgress(null);
    setNotesSettled(null);
    setCanRetrySync(false);
    setAutoTranscription({ status: "idle" });
    setMeetingCode("");
    stateRef.current = null;
    verifierRef.current = null;
    desktopRedirectUriRef.current = null;
    accessTokenRef.current = null;
    refreshTokenRef.current = null;
    codeHandledRef.current = false;
    abortRef.current = null;
    stopNotesWatchRef.current?.();
    stopNotesWatchRef.current = null;
  }, [cancelNativeAttempt, closePopup]);

  // Same contract as the API-key machine: a closed dialog holds no state, and
  // here that also means no stranded popup and no token left in memory.
  useEffect(() => {
    if (!open) reset();
  }, [open, reset]);

  // Build provenance for the copied sync log, resolved ahead of the click so
  // the clipboard write stays inside the user gesture.
  useEffect(() => {
    let cancelled = false;
    resolveDiagnosticBuildInfo(appPlatform()).then(
      (label) => { if (!cancelled) setBuildLabel(label); },
      () => {},
    );
    return () => { cancelled = true; };
  }, []);

  // An unmount mid-attempt must not leave native listeners behind.
  useEffect(() => () => {
    stopNotesWatchRef.current?.();
    stopNotesWatchRef.current = null;
    const sync = abortRef.current;
    abortRef.current = null;
    sync?.abort();
    cancelNativeAttempt();
    if (appPlatform() === "tauri") cancelDesktopGoogleOAuth();
  }, [cancelNativeAttempt]);

  const busy =
    phase === "exchange" || phase === "save-token" || phase === "initial-sync" || phase === "finishing";
  // Inside the Exo app: the system browser, or (while this build keeps it off) an
  // explanation in place of "Continue with Google". Never a popup there. Native
  // OpenKey sessions have no vault to hold the refresh token, so the surface is
  // unavailable in the app even when native Google OAuth is enabled.
  const authorizeSurface = secretsAvailable()
    ? appPlatform() === "tauri" ? "system-browser" : googleAuthorizeSurface()
    : "unavailable-in-app";
  const desktopAutojoinUnavailable = autojoin && appPlatform() === "tauri";
  const consentCopy = transcriptAwareConsentCopy(
    autojoin ? GOOGLE_CALENDAR_AUTOJOIN_CONSENT_COPY
      : calendarLink ? GOOGLE_CALENDAR_LINK_CONSENT_COPY : GOOGLE_MEET_CONSENT_COPY,
    transcriptConsent,
  );

  const handleOpenChange = useCallback(
    (next: boolean) => {
      if (busy) return;
      onOpenChange(next);
    },
    [busy, onOpenChange],
  );

  const handleClose = useCallback(() => {
    if (busy) return;
    onOpenChange(false);
  }, [busy, onOpenChange]);

  const failWith = useCallback((next: OAuthErrorState) => {
    setError(next);
    setPhase("error");
  }, []);

  const runInitialSync = useCallback(async (accessToken: string, refreshToken: string) => {
    setPhase("initial-sync");
    setError(null);
    setProgress(null);
    setSummary(null);
    const recorder = createGmeetSyncLogRecorder();
    setSyncLog(recorder);
    // Subscribed now, not in an effect: a fast engine can start the background
    // reconcile before React flushes a passive effect, and its first counts would be lost.
    stopNotesWatchRef.current?.();
    const stopProgress = onGmeetNotesProgress((next) => {
      recorder.record(next);
      setNotesProgress(next);
    });
    const stopSettled = onGmeetNotesSettled((outcome) => {
      recorder.setDiagnostics(outcome.diagnostics);
      recorder.setNotesOutcome(outcome);
      setNotesSettled(outcome);
    });
    stopNotesWatchRef.current = () => { stopProgress(); stopSettled(); };
    setSyncPercent(0);
    setNotesProgress(null);
    setNotesSettled(null);
    const ac = new AbortController();
    abortRef.current = ac;
    // Notes by Gemini keep reconciling after this dialog is done and closed, so
    // the client they run on must not be cut by the dialog's own abort. Until the
    // engine hands the Notes off, Stop / close reach the client as before.
    const clientAc = new AbortController();
    let notesHandedOff = false;
    const forwardAbort = () => { if (!notesHandedOff) clientAc.abort(); };
    ac.signal.addEventListener("abort", forwardAbort, { once: true });
    let notification: Promise<void> | undefined;
    const notifyOnce = () => {
      if (notification) return notification;
      let cleanup: (() => void) | undefined;
      notification = new Promise<void>((resolve, reject) => {
        const stop = () => reject(new Error("Google Meet completion was stopped."));
        const timer = setTimeout(() => reject(new Error("Google Meet completion timed out.")), 10_000);
        ac.signal.addEventListener("abort", stop, { once: true });
        cleanup = () => {
          clearTimeout(timer);
          ac.signal.removeEventListener("abort", stop);
        };
        Promise.resolve().then(() => {
          if (abortRef.current !== ac || ac.signal.aborted) throw new Error("Google Meet completion was stopped.");
          return onConnected();
        }).then(resolve, reject);
      }).finally(() => cleanup?.());
      return notification;
    };
    try {
      const client = new GmeetClient({
        accessToken,
        refreshAccessToken: () => mintGmeetAccessToken({
          backendUrl, sessionStore, refreshToken, signal: clientAc.signal,
        }),
        signal: clientAc.signal,
      });
      const res = await syncGoogleMeet({
        client, store: GMEET_STORE, tcw, signal: ac.signal,
        deferNotes: true,
        onDiagnostics: (diagnostics) => recorder.setDiagnostics(diagnostics),
        onProgress: (next) => {
          if (abortRef.current !== ac || ac.signal.aborted) return;
          recorder.record(next);
          setSyncPercent((previous) => Math.max(previous, gmeetSyncProgressPercent(next)));
          setProgress(next);
          if (next.type === "status" && next.message === "finishing") setPhase("finishing");
          // Owners notify inside the engine deadline; joiners use the same
          // bounded notification after receiving the shared flight's result.
          if (next.type === "complete" || next.type === "error") {
            return notifyOnce();
          }
        },
      });
      notesHandedOff = res.ok && res.data.notesDeferred === true;
      if (abortRef.current !== ac) return;
      recorder.setResult(summarizeGmeetSyncResult(res));
      setPhase("finishing");
      await notifyOnce();
      if (abortRef.current !== ac) return;
      if (!res.ok) {
        if (res.connectionSaved === false) {
          // No connector_state row exists, so the card will not show Google Meet as
          // connected: never claim the connection is kept, offer to connect again.
          setCanRetrySync(false);
          failWith({ kind: "connection-not-saved", message: "" });
          return;
        }
        failWith(fromGmeetSyncError(res.error));
        return;
      }
      if (res.data.aborted || ac.signal.aborted) {
        failWith({ kind: "network", message: "Sync was stopped. Saved meetings are kept. Retry to finish syncing." });
        return;
      }
      setSummary(res.data);
      setPhase("done");
    } catch {
      if (abortRef.current === ac) {
        recorder.setResult({ kind: "unknown", connectionSaved: null, notesDeferred: false });
        await notifyOnce().catch(() => {});
      }
      if (abortRef.current === ac) {
        failWith({ kind: "unknown", message: "Saved meetings are kept. Retry to finish syncing." });
      }
    } finally {
      if (abortRef.current === ac) abortRef.current = null;
      ac.abort();
    }
  }, [backendUrl, failWith, onConnected, sessionStore, tcw]);

  const handleRetrySync = useCallback(() => {
    const accessToken = accessTokenRef.current;
    const refreshToken = refreshTokenRef.current;
    if (!canRetrySync || accessToken === null || refreshToken === null || abortRef.current !== null) return;
    void runInitialSync(accessToken, refreshToken);
  }, [canRetrySync, runInitialSync]);

  /** save-token → initial-sync. Reached only with both tokens in hand. */
  const saveAndSync = useCallback(
    async (accessToken: string, refreshToken: string) => {
      setPhase("save-token");
      if (!isSecretsUnlocked(tcw)) {
        const unlock = await unlockSecrets<SecretsErr>(tcw);
        if (!unlock.ok) {
          failWith({
            kind: "storage",
            message: unlock.error?.message ?? "Couldn't open your secrets. Try again.",
          });
          return;
        }
      }
      // The registry row names the secret; this file never spells it. That is
      // what lets the flip commit change WHAT is stored without touching here.
      const storedRefreshToken = desktopRedirectUriRef.current
        ? encodeDesktopRefreshToken(refreshToken) : refreshToken;
      const save = await saveConnectorKey<SecretsErr>(tcw, descriptor, storedRefreshToken);
      if (!save.ok) {
        failWith({
          kind: "storage",
          message: save.error?.message ?? "Could not save the Google connection",
        });
        return;
      }

      setCanRetrySync(true);
      await runInitialSync(accessToken, storedRefreshToken);
    },
    [descriptor, failWith, runInitialSync, tcw],
  );

  /**
   * Calendar linking's finish. The token goes to linking's own vault secret through
   * `saveCalendarLinkConnection`: nothing here writes the Google Meet secret, syncs Meet or calls an
   * autojoin route. Linking the existing notes runs on its own; the dialog does not wait for it.
   */
  const finishCalendarLink = useCallback(async (refreshToken: string, scope: unknown, grant: unknown) => {
    setPhase("save-token");
    if (!isSecretsUnlocked(tcw)) {
      const unlock = await unlockSecrets<SecretsErr>(tcw);
      if (!unlock.ok) {
        failWith({ kind: "storage", message: unlock.error?.message ?? "Could not unlock secrets" });
        return;
      }
    }
    const saved = await saveCalendarLinkConnection(tcw, {
      refreshToken,
      desktop: desktopRedirectUriRef.current !== null,
      scope: typeof scope === "string" ? scope : undefined,
      grant,
    });
    if (!saved.ok) {
      failWith(saved.reason === "scope"
        ? { kind: "calendar-scope", message: "" }
        : { kind: "storage", message: saved.message
          ?? (saved.reason === "locked" ? "Could not unlock secrets" : "Could not save the calendar link") });
      return;
    }
    void calendarLinkRunner({ tcw, backendUrl, sessionStore })?.backfill().catch(() => {});
    onConnected();
    onOpenChange(false);
  }, [backendUrl, failWith, onConnected, onOpenChange, sessionStore, tcw]);

  /**
   * Calendar autojoin's finish. The server already holds the Calendar-only credential, so this
   * only confirms setup. The browser keeps no autojoin token: nothing here writes the Google
   * Meet secret or syncs Meet, and the Meet connection is left exactly as it was.
   */
  const finishAutojoin = useCallback(async (setupId: string | undefined) => {
    if (!setupId) { failWith({ kind: "unknown", message: "Calendar setup did not complete." }); return; }
    try {
      const enabled = await fetch(`${backendUrl}/api/connectors/google/autojoin/enable`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${sessionStore.getToken()}`,
          [REQUEST_HEADER_NAME]: REQUEST_HEADER_VALUE },
        body: JSON.stringify({ setupId }),
      });
      if (!enabled.ok) { failWith(await readGoogleProxyError(enabled)); return; }
    } catch { failWith({ kind: "network", message: "" }); return; }
    onConnected();
    onOpenChange(false);
  }, [backendUrl, failWith, onConnected, onOpenChange, sessionStore]);

  /**
   * The exchange. Tokens arrive HERE and nowhere else — an authenticated XHR
   * response the popup never sees.
   */
  const runExchange = useCallback(
    async (code: string) => {
      setPhase("exchange");
      const verifier = verifierRef.current;
      const transactionState = stateRef.current;
      // Single-use, whatever happens next: a verifier that outlives its code is
      // a replay waiting for a second postMessage.
      verifierRef.current = null;
      stateRef.current = null;
      if (verifier === null) {
        failWith({ kind: "unknown", message: "" });
        return;
      }
      const bearer = sessionStore.getToken();
      if (!bearer || sessionStore.isExpired()) {
        failWith({ kind: "session", message: "" });
        return;
      }

      let response: Response;
      try {
        response = await fetch(`${backendUrl}${autojoin ? "/api/connectors/google/autojoin/exchange" : GOOGLE_OAUTH_EXCHANGE_PATH}`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${bearer}`,
            [REQUEST_HEADER_NAME]: REQUEST_HEADER_VALUE,
          },
          body: JSON.stringify({ code, verifier, ...(autojoin ? { state: transactionState } : {}),
            ...(calendarLink ? { purpose: GOOGLE_CALENDAR_LINK_PURPOSE } : {}),
            ...(desktopRedirectUriRef.current ? { desktopRedirectUri: desktopRedirectUriRef.current } : {}) }),
        });
      } catch {
        // Deliberately not narrated with the thrown message: a transport error
        // can echo the request, and this one carried an authorization code.
        failWith({ kind: "network", message: "" });
        return;
      }
      if (!response.ok) {
        const failure = await readGoogleProxyError(response);
        // A dark route is the shared Google OAuth flag being off, which is not about Google Meet here.
        failWith(calendarLink && failure.kind === "feature-dark"
          ? { kind: "calendar-link-unavailable", message: "" } : failure);
        return;
      }

      let payload: { access_token?: unknown; refresh_token?: unknown; setupId?: unknown; scope?: unknown; grant?: unknown };
      try {
        payload = (await response.json()) as typeof payload;
      } catch {
        failWith({ kind: "unknown", message: "" });
        return;
      }
      if (autojoin) {
        // The autojoin token stays on the server. Do not read, keep or save it here.
        await finishAutojoin(typeof payload.setupId === "string" ? payload.setupId : undefined);
        return;
      }
      if (calendarLink) {
        const linkToken = typeof payload.refresh_token === "string" ? payload.refresh_token : "";
        if (linkToken.length === 0) {
          failWith({ kind: "no-refresh-token", message: "" });
          return;
        }
        // Kept out of the Meet token refs: this token is never used for a Meet sync or retry.
        await finishCalendarLink(linkToken, payload.scope, payload.grant);
        return;
      }
      const accessToken =
        typeof payload.access_token === "string" ? payload.access_token : "";
      const refreshToken =
        typeof payload.refresh_token === "string" ? payload.refresh_token : "";
      if (accessToken.length === 0 || refreshToken.length === 0) {
        // `prompt=consent` is supposed to make this impossible; when it happens
        // anyway there is nothing to save, so we say so instead of half-connecting.
        failWith({ kind: "no-refresh-token", message: "" });
        return;
      }
      accessTokenRef.current = accessToken;
      refreshTokenRef.current = desktopRedirectUriRef.current
        ? encodeDesktopRefreshToken(refreshToken) : refreshToken;
      await saveAndSync(accessToken, refreshToken);
    },
    [autojoin, backendUrl, calendarLink, failWith, finishAutojoin, finishCalendarLink, saveAndSync, sessionStore],
  );
  // The native return arrives after an app round trip; it reads the latest exchange.
  const runExchangeRef = useRef(runExchange);
  useEffect(() => {
    runExchangeRef.current = runExchange;
  }, [runExchange]);

  useEffect(() => {
    if (!open) return;
    const returned = pendingSameTabReturn();
    if (!returned) return;
    clearSameTabReturn(returned.state);
    if (returned.error || !returned.code) {
      setError({ kind: "cancelled", message: "" });
      return;
    }
    stateRef.current = returned.state;
    verifierRef.current = returned.verifier;
    codeHandledRef.current = true;
    void runExchangeRef.current(returned.code);
  }, [open]);

  const handleSameTabAuthorize = useCallback(() => {
    void (async () => {
      try {
        const state = sameTabState(window.location.pathname, randomUrlSafeToken(24));
        const verifier = randomUrlSafeToken(32);
        const challenge = await pkceChallengeS256(verifier);
        saveSameTabVerifier(state, verifier, autojoin ? "autojoin" : calendarLink ? "calendar-link" : "connect");
        if (autojoin) {
          const begun = await beginAutojoinAuthorization({ backendUrl, sessionStore, state, challenge });
          if (!begun.ok) { setError(begun.error); return; }
          window.location.assign(begun.authorizationUrl);
        } else {
          window.location.assign(`${backendUrl}${GOOGLE_OAUTH_START_PATH}?${new URLSearchParams({ state, challenge,
            ...(calendarLink ? { purpose: GOOGLE_CALENDAR_LINK_PURPOSE } : {}) })}`);
        }
      } catch {
        setError({ kind: "crypto-unavailable", message: "" });
      }
    })();
  }, [autojoin, backendUrl, calendarLink, sessionStore]);

  /**
   * The native app's authorize (TC-521): no popup, so nothing has to happen
   * synchronously. Same state/verifier/challenge minting and the same refs as
   * the web branch; the only differences are the `native.` state tag that tells
   * the backend to return through the app's deep link, and that the return
   * arrives as an app URL instead of a postMessage. The attempt re-checks the
   * state; this side re-checks `codeHandledRef`, so a code is exchanged once.
   */
  const authorizeInSystemBrowser = useCallback((ports: NativeOAuthPorts) => {
    setError(null);
    cancelNativeAttempt();
    const generation = nativeGenerationRef.current;
    const current = () => nativeGenerationRef.current === generation;
    codeHandledRef.current = false;
    setPhase("wait-callback");

    void (async () => {
      let state: string;
      let verifier: string;
      let challenge: string;
      try {
        state = nativeOAuthState(randomUrlSafeToken(24));
        verifier = randomUrlSafeToken(32);
        challenge = await pkceChallengeS256(verifier);
      } catch {
        if (!current()) return;
        setPhase("authorize");
        setError({ kind: "crypto-unavailable", message: "" });
        return;
      }
      if (!current()) return;
      stateRef.current = state;
      verifierRef.current = verifier;
      let url = `${backendUrl}${GOOGLE_OAUTH_START_PATH}` +
        `?state=${encodeURIComponent(state)}&challenge=${encodeURIComponent(challenge)}` +
        (calendarLink ? `&purpose=${GOOGLE_CALENDAR_LINK_PURPOSE}` : "");
      if (autojoin) {
        const begun = await beginAutojoinAuthorization({ backendUrl, sessionStore, state, challenge });
        if (!current()) return;
        if (!begun.ok) {
          if (stateRef.current === state) failWith(begun.error);
          return;
        }
        url = begun.authorizationUrl;
      }
      // Cancelled, closed, unmounted, or superseded by another click while we were minting.
      if (!current() || codeHandledRef.current || stateRef.current !== state) return;
      nativeAttemptRef.current = startNativeOAuth({
        ports,
        url,
        expectedState: state,
        onOutcome: (outcome) => {
          nativeAttemptRef.current = null;
          if (codeHandledRef.current) return;
          if (outcome.kind === "code") {
            codeHandledRef.current = true;
            // Through the ref: the user may have been in the browser long enough
            // for tcw/sessionStore (and so runExchange) to change.
            void runExchangeRef.current(outcome.code);
            return;
          }
          setPhase("authorize");
          setError({ kind: outcome.kind, message: "" });
        },
      });
    })();
  }, [autojoin, backendUrl, calendarLink, cancelNativeAttempt, failWith, sessionStore]);

  /**
   * The click handler, and the reason it is not async: `window.open` must be
   * called in the same task as the user gesture or the browser blocks it. The
   * popup is opened blank, THEN navigated once the PKCE challenge is computed.
   */
  const handleAuthorize = useCallback(() => {
    if (appPlatform() === "tauri") {
      setError(null);
      cancelNativeAttempt();
      const generation = nativeGenerationRef.current;
      codeHandledRef.current = false;
      setPhase("wait-callback");
      void (async () => {
        try {
          const state = randomUrlSafeToken(24);
          const verifier = randomUrlSafeToken(32);
          const challenge = await pkceChallengeS256(verifier);
          if (nativeGenerationRef.current !== generation) return;
          stateRef.current = state;
          verifierRef.current = verifier;
          if (autojoin) throw new Error("Enable Calendar autojoin from TinyCloud One on the web.");
          const bearer = sessionStore.getToken();
          if (!bearer || sessionStore.isExpired()) { failWith({ kind: "session", message: "" }); return; }
          const code = await startDesktopGoogleOAuth({ backendUrl, bearer, state, challenge,
            onRedirectUri: (uri) => { desktopRedirectUriRef.current = uri; },
            ...(calendarLink ? { purpose: GOOGLE_CALENDAR_LINK_PURPOSE } : {}) });
          if (nativeGenerationRef.current !== generation || codeHandledRef.current) return;
          codeHandledRef.current = true;
          void runExchangeRef.current(code);
        } catch (error) {
          if (nativeGenerationRef.current !== generation) return;
          setPhase("authorize");
          setError({ kind: "desktop-error", message: error instanceof Error ? error.message :
            typeof error === "string" ? error : "Could not complete Google sign-in." });
        }
      })();
      return;
    }
    // The Exo native app has no popup and Google refuses its WebView: system browser,
    // once this build allows it (the private-use return needs a claimed https link first).
    const nativePorts = capacitorNativeOAuthPorts();
    if (nativePorts !== null) {
      if (!secretsAvailable() || !nativeGoogleOAuthEnabled()) {
        setError({ kind: "native-unavailable", message: "" });
        return;
      }
      authorizeInSystemBrowser(nativePorts);
      return;
    }
    setError(null);
    codeHandledRef.current = false;
    const popup = window.open(
      "about:blank",
      "tinychat-google-oauth",
      "popup=yes,width=520,height=680",
    );
    if (popup === null) {
      setError({ kind: "popup-blocked", message: "" });
      return;
    }
    popupRef.current = popup;
    setPhase("wait-callback");

    void (async () => {
      let state: string;
      let verifier: string;
      let challenge: string;
      try {
        state = popupOAuthState(randomUrlSafeToken(24));
        verifier = randomUrlSafeToken(32);
        challenge = await pkceChallengeS256(verifier);
      } catch {
        closePopup();
        setPhase("authorize");
        setError({ kind: "crypto-unavailable", message: "" });
        return;
      }
      stateRef.current = state;
      verifierRef.current = verifier;
      let url = `${backendUrl}${GOOGLE_OAUTH_START_PATH}` +
        `?state=${encodeURIComponent(state)}&challenge=${encodeURIComponent(challenge)}` +
        (calendarLink ? `&purpose=${GOOGLE_CALENDAR_LINK_PURPOSE}` : "");
      if (autojoin) {
        const bearer = sessionStore.getToken();
        if (!bearer || sessionStore.isExpired()) { closePopup(); failWith({ kind: "session", message: "" }); return; }
        try {
          const begun = await fetch(`${backendUrl}/api/connectors/google/autojoin/begin`, {
            method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${bearer}`,
              [REQUEST_HEADER_NAME]: REQUEST_HEADER_VALUE },
            body: JSON.stringify({ state, challenge, consent: true }),
          });
          if (!begun.ok) { closePopup(); failWith(await readGoogleProxyError(begun)); return; }
          const payload = await begun.json() as { authorizationUrl: string };
          url = payload.authorizationUrl;
        } catch { closePopup(); failWith({ kind: "network", message: "" }); return; }
      }
      if (codeHandledRef.current || popupRef.current !== popup) return;
      try {
        popup.location.href = url;
      } catch {
        closePopup();
        setPhase("authorize");
        setError({ kind: "cancelled", message: "" });
      }
    })();
  }, [autojoin, authorizeInSystemBrowser, backendUrl, calendarLink, cancelNativeAttempt, closePopup, failWith, sessionStore]);

  /**
   * The callback listener, live only while we are waiting for one.
   *
   * Two checks, both required: the event's ORIGIN must be the backend that
   * served the callback page, and the payload's `state` must be the one this
   * click minted. Anything else on the bus is ignored silently — a page that
   * shouts at every message is a page that can be talked into an exchange.
   */
  useEffect(() => {
    if (phase !== "wait-callback") return;
    const expectedOrigin = originOf(backendUrl);

    const onMessage = (event: MessageEvent) => {
      if (expectedOrigin === null || event.origin !== expectedOrigin) return;
      const data = event.data as { code?: unknown; state?: unknown } | null;
      if (data === null || typeof data !== "object") return;
      const { code, state } = data;
      if (typeof code !== "string" || typeof state !== "string") return;
      if (stateRef.current === null || state !== stateRef.current) return;
      if (codeHandledRef.current) return;
      // Set synchronously: the popup closes itself right after posting, and the
      // closed-poll below must not overwrite a completed flow with "cancelled".
      codeHandledRef.current = true;
      closePopup();
      void runExchange(code);
    };
    window.addEventListener("message", onMessage);

    // Closed without completing = the user changed their mind (or Google's
    // consent screen was dismissed). A cancel, not a failure.
    const timer = window.setInterval(() => {
      if (codeHandledRef.current) return;
      const popup = popupRef.current;
      if (popup === null || !popup.closed) return;
      popupRef.current = null;
      setPhase("authorize");
      setError({ kind: "cancelled", message: "" });
    }, POPUP_CLOSED_POLL_MS);

    return () => {
      window.removeEventListener("message", onMessage);
      window.clearInterval(timer);
    };
  }, [backendUrl, closePopup, phase, runExchange]);

  const handleCancelAuthorize = useCallback(() => {
    codeHandledRef.current = true;
    closePopup();
    cancelNativeAttempt();
    if (appPlatform() === "tauri") cancelDesktopGoogleOAuth();
    stateRef.current = null;
    verifierRef.current = null;
    setPhase("authorize");
    setError(null);
  }, [cancelNativeAttempt, closePopup]);

  const handleStopSync = useCallback(() => {
    abortRef.current?.abort();
  }, []);

  /**
   * The host-only offer. A 403 means the signed-in user is not the meeting's
   * host — expected, and rendered as a calm note rather than an error, because
   * nothing is broken and nothing needs retrying.
   */
  const handleEnableAutoTranscription = useCallback(async () => {
    const accessToken = accessTokenRef.current;
    const refreshToken = refreshTokenRef.current;
    const target = meetingCode.trim();
    if (accessToken === null || refreshToken === null || target.length === 0) return;
    setAutoTranscription({ status: "working" });
    // Same handle the sync phase uses — `reset()` aborts it, so closing the
    // dialog mid-PATCH cancels the request instead of stranding it.
    const ac = new AbortController();
    abortRef.current = ac;
    const client = new GmeetClient({
      accessToken,
      refreshAccessToken: () =>
        mintGmeetAccessToken({
          backendUrl,
          sessionStore,
          refreshToken,
          signal: ac.signal,
        }),
      signal: ac.signal,
    });
    const res = await client.patchSpaceAutoTranscription(target);
    // A swapped-out handle means `reset()` ran while the PATCH was in flight:
    // it already cleared this state, and there is no longer anyone to tell.
    if (abortRef.current !== ac) return;
    abortRef.current = null;
    if (res.ok) {
      setAutoTranscription({ status: "on" });
      return;
    }
    if (res.reason === "not-host") {
      setAutoTranscription({ status: "not-host" });
      return;
    }
    setAutoTranscription({ status: "failed", message: res.error.message });
  }, [backendUrl, meetingCode, sessionStore]);

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="max-w-md" hideCloseButton={busy}>
        <DialogHeader>
          <DialogTitle>{consentCopy.heading}</DialogTitle>
        </DialogHeader>

        {phase === "authorize" && authorizeSurface === "unavailable-in-app" && <NativeUnavailablePanel />}
        {phase === "authorize" && desktopAutojoinUnavailable && (
          <p className="text-xs text-muted-foreground">Enable Calendar autojoin from TinyCloud One on the web.</p>
        )}
        {phase === "authorize" && authorizeSurface !== "unavailable-in-app" && !desktopAutojoinUnavailable && (
          <AuthorizePanel copy={consentCopy} error={error} />
        )}
        {phase === "wait-callback" && <WaitCallbackPanel systemBrowser={appPlatform() === "tauri" || usesSystemBrowserOAuth()} />}
        {phase === "exchange" && (
          <OAuthStepPanel label="Finishing the Google sign-in…" />
        )}
        {phase === "save-token" && (
          <OAuthStepPanel label="Saving your Google connection to encrypted secrets…" />
        )}
        {(phase === "initial-sync" || phase === "finishing") && (
          <GmeetSyncingPanel
            progress={progress}
            finishing={phase === "finishing"}
            percent={syncPercent}
            startedAt={syncLog?.startedAt ?? null}
          />
        )}
        {phase === "done" && summary && (
          <GmeetDonePanel
            summary={summary}
            savedMeetings={savedMeetings}
            notes={{
              running: notesSettled === null && isGmeetNotesSyncInFlight(),
              progress: notesProgress,
              settled: notesSettled,
            }}
            autoTranscription={autoTranscription}
            meetingCode={meetingCode}
            onMeetingCodeChange={setMeetingCode}
            onEnable={() => void handleEnableAutoTranscription()}
            onDecline={() => setAutoTranscription({ status: "declined" })}
          />
        )}
        {phase === "error" && error && <OAuthFailedPanel error={error} canRetrySync={canRetrySync} />}
        {syncLog && (phase === "initial-sync" || phase === "finishing" || phase === "done" || phase === "error") && (
          <CopySyncLogButton log={syncLog} build={buildLabel} />
        )}

        <OAuthConnectFooter
          phase={phase}
          canAuthorize={authorizeSurface !== "unavailable-in-app" && !desktopAutojoinUnavailable}
          onAuthorize={handleAuthorize}
          onSameTabAuthorize={error?.kind === "popup-blocked" ? handleSameTabAuthorize : undefined}
          onCancelAuthorize={handleCancelAuthorize}
          onClose={handleClose}
          onStopSync={handleStopSync}
          onRetrySync={canRetrySync ? handleRetrySync : undefined}
        />
      </DialogContent>
    </Dialog>
  );
};

/**
 * The consent surface. `consentCopy.ts` is pinned claim-by-claim against what
 * the backend actually does, so this renderer restates nothing and only
 * resolves the inline `**bold**` / `*em*` markers the copy carries. (The same
 * job `BackgroundSyncSection`'s block does for the webhook-lane texts; its
 * renderer is private to that file and this one is deliberately a copy rather
 * than a shared export, so neither surface can quietly restyle the other's.)
 */
const AuthorizePanel: FC<{
  copy: BackgroundSyncConsentCopy;
  error: OAuthErrorState | null;
}> = ({ copy, error }) => (
  <div className="flex flex-col gap-2">
    <p className="text-xs text-muted-foreground">
      {copy.intro}
      {SHOW_GOOGLE_TESTING_MODE_CAVEAT && ` ${GOOGLE_TESTING_MODE_REAUTH_COPY}`}
    </p>
    {error && (
      <p role="alert" className="text-xs text-destructive">
        {formatOAuthError(error)}
      </p>
    )}
  </div>
);

/** Inside the Exo app while this build keeps Google sign-in off: said up front, nothing offered (TC-522). */
const NativeUnavailablePanel: FC = () => (
  <p
    data-testid="google-connect-unavailable-in-app"
    className="flex items-start gap-2 rounded-md border border-border bg-muted/30 p-2 text-xs text-muted-foreground"
  >
    <InfoIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden />
    <span>{formatOAuthError({ kind: "native-unavailable", message: "" })}</span>
  </p>
);

const WaitCallbackPanel: FC<{ systemBrowser: boolean }> = ({ systemBrowser }) => (
  <div className="flex flex-col gap-2 py-2">
    <p className="flex items-center gap-2 text-sm text-muted-foreground">
      <Loader2Icon className="size-4 animate-spin" aria-hidden />
      {systemBrowser ? "Finish in your browser…" : "Waiting for Google…"}
    </p>
    <p className="text-xs text-muted-foreground">
      {systemBrowser
        ? "Finish signing in and approve the requested permissions in the browser. TinyCloud One comes back here when you’re done."
        : "Finish signing in and approve the requested permissions in the Google window. If you don’t see it, check for a blocked or hidden popup."}
    </p>
  </div>
);

const OAuthStepPanel: FC<{ label: string }> = ({ label }) => (
  <div className="flex flex-col items-center gap-2 py-4 text-sm text-muted-foreground">
    <Loader2Icon className="size-5 animate-spin" aria-hidden />
    {label}
  </div>
);

const GMEET_STAGE_LABEL: Record<GmeetSyncStage, string> = {
  meetings: "Checking meetings",
  "notes-listing": "Listing Docs in Drive",
  notes: "Reconciling Notes by Gemini",
  saving: "Saving sync state",
};

/** Whole seconds since `startedAt`, re-read every second. Reads Date.now() on
 *  each tick, so it follows the clock whatever the timer implementation. */
function useElapsedSeconds(startedAt: number | null): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (startedAt === null) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [startedAt]);
  return startedAt === null ? 0 : Math.max(0, Math.floor((now - startedAt) / 1000));
}

const GmeetSyncingPanel: FC<{
  progress: GmeetSyncProgress | null;
  finishing?: boolean;
  /** Running-maximum percentage (gmeetSyncProgressPercent), so the bar never steps back. */
  percent: number;
  startedAt: number | null;
}> = ({ progress, finishing = false, percent, startedAt }) => {
  const elapsedSeconds = useElapsedSeconds(startedAt);
  const total = progress?.total ?? null;
  const current = progress?.current ?? 0;
  const stage: GmeetSyncStage = progress?.stage ?? "meetings";
  const label = finishing
    ? "Finishing…"
    : progress === null || progress.type === "status"
      ? "Looking for Google Meet recordings…"
      : total !== null && total > 0
        ? `Checking ${current}/${total} meetings…`
        : total === 0
          ? "No Google Meet recordings in the last 30 days."
          : "Syncing meetings…";
  const showBar = finishing || (total !== null && total > 0);
  const notesTotal = progress?.notesTotal;
  return (
    <div className="flex flex-col gap-2 py-2">
      <p className="flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2Icon className="size-4 animate-spin" aria-hidden />
        {label}
      </p>
      {total !== null && total > 0 && (
        <p className="text-xs text-muted-foreground">
          {total} meeting{total === 1 ? "" : "s"} found
        </p>
      )}
      {finishing && (
        <div className="flex flex-col gap-0.5 text-xs text-muted-foreground" role="status">
          {progress === null ? (
            <p>Refreshing your connection…</p>
          ) : (
            <>
              <p>Step: {GMEET_STAGE_LABEL[stage]}</p>
              <p>{current}/{total ?? current} meetings checked</p>
              {progress.docsListed !== undefined && (
                <p>
                  {progress.docsListed} Docs listed
                  {progress.docsMatched !== undefined && ` · ${progress.docsMatched} matched`}
                </p>
              )}
              {notesTotal !== undefined && <p>Notes {progress.notesDone ?? 0}/{notesTotal}</p>}
            </>
          )}
          <p>Elapsed {elapsedSeconds}s</p>
        </div>
      )}
      {showBar && (
        <div
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
          aria-valuetext={`${GMEET_STAGE_LABEL[stage]}, ${percent}%`}
          aria-label={finishing ? "Finishing Google Meet sync" : "Initial sync progress"}
          className="h-2 w-full overflow-hidden rounded-full bg-muted"
        >
          <div
            className={`h-full bg-primary transition-[width] duration-200${stage === "notes-listing" ? " animate-pulse" : ""}`}
            style={{ width: `${percent}%` }}
          />
        </div>
      )}
    </div>
  );
};

/**
 * Copies the run's client log (counters, step names, error kinds; see
 * gmeetSyncLog.ts) as JSON. Without a clipboard it says so, inline.
 */
const CopySyncLogButton: FC<{ log: GmeetSyncLogRecorder; build: string | null }> = ({ log, build }) => {
  const [note, setNote] = useState<string | null>(null);
  const copy = () => {
    const clipboard = typeof navigator === "undefined" ? undefined : navigator.clipboard;
    if (!clipboard || typeof clipboard.writeText !== "function") {
      setNote("Clipboard isn’t available in this browser.");
      return;
    }
    const text = JSON.stringify(log.build({ generatedAt: new Date(), build }), null, 2);
    clipboard.writeText(text).then(
      () => setNote("Sync log copied."),
      () => setNote("Couldn’t copy the sync log."),
    );
  };
  return (
    <div className="flex items-center gap-2">
      <Button type="button" variant="outline" size="sm" onClick={copy}>
        Copy sync log
      </Button>
      {note && <span role="status" className="text-xs text-muted-foreground">{note}</span>}
    </div>
  );
};

/** Where the deferred Notes by Gemini reconcile stands while the Done panel is open. */
interface GmeetNotesStatus {
  running: boolean;
  progress: GmeetSyncProgress | null;
  settled: GmeetNotesSettled | null;
}

const GmeetNotesLine: FC<{ notes: GmeetNotesStatus }> = ({ notes }) => {
  const { running, progress, settled } = notes;
  if (settled !== null) {
    return (
      <p className="text-xs text-muted-foreground" role="status">
        {settled.ok
          ? "Notes by Gemini finished syncing."
          : settled.partial
            ? `${settled.partial.saved} of ${settled.partial.total} Notes saved. Sync now or Full rescan on the Connectors card finishes the rest.`
            : "Notes by Gemini could not finish syncing. The Connectors card shows what happened; Sync now retries."}
      </p>
    );
  }
  if (!running) {
    return (
      <p className="text-xs text-muted-foreground">
        Meetings are saved. Notes by Gemini are no longer syncing in the background; the Connectors card shows how it ended.
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-0.5 text-xs text-muted-foreground" role="status">
      <p>Meetings are saved. Notes by Gemini are still syncing in the background; you can close this.</p>
      {progress?.stage && <p>Step: {GMEET_STAGE_LABEL[progress.stage]}</p>}
      {progress?.docsListed !== undefined && (
        <p>
          {progress.docsListed} Docs listed
          {progress.docsMatched !== undefined && ` · ${progress.docsMatched} matched`}
        </p>
      )}
      {progress?.notesTotal !== undefined && <p>Notes {progress.notesDone ?? 0}/{progress.notesTotal}</p>}
    </div>
  );
};

/**
 * Done — and the one place the coverage cliff has to be said again, because
 * "0 meetings synced" is exactly where a user concludes the connector is
 * broken. D5's tone: name the cause, offer the next step.
 */
const GmeetDonePanel: FC<{
  summary: GmeetSyncSummary;
  /** Saved meetings in the space (Meet recordings and Notes by Gemini); null until counted. */
  savedMeetings: number | null;
  notes: GmeetNotesStatus;
  autoTranscription: AutoTranscriptionState;
  meetingCode: string;
  onMeetingCodeChange: (value: string) => void;
  onEnable: () => void;
  onDecline: () => void;
}> = ({
  summary,
  savedMeetings,
  notes,
  autoTranscription,
  meetingCode,
  onMeetingCodeChange,
  onEnable,
  onDecline,
}) => {
  // `synced` counts Meet recordings this run saved. Notes by Gemini are saved after it, so the line
  // that reads like a total says what it counts and the saved total (live) sits beside it.
  const synced = summary.created + summary.updated;
  const saved = savedMeetings ?? 0;
  return (
    <div className="flex flex-col gap-3 py-2 text-sm">
      <p className="flex items-center gap-2 text-foreground">
        <CheckCircle2Icon className="size-4 text-primary" aria-hidden />
        Google Meet connected · {synced} Meet recording{synced === 1 ? "" : "s"} synced.
      </p>
      {savedMeetings !== null && (
        <p className="text-xs text-muted-foreground" data-testid="gmeet-saved-meetings">
          {saved} meeting{saved === 1 ? "" : "s"} saved in your space so far, including Notes by Gemini.
        </p>
      )}
      {summary.notesDeferred && <GmeetNotesLine notes={notes} />}
      {summary.skipped > 0 && (
        <p className="text-xs text-muted-foreground">
          {summary.skipped} recent meeting{summary.skipped === 1 ? "" : "s"} had no
          finished transcript yet — a transcript can take a while to appear after a
          call ends, and the next sync picks it up.
        </p>
      )}
      {synced === 0 && saved === 0 && !(summary.notesDeferred && notes.running) && (
        <p className="text-xs text-muted-foreground">
          Nothing synced yet. Google only produces a transcript when the meeting’s
          host is on a paid Workspace edition and transcription was on for that
          meeting — and it keeps meeting records for about 30 days. Matching
          Notes by Gemini Docs can also be imported.
        </p>
      )}
      {summary.failed > 0 && (
        <p className="text-xs text-destructive">
          {summary.failed} meeting{summary.failed === 1 ? "" : "s"} failed to sync.
          Retry from “Sync now” on the Connectors card.
        </p>
      )}

      {autoTranscription.status !== "declined" && (
        <div className="flex flex-col gap-2 rounded-md border border-border bg-muted/30 p-3">
          <p className="text-xs font-medium text-foreground">
            Google automatic transcription for meetings you host
          </p>
          <p className="text-xs text-muted-foreground">
            Google can transcribe automatically for a meeting space you host, so
            future calls arrive here without anyone pressing record. Paste the
            meeting code or link — only the meeting’s host can change this.
          </p>
          <div className="flex gap-2">
            <input
              id="gmeet-space-code"
              aria-label="Google Meet meeting code or link"
              value={meetingCode}
              autoComplete="off"
              spellCheck={false}
              disabled={autoTranscription.status === "working"}
              onChange={(e) => onMeetingCodeChange(e.target.value)}
              placeholder="abc-defg-hij"
              // 16px on touch (no iOS focus zoom); compact text with a mouse.
              className="min-h-11 w-full rounded-md border border-border bg-background px-3 py-1.5 text-body outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60 fine:min-h-0 fine:text-xs"
            />
            <Button
              size="sm"
              onClick={onEnable}
              disabled={
                meetingCode.trim().length === 0 ||
                autoTranscription.status === "working"
              }
              className="shrink-0 gap-1.5"
            >
              {autoTranscription.status === "working" && (
                <Loader2Icon className="size-3.5 animate-spin" aria-hidden />
              )}
              Turn on
            </Button>
          </div>
          {autoTranscription.status === "on" && (
            <p className="text-xs text-foreground">
              Transcription is on for that meeting space from now on.
            </p>
          )}
          {autoTranscription.status === "not-host" && (
            <p className="text-xs text-muted-foreground">
              Only the meeting host can change this. Nothing else about your
              connection changed — ask the host, or use a meeting you organize.
            </p>
          )}
          {autoTranscription.status === "failed" && (
            <p role="alert" className="text-xs text-destructive">
              Google didn’t change that setting: {autoTranscription.message}
            </p>
          )}
          <button
            type="button"
            onClick={onDecline}
            className="inline-flex min-h-11 min-w-11 items-center self-start text-xs text-muted-foreground underline-offset-4 hover:underline fine:min-h-0 fine:min-w-0"
          >
            Not now
          </button>
        </div>
      )}
    </div>
  );
};

const OAuthFailedPanel: FC<{ error: OAuthErrorState; canRetrySync: boolean }> = ({ error, canRetrySync }) => (
  <div className="flex flex-col gap-2 py-2 text-sm">
    <p role="alert" className="flex items-start gap-2 text-destructive">
      <AlertTriangleIcon className="mt-0.5 size-4 shrink-0" aria-hidden />
      <span>{canRetrySync && (error.kind === "network" || error.kind === "unknown")
        ? `Sync could not finish. ${error.message}`
        : formatOAuthError(error)}</span>
    </p>
    <p className="text-xs text-muted-foreground">
      {canRetrySync
        ? "Your Google connection and already-saved meetings are kept. Retry to finish syncing without reconnecting."
        : "You can close this and try connecting again."}
    </p>
  </div>
);

const OAuthConnectFooter: FC<{
  /** False inside the Exo app while this build keeps Google sign-in off: Close only. */
  canAuthorize: boolean;
  phase: OAuthConnectPhase;
  onAuthorize: () => void;
  onSameTabAuthorize?: () => void;
  onCancelAuthorize: () => void;
  onClose: () => void;
  onStopSync: () => void;
  onRetrySync?: () => void;
}> = ({ phase, canAuthorize, onAuthorize, onSameTabAuthorize, onCancelAuthorize, onClose, onStopSync, onRetrySync }) => (
  <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
    {phase === "authorize" && !canAuthorize && (
      <Button size="sm" onClick={onClose}>
        Close
      </Button>
    )}
    {phase === "authorize" && canAuthorize && (
      <>
        <Button variant="outline" size="sm" onClick={onClose}>
          Cancel
        </Button>
        {/* Not async, and it must stay that way — see `handleAuthorize`. */}
        <Button size="sm" onClick={onAuthorize}>
          Continue with Google
        </Button>
        {onSameTabAuthorize && <Button size="sm" variant="outline" onClick={onSameTabAuthorize}>Open in this tab</Button>}
      </>
    )}
    {phase === "wait-callback" && (
      <Button variant="outline" size="sm" onClick={onCancelAuthorize}>
        Cancel
      </Button>
    )}
    {(phase === "exchange" || phase === "save-token") && (
      <Button variant="outline" size="sm" disabled className="gap-1.5">
        <Loader2Icon className="size-3.5 animate-spin" aria-hidden />
        Working…
      </Button>
    )}
    {(phase === "initial-sync" || phase === "finishing") && (
      <Button variant="outline" size="sm" onClick={onStopSync}>
        Stop sync
      </Button>
    )}
    {phase === "error" && onRetrySync && (
      <Button size="sm" onClick={onRetrySync}>Retry</Button>
    )}
    {(phase === "done" || phase === "error") && (
      <Button size="sm" onClick={onClose}>
        Close
      </Button>
    )}
  </div>
);

/** Resolves `**strong**` and `*em*` runs. No other markup is interpreted. */
const Emphasized: FC<{ text: string }> = ({ text }) => {
  const parts = text.split(/(\*\*[^*]+\*\*|\*[^*]+\*)/g).filter((p) => p.length > 0);
  return (
    <>
      {parts.map((part, i) => {
        if (part.startsWith("**") && part.endsWith("**")) {
          return (
            <strong key={i} className="font-medium text-foreground">
              {part.slice(2, -2)}
            </strong>
          );
        }
        if (part.startsWith("*") && part.endsWith("*")) {
          return <em key={i}>{part.slice(1, -1)}</em>;
        }
        return <span key={i}>{part}</span>;
      })}
    </>
  );
};

// ── Disconnect ────────────────────────────────────────────────────────────

interface ConnectorDisconnectDialogProps {
  tcw: TinyCloudWeb;
  descriptor: ConnectorDescriptor;
  /**
   * The card's typed companion client. Teardown needs exactly two of its
   * methods — `disable` and `recordPurge`. `DisconnectWebhooks` deliberately
   * does not name the ledger-clearing verb: no disconnect and no reconnect may
   * clear a purge ledger, which is why that method is unreachable from here.
   */
  webhooks: DisconnectWebhooks;
  /** The card's props, handed down. An OAuth connector's teardown revokes
   *  upstream through the authenticated proxy before anything is deleted. */
  backendUrl: string;
  sessionStore: SessionStore;
  /**
   * Whether the companion router is ESTABLISHED to be unmounted, from the
   * card's mount-time probe. Without it a 404 on `POST /purged` or
   * `DELETE /config` is a hard failure, not "nothing to do" — see
   * `connectorLifecycle.DisconnectDeps.featureDark`.
   */
  featureDark?: boolean;
  /** Count of already-synced meetings — drives the "delete N meetings" copy
   *  and hides the checkbox when there is nothing to delete. */
  itemCount: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDisconnected: () => void;
}

export const ConnectorDisconnectDialog: FC<ConnectorDisconnectDialogProps> = ({
  tcw,
  descriptor,
  webhooks,
  backendUrl,
  sessionStore,
  featureDark,
  itemCount,
  open,
  onOpenChange,
  onDisconnected,
}) => {
  const [alsoPurge, setAlsoPurge] = useState(false);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<DisconnectProgress | null>(null);
  // What the upstream revoke did, for the OAuth teardown. Reported, never
  // fatal: a Google that cannot be reached must not trap the user in a
  // connector they asked to remove.
  const [revoke, setRevoke] = useState<UpstreamRevokeState | null>(null);
  // The resume point. Held in a ref as well as in state because the retry
  // handler reads it in the same tick it was written by the failing run.
  const progressRef = useRef<DisconnectProgress | null>(null);
  const oauth = usesOAuthConnect(descriptor);

  // Fresh confirm each time the dialog opens: default "keep data" (purge OFF).
  useEffect(() => {
    if (open) {
      setAlsoPurge(false);
      setRunning(false);
      setProgress(null);
      setRevoke(null);
      progressRef.current = null;
    }
  }, [open]);

  const mode: DisconnectMode = alsoPurge ? "delete-data" : "keep-data";
  // A run that stopped part-way pins its plan: resuming a delete-data teardown
  // as keep-data (or the reverse) would skip steps by name and claim a
  // disconnect that never happened.
  const planLocked = progress !== null;

  const handleOpenChange = useCallback(
    (next: boolean) => {
      if (running) return;
      onOpenChange(next);
    },
    [onOpenChange, running],
  );

  const runTeardown = useCallback(async () => {
    setRunning(true);
    const resume = progressRef.current;
    // A kept grant is not a failure, but the dialog stays open so the owner reads why Google access remains.
    let showRevokeWarning = revoke?.status === "failed" || revoke?.status === "no-token" || revoke?.status === "kept-for-calendar";

    // ONE path, in one order: revoke upstream FIRST (while the token is still
    // readable — `delete-key` is about to wipe it), then the ordered local
    // teardown. Listen's trap was a disconnect that sometimes revoked and
    // sometimes did not, depending on which surface the user used; there is
    // only one surface here and it always tries. A revoke we could not perform
    // is REPORTED and does not stop the teardown: leaving the user connected
    // because Google is down would strand them with the grant AND the data.
    if (oauth && resume === null) {
      const revokeOutcome = await revokeGoogleUpstream({
        tcw,
        descriptor,
        backendUrl,
        sessionStore,
      });
      setRevoke(revokeOutcome);
      showRevokeWarning = revokeOutcome.status === "failed" || revokeOutcome.status === "no-token" || revokeOutcome.status === "kept-for-calendar";
      if (revokeOutcome.status === "locked" || revokeOutcome.status === "server-unavailable") {
        // The one blocking case: without the vault we can neither read the
        // token to revoke nor delete it, so nothing has happened yet and the
        // honest state is "not disconnected, try again".
        setRunning(false);
        return;
      }
    }

    const deps: DisconnectDeps = {
      connectorId: descriptor.id,
      source: descriptor.source,
      mode: resume?.mode ?? mode,
      webhooks: oauth ? NO_DELIVERY_LANE : webhooks,
      featureDark: featureDark === true,
      ...(descriptor.id === "fireflies"
        ? { importGrants: createFirefliesImportGrantsTeardown(tcw, backendUrl, sessionStore) }
        : {}),
      secrets: {
        isUnlocked: () => isSecretsUnlocked(tcw),
        unlock: () => unlockSecrets<SecretsErr>(tcw),
        deleteKey: () => deleteConnectorKey<SecretsErr>(tcw, descriptor),
      },
      store: {
        listKnownSourceIds: () =>
          connectorStore.listKnownSourceIds(tcw, descriptor.source),
        // Wipes meetings + KV bodies + state row.
        purgeConnector: () => connectorStore.purgeConnectorVerified(tcw, descriptor.source),
        clearFirefliesAttempt: () =>
          descriptor.id === "fireflies"
            ? connectorStore.clearFirefliesAttempt(tcw)
            : Promise.resolve({ ok: true, data: undefined }),
        getConnection: () => connectorStore.getConnection(tcw, descriptor.id),
        countMeetings: () => connectorStore.countMeetings(tcw, descriptor.source),
        updateSyncState: (input) => connectorStore.updateSyncState(tcw, input),
      },
    };
    // The webhook half is SKIPPED, not faked: for a connector with no delivery
    // lane there is no queue to stop and no tombstone that could suppress
    // anything, so those two steps are handed to the runner already finished
    // and `NO_DELIVERY_LANE` is never called. Resuming a partial run carries
    // the same marks forward in `resume.completed`.
    const from =
      resume ??
      (oauth
        ? { ...initialDisconnectProgress(deps.mode), completed: [...WEBHOOKLESS_STEPS] }
        : undefined);
    const final = await runDisconnect(
      deps,
      (updater) =>
        setProgress((prev) =>
          updater(prev ?? initialDisconnectProgress(deps.mode)),
        ),
      from,
    );
    progressRef.current = final;
    if (!final.done) {
      // A partial teardown keeps the dialog open with its retry: the connector
      // is NOT disconnected and nothing may say that it is.
      setRunning(false);
      return;
    }
    // Settle our own state BEFORE the parent removes us from the tree —
    // onOpenChange(false) synchronously unmounts us in the parent's render;
    // a trailing setState would land in an about-to-be-dropped component.
    setRunning(false);
    // The connector is gone, so its claim on the header badge goes with it:
    // the shared drain record's entry would otherwise pin a stale count until
    // the next headless run. Success-path only — a partial teardown left the
    // connector connected, and its count still stands.
    removeBackgroundDrainConnectorRecord(descriptor.source);
    onDisconnected();
    // A Fireflies sign-in the server removed but the provider did not confirm revoked is a warning too:
    // the dialog stays open so the owner reads it.
    if (final.notice !== undefined) showRevokeWarning = true;
    if (!showRevokeWarning) onOpenChange(false);
  }, [
    backendUrl,
    descriptor,
    featureDark,
    mode,
    oauth,
    onDisconnected,
    onOpenChange,
    revoke,
    sessionStore,
    tcw,
    webhooks,
  ]);

  const retry = progress ? disconnectRetry(progress) : null;
  const statusMessage = progress
    ? oauth
      ? googleDisconnectStatusMessage(progress)
      : disconnectStatusMessage(progress)
    : null;
  const revokeMessage = revoke === null ? null : upstreamRevokeMessage(revoke);

  return (
    <AlertDialog open={open} onOpenChange={handleOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Disconnect {descriptor.name}?</AlertDialogTitle>
          <AlertDialogDescription>
            {oauth ? (
              // The copy `consentCopy.ts` pins — the same words the connect
              // dialog promised, said again where they take effect.
              <><Emphasized text={GOOGLE_MEET_CONSENT_COPY.disconnectNote ?? ""} /><span> Calendar autojoin is also disabled, server credentials are removed, and active autojoined bots are asked to stop. Recordings are preserved.</span></>
            ) : (
              <>
                Background notifications are turned off first, then your API key
                is removed from encrypted secrets. Your synced meeting data
                stays in your space unless you also delete it below.
              </>
            )}
          </AlertDialogDescription>
        </AlertDialogHeader>

        {itemCount > 0 && (
          <label className="flex min-h-11 cursor-pointer items-start gap-2 rounded-md border border-border bg-muted/30 px-3 py-2 text-sm">
            <input
              type="checkbox"
              className="mt-0.5 size-4 shrink-0 cursor-pointer accent-primary"
              checked={alsoPurge}
              onChange={(e) => setAlsoPurge(e.target.checked)}
              disabled={running || planLocked}
            />
            <span>
              Also delete the {itemCount} synced meeting
              {itemCount === 1 ? "" : "s"} from my space.{" "}
              {oauth
                ? "They are removed from your space along with their transcripts."
                : `We record the deletion with the server first, so a late ${descriptor.name} notification can’t bring them back.`}
            </span>
          </label>
        )}

        {revokeMessage && (
          <p
            role={revoke?.status === "revoked" || revoke?.status === "kept-for-calendar" ? undefined : "alert"}
            className={
              revoke?.status === "revoked" || revoke?.status === "kept-for-calendar"
                ? "text-xs text-muted-foreground"
                : "text-xs text-destructive"
            }
          >
            {revokeMessage}
          </p>
        )}

        {statusMessage && (
          <p
            role={progress?.failure ? "alert" : undefined}
            className={
              progress?.failure
                ? "text-xs text-destructive"
                : "text-xs text-muted-foreground"
            }
          >
            {statusMessage}
          </p>
        )}

        <AlertDialogFooter>
          <AlertDialogCancel disabled={running} className="min-h-11 px-3 text-xs fine:h-8 fine:min-h-0">
            {retry || progress?.done ? "Close" : "Cancel"}
          </AlertDialogCancel>
          <Button
            variant="destructive"
            size="sm"
            onClick={() => void runTeardown()}
            disabled={running || progress?.done}
            className="gap-1.5"
          >
            {running && (
              <Loader2Icon className="size-3.5 animate-spin" aria-hidden />
            )}
            {retry
              ? retry.label
              : alsoPurge
                ? "Disconnect & delete data"
                : "Disconnect"}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};

// ── Helpers ────────────────────────────────────────────────────────────

function formatConnectError(error: ConnectErrorState): string {
  switch (error.kind) {
    case "invalid-key":
      return "Fireflies did not accept this key. Double-check that it’s your active API key.";
    case "network":
      return `Could not reach Fireflies. Check your connection and try again. (${error.message})`;
    case "rate-limited": {
      const retry = error.retryAfterMs
        ? ` Try again in ${formatRetryIn(error.retryAfterMs)}.`
        : "";
      return `Fireflies rate limit hit.${retry}`;
    }
    case "auth":
      return "Fireflies rejected the saved key mid-sync. Try disconnecting and reconnecting.";
    case "storage":
      return error.message;
    case "unknown":
    default:
      return error.message;
  }
}

function formatRetryIn(ms: number): string {
  if (ms < 60_000) {
    const s = Math.max(1, Math.round(ms / 1000));
    return `${s}s`;
  }
  const min = Math.max(1, Math.round(ms / 60_000));
  return `${min} min`;
}

// ── OAuth teardown helpers ─────────────────────────────────────────────

/**
 * The two steps a connector with no delivery lane has nothing to do for.
 *
 * They are marked COMPLETE before the run rather than removed from the plan:
 * `connectorLifecycle` is source-generic and stays that way (the plan's "expected
 * no-op"), and the skip is a decision of THIS call site, where the fact that
 * google-meet has no webhook is actually known. `supportsBackgroundNotifications`
 * refuses the surface for this source for the same reason.
 */
export const WEBHOOKLESS_STEPS: readonly DisconnectStep[] = [
  "record-purge",
  "disable-webhooks",
];

/**
 * The webhook deps for a connector that has none. Unreachable by construction
 * (both steps are pre-completed above) and, if that ever stopped being true,
 * LOUD: `feature-dark` with no established darkness is a hard failure in the
 * runner, never a silent success.
 */
export const NO_DELIVERY_LANE: DisconnectWebhooks = {
  disable: () => Promise.resolve({ status: "feature-dark" }),
  recordPurge: () => Promise.resolve({ status: "feature-dark" }),
};

/** What the upstream `POST /revoke` did. Never fatal except `locked`. */
export interface UpstreamRevokeState {
  /** `kept-for-calendar`: the disconnect went through and Google access was left in place for Calendar linking. */
  status: "revoked" | "kept-for-calendar" | "no-token" | "failed" | "locked" | "server-unavailable";
  /** Google's or the vault's own words, when there are any. */
  message?: string;
}

/**
 * Ask Google to revoke the grant, before the token is deleted.
 *
 * Deliberately best-effort-and-reported rather than best-effort-and-silent: the
 * consent copy promises exactly this ("if Google cannot be reached we say so
 * instead of pretending the revoke worked"), and a swallowed failure would
 * leave a live third-party grant nobody knows about.
 *
 * The one fetch in this build that takes NO AbortSignal, on purpose: the dialog
 * is unclosable while the teardown runs, and cancelling a revoke the user asked
 * for is the one outcome worse than waiting for it — it strands the grant.
 */
export async function revokeGoogleUpstream(input: {
  tcw: TinyCloudWeb;
  descriptor: ConnectorDescriptor;
  backendUrl: string;
  sessionStore: SessionStore;
  fetchImpl?: typeof fetch;
  /** Whether Calendar linking holds the same Google grant. Default: the flag is on and linking is connected. */
  calendarLinkConnected?: () => Promise<boolean>;
}): Promise<UpstreamRevokeState> {
  const { tcw, descriptor, backendUrl, sessionStore } = input;
  const fetchImpl = input.fetchImpl ?? fetch;
  // End server custody before vault interaction; a locked/missing browser token must
  // never leave unattended scheduling enabled after Disconnect.
  let serverRevokeFailed = false;
  let serverRevoked = false;
  const auth = sessionStore.getToken();
  if (!auth || sessionStore.isExpired()) return { status: "server-unavailable", message: "your TinyCloud One session expired" };
  // Google revokes a grant for the whole project, so while Calendar linking reads with it the server
  // is told to end its own custody and leave Google access alone.
  const keptForCalendar = await (input.calendarLinkConnected ?? (() => calendarLinkHoldsGrant(tcw)))().catch(() => false);
  const holder = keptForCalendar ? { calendarLinkConnected: true } : {};
  {
    try {
      const disconnected = await fetchImpl(`${backendUrl}/api/connectors/google/autojoin/disconnect`, {
        method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${auth}`,
          [REQUEST_HEADER_NAME]: REQUEST_HEADER_VALUE }, body: JSON.stringify(holder),
      });
      // Older browser-only deployments have no autojoin route.
      if (disconnected.status === 502) serverRevokeFailed = true;
      else if (!disconnected.ok && disconnected.status !== 404) return { status: "server-unavailable", message: "could not stop Calendar autojoin" };
      else if (disconnected.ok) {
        const result = await disconnected.json() as { upstreamRevoked?: string };
        serverRevoked = result.upstreamRevoked === "ok";
      }
    } catch { return { status: "server-unavailable", message: "could not stop Calendar autojoin" }; }
  }
  let browserToken: string | undefined;
  let localFailure: UpstreamRevokeState | undefined;
  if (!isSecretsUnlocked(tcw)) {
    const unlock = await unlockSecrets<SecretsErr>(tcw);
    if (!unlock.ok) localFailure = { status: "locked", message: unlock.error?.message ?? "unlock was not completed" };
  }
  if (!localFailure) {
    const stored = await getConnectorKey<SecretsErr>(tcw, descriptor);
    if (stored.ok && typeof stored.data === "string" && stored.data.length > 0) browserToken = stored.data;
    else localFailure = { status: "no-token" };
  }
  if (localFailure?.status === "locked") return localFailure;
  // An interrupted account replacement can leave these tokens bound to different
  // subjects. Successfully revoking the browser token cannot clear the server warning.
  const finished: UpstreamRevokeState = serverRevokeFailed
    ? { status: "failed", message: "Google could not revoke access; server credentials were removed" }
    : keptForCalendar ? { status: "kept-for-calendar" } : { status: "revoked" };
  if (!browserToken) return serverRevokeFailed || serverRevoked || keptForCalendar ? finished : localFailure ?? finished;
  const bearer = sessionStore.getToken();
  if (!bearer || sessionStore.isExpired()) {
    return { status: "failed", message: "your TinyCloud One session expired" };
  }
  try {
    const response = await fetchImpl(`${backendUrl}${GOOGLE_OAUTH_REVOKE_PATH}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${bearer}`,
        [REQUEST_HEADER_NAME]: REQUEST_HEADER_VALUE,
      },
      body: JSON.stringify({ ...(browserToken ? { token: googleRefreshGrant(browserToken).refreshToken } : {}), ...holder }),
    });
    if (response.ok) return finished;
    const failure = await readGoogleProxyError(response);
    // An already-dead grant is a revoke that has nothing left to do.
    if (failure.kind === "reconnect-needed") return finished;
    return {
      status: "failed",
      message: failure.message.length > 0 ? failure.message : `HTTP ${response.status}`,
    };
  } catch {
    // No thrown message: it can echo a request that carried the token.
    return { status: "failed", message: "the request did not complete" };
  }
}

/** Calendar linking shares the Google grant only while the feature is built in and its link is connected. */
async function calendarLinkHoldsGrant(tcw: TinyCloudWeb): Promise<boolean> {
  if (!calendarLinkingEnabled()) return false;
  return (await readCalendarLinkStatus(tcw)).state === "connected";
}

export function upstreamRevokeMessage(state: UpstreamRevokeState): string | null {
  switch (state.status) {
    case "revoked":
      return null;
    case "kept-for-calendar":
      return "Google access was kept because Calendar linking still uses it. Unlink Google Calendar too to remove it.";
    case "no-token":
      // Keep this name until the Google OAuth app's display name is changed (TinyCloud One consolidation); these lines must match what Google shows.
      return `We couldn’t read a saved Google connection to revoke — remove TinyChat yourself at ${GOOGLE_THIRD_PARTY_ACCESS_URL}. The rest of the disconnect continues.`;
    case "failed":
      // Keep this name until the Google OAuth app's display name is changed (TinyCloud One consolidation); these lines must match what Google shows.
      return `We couldn’t ask Google to revoke this access (${state.message ?? "unknown reason"}), so it may still be live. Remove TinyChat at ${GOOGLE_THIRD_PARTY_ACCESS_URL}. Everything else below still ran.`;
    case "server-unavailable":
      return "Could not confirm Calendar autojoin has stopped. Reconnect to TinyCloud One and retry disconnecting.";
    case "locked":
      return `Calendar autojoin was stopped, but your browser token remains locked: ${state.message ?? "unlock was not completed"}. Try again.`;
  }
}

/**
 * The teardown status line for an OAuth connector. Only the two sentences that
 * would be WRONG here are overridden — "background notifications are off" for a
 * connector that has none, and "your API key" for a connection that is not a
 * key. Failures and the running labels stay the module's.
 */
export function googleDisconnectStatusMessage(progress: DisconnectProgress): string | null {
  if (progress.done) {
    return progress.mode === "delete-data"
      ? "Disconnected. Your Google Meet meetings have been deleted from your space."
      : "Disconnected. Your Google Meet meetings are still in your space.";
  }
  if (progress.failure === null && progress.running === "delete-key") {
    return "Removing your saved Google connection…";
  }
  return disconnectStatusMessage(progress);
}

// ── OAuth helpers ──────────────────────────────────────────────────────

/** base64url, no padding — the alphabet every OAuth param below is bounded to. */
function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** A CSPRNG token. Used for the `state` nonce and the PKCE verifier — never a
 *  timestamp, never Math.random, and never derived from anything the page shows. */
function randomUrlSafeToken(byteLength: number): string {
  const buffer = new Uint8Array(byteLength);
  crypto.getRandomValues(buffer);
  return base64UrlEncode(buffer);
}

/** RFC 7636 S256: the challenge is the base64url SHA-256 of the verifier. Only
 *  the challenge is ever sent; the verifier stays in this module's memory. */
async function pkceChallengeS256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  return base64UrlEncode(new Uint8Array(digest));
}

/**
 * The autojoin consent's authorization URL, for the native branch. The same
 * request, and the same failure mapping, as the web branch's inline `begin`
 * call: an expired session is `session`, a transport or body failure `network`,
 * and a refusal is the proxy's structured error.
 */
async function beginAutojoinAuthorization(input: {
  backendUrl: string;
  sessionStore: SessionStore;
  state: string;
  challenge: string;
}): Promise<{ ok: true; authorizationUrl: string } | { ok: false; error: OAuthErrorState }> {
  const { backendUrl, sessionStore, state, challenge } = input;
  const bearer = sessionStore.getToken();
  if (!bearer || sessionStore.isExpired()) {
    return { ok: false, error: { kind: "session", message: "" } };
  }
  try {
    const begun = await fetch(`${backendUrl}/api/connectors/google/autojoin/begin`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${bearer}`,
        [REQUEST_HEADER_NAME]: REQUEST_HEADER_VALUE,
      },
      body: JSON.stringify({ state, challenge, consent: true }),
    });
    if (!begun.ok) return { ok: false, error: await readGoogleProxyError(begun) };
    const payload = (await begun.json()) as { authorizationUrl: string };
    return { ok: true, authorizationUrl: payload.authorizationUrl };
  } catch {
    return { ok: false, error: { kind: "network", message: "" } };
  }
}

/** The origin a postMessage must come from, or null if the backend URL is not
 *  parseable — in which case NO message is accepted, rather than all of them. */
function originOf(url: string): string | null {
  try {
    return new URL(url, window.location.href).origin;
  } catch {
    return null;
  }
}

/**
 * Read the proxy's structured failure. `google-oauth.ts` forwards Google's own
 * status plus `{ error, error_description }` and nothing else, which is what
 * makes reconnect-needed / no-access / slow-down distinguishable at all.
 */
async function readGoogleProxyError(response: Response): Promise<OAuthErrorState> {
  const body = (await response.json().catch(() => null)) as
    | {
      error?: unknown;
      error_description?: unknown;
      upstream_status?: unknown;
    }
    | null;
  const code = typeof body?.error === "string" ? body.error : "";
  const description =
    typeof body?.error_description === "string" ? body.error_description : "";
  const message = description.length > 0 ? description : code;
  // `upstream_status` is present ONLY when the failure is Google's own — the
  // proxy adds it in `respondUpstreamError` and nowhere else. That is what tells
  // the two 401s apart: without it the 401 is `authMiddleware`'s (the user's
  // TinyChat session), with it Google rejected OUR client credentials, which
  // signing in again can never fix. Same for a 404: the proxy's means the route
  // is dark, Google's does not.
  const fromGoogle = typeof body?.upstream_status === "number";

  if (code === "invalid_grant" || code === "invalid_token") {
    return { kind: "reconnect-needed", message };
  }
  if (!fromGoogle && response.status === 404) return { kind: "feature-dark", message };
  if (!fromGoogle && response.status === 401) return { kind: "session", message };
  if (fromGoogle && response.status === 401) {
    return { kind: "google-credentials", message };
  }
  if (response.status === 403) return { kind: "no-access", message };
  if (response.status === 429 || code === "slow_down") {
    const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
    return retryAfterMs === null
      ? { kind: "slow-down", message }
      : { kind: "slow-down", message, retryAfterMs };
  }
  return { kind: "network", message };
}

function parseRetryAfterMs(header: string | null): number | null {
  if (header === null) return null;
  const seconds = Number.parseInt(header.trim(), 10);
  return Number.isFinite(seconds) ? Math.max(0, seconds * 1000) : null;
}

/** The sync engine's terminal error, in this dialog's vocabulary. */
function fromGmeetSyncError(error: GmeetSyncError): OAuthErrorState {
  switch (error.kind) {
    case "auth":
      return { kind: "reconnect-needed", message: error.message };
    case "forbidden":
      return { kind: "no-access", message: error.message };
    case "rate-limited":
      return error.retryAfterMs === undefined
        ? { kind: "slow-down", message: error.message }
        : { kind: "slow-down", message: error.message, retryAfterMs: error.retryAfterMs };
    case "storage":
      return { kind: "storage", message: error.message };
    default:
      return { kind: "network", message: error.message };
  }
}

/**
 * Every rendered OAuth failure string. Google's own words are appended when we
 * have them — they are `error`/`error_description` fields, which carry no token
 * material — and every kind ends with something the user can actually do.
 */
function formatOAuthError(error: OAuthErrorState): string {
  const detail = error.message.length > 0 ? ` (${error.message})` : "";
  switch (error.kind) {
    case "popup-blocked":
      return "Your browser blocked the Google sign-in window. Allow popups and try again, or open Google in this tab.";
    case "desktop-error":
      return error.message;
    case "native-unavailable":
      return "Connecting Google isn’t available in the TinyCloud One app yet. Connect it from TinyCloud One on the web; the connection lives in your TinyCloud space, so it works here too.";
    case "browser-unavailable":
      return "TinyCloud One couldn’t open the browser for Google sign-in. Nothing was connected — press “Continue with Google” to try again.";
    case "crypto-unavailable":
      return "This browser couldn’t prepare a secure sign-in. Google Meet needs a secure (https) page with Web Crypto available.";
    case "calendar-scope":
      return "Google didn't grant calendar access. Try again and leave the calendar permission ticked.";
    case "calendar-link-unavailable":
      return CALENDAR_LINK_UNAVAILABLE_COPY;
    case "cancelled":
      return "The Google window closed before sign-in finished. Nothing was connected — press “Continue with Google” to try again.";
    case "session":
      return "Your TinyCloud One session expired before Google could finish. Sign in again, then reconnect.";
    case "feature-dark":
      return "Google Meet connecting isn’t switched on for this deployment yet.";
    case "google-credentials":
      return `Google refused this deployment’s own Google credentials, so signing in again won’t help — this one is ours to fix. Try again later, and report it if it keeps happening${detail}.`;
    case "reconnect-needed":
      return `Google no longer accepts this connection — it was revoked or has expired. Connect again to re-approve it${detail}.`;
    case "no-access":
      return `Google refused: this account doesn’t have access to that${detail}.`;
    case "slow-down": {
      const retry = error.retryAfterMs
        ? ` Try again in ${formatRetryIn(error.retryAfterMs)}.`
        : " Try again shortly.";
      return `Google is rate-limiting us.${retry}${detail}`;
    }
    case "no-refresh-token":
      // Keep this name until the Google OAuth app's display name is changed (TinyCloud One consolidation); these lines must match what Google shows.
      return `Google didn’t return the long-lived permission we need to keep syncing. Remove TinyChat at ${GOOGLE_THIRD_PARTY_ACCESS_URL} and connect again.`;
    case "connection-not-saved":
      return "Google Meet couldn’t save this connection, so it isn’t connected yet. Connect again to finish setting it up.";
    case "storage":
      return error.message.length > 0
        ? error.message
        : "Your encrypted secrets couldn’t be written, so nothing was saved.";
    case "network":
      return error.message.length > 0
        ? `Couldn’t reach Google. Check your connection and try again. (${error.message})`
        : "Couldn’t reach Google. Check your connection and try again.";
    case "unknown":
    default:
      return "The Google sign-in couldn’t be completed. Try connecting again.";
  }
}
