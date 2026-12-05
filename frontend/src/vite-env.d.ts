/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Opt-in local real-data validation; DEV and loopback page/backend only. */
  readonly VITE_LOCAL_VALIDATION?: string;
  readonly VITE_OPENKEY_HOST?: string;
  readonly VITE_BACKEND_URL?: string;
  readonly VITE_TINYCLOUD_HOST?: string;
  /** Agent DID override for a local joint-stack smoke; production uses the frozen default. */
  readonly VITE_AGENT_DID?: string;
  /** Browser-e2e lane only — retargets the Fireflies client at the mock upstream. */
  readonly VITE_FIREFLIES_API_URL?: string;
  /** Browser-e2e lane only — collapses the client's inter-request pacing. */
  readonly VITE_FIREFLIES_DELAY_MS?: string;
  /**
   * "true" lets the Exo native app run Google OAuth in the system browser (TC-521). Leave unset
   * until the return is a claimed https link; the backend's GOOGLE_OAUTH_NATIVE_RETURN must match.
   */
  readonly VITE_EXO_NATIVE_GOOGLE_OAUTH?: string;
  /**
   * The registered public native OpenKey OAuth client id (public value). On
   * iOS and Android, sign-in always runs the native OpenKey delegation flow
   * (PAR + PKCE in the system browser) instead of the embedded widget
   * (TC-775); this must be set in every build those platforms ship from. Web
   * and desktop are unaffected.
   */
  readonly VITE_OPENKEY_NATIVE_CLIENT_ID?: string;
  /**
   * The TinyCloud Private Transcription (ptx-batch) origin that voice notes (Exo mobile) and Upload
   * audio (every platform) upload to, e.g. `https://<app_id>-8080.<gateway>`. Unset = neither offers
   * private transcription, whatever the backend says; the backend never supplies an upload origin.
   */
  readonly VITE_EXO_PTX_UPLOAD_ORIGIN?: string;
  /** "false" turns web-only local replication OFF for this build (unset or anything else = ON; it also needs a qualified Chromium web browser and is off for any user who opted out). */
  readonly VITE_EXO_REPLICATION?: string;
  /**
   * TC-2862: "true" lets the phone app's native local copy (the TinyCloudReplicaStore plugin) be used once the SDK can
   * consume it. Unset (off) in every build; the sign-out wipe of that copy runs regardless.
   */
  readonly VITE_EXO_NATIVE_REPLICA?: string;
  /**
   * Exo mobile health spike (TC-525): "true" shows the development-only Health card in Connectors → Sources
   * (when the app's native Health plugin exists, i.e. Android and iOS debug builds). Unset in every normal build.
   */
  readonly VITE_EXO_HEALTH_SPIKE?: string;
  /**
   * "true" shows the TC-524 location spike's dev card (Connectors → Sources) in the Exo app. Leave unset: it is a
   * prototype, and only debug builds of the app have the location permissions it needs.
   */
  readonly VITE_EXO_LOCATION_SPIKE?: string;
  /** One Apps: "true" opens TinyCloud's own apps framed inside One with a silent scoped delegation. Unset = off (today's Apps page). */
  readonly VITE_ONE_APPS?: string;
  /** With VITE_ONE_APPS: "true" turns on One's new navigation (pill, Apps grid, app bar; shell/navPins.ts). Unset = off. */
  readonly VITE_ONE_NAV?: string;
  /** With VITE_ONE_NAV: "true" turns on Add an app (the grid's last tile and /chat/apps/add; shell/navPins.ts). Unset = off. */
  readonly VITE_ONE_ADD_APP?: string;
  /** "true" registers the PWA service worker under `vite dev` too (src/lib/pwa.ts); off by default. */
  readonly VITE_PWA_DEV?: string;
  /** TC-3195: the origin recording share links point at (default https://tinycloud.one). */
  readonly VITE_SHARE_LINK_ORIGIN?: string;
  /** TC-3195: the links service origin that holds each share link's record (default https://api.tinycloud.xyz). */
  readonly VITE_SHARE_LINKS_API_ORIGIN?: string;
  /** TC-3716: "true" turns on Report a bug (Settings row, screenshot offer, the sheet). Unset = off. */
  readonly VITE_REPORT_BUG?: string;
  /** TC-3716: the feedback service origin bug reports go to (default https://feedback.tinycloud.xyz). */
  readonly VITE_FEEDBACK_ORIGIN?: string;
  /**
   * "true" turns on suggested speaker names in voice notes (the runs, the note menu's Suggest names, the setting, and
   * showing a stored suggestion).
   */
  readonly VITE_SPEAKER_NAME_SUGGESTIONS?: string;
  /**
   * "true" turns on calendar linking (the Google Calendar consent in Settings, the runner that links notes to
   * events, the note's calendar chip, and invitees as naming candidates).
   */
  readonly VITE_CALENDAR_LINKING?: string;
  /**
   * TC-3547: "true" turns on the finish-setup registry publish (Home card, ?finish-setup=registry, the setup notice).
   * Unset = off: the web-sdk's first registry record lists only one space (incident 2026-11-30; registryConsent/publishFlag.ts).
   */
  readonly VITE_FINISH_SETUP_REGISTRY_PUBLISH?: string;
  /**
   * Adaptive Feed (Phase 1): "true" turns on `feed_policy` time-aware ranking ("For you"), Adaptive Card Blocks v1,
   * and the "Tune feed" conversational compiler. Unset = off.
   */
  readonly VITE_ADAPTIVE_FEED?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

/**
 * The build line's baseline (TC-840), baked in by vite.config.ts: the shared
 * product version, the commit being built and the release channel when the
 * pipeline names one. `undefined` outside a Vite build (bun tests).
 */
declare const __EXO_BUILD_INFO__:
  | { version?: string; commit?: string; build?: string; channel?: string }
  | undefined;

/** One Apps build kind (vite.config.ts; frontend/bunfig.toml for `bun test`). Anything else is treated as production. */
declare const __ONE_APPS_BUILD_KIND__: string;
