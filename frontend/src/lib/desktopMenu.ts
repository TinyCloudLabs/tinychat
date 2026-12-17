// The desktop app's menu bar (desktop/src-tauri/src/app_menu.rs). The native side owns the menus;
// this module tells it which web destinations exist (so it never offers one that cannot open) and
// hands the web app the actions it must carry out. @tauri-apps/api is imported lazily: it must
// never enter the web bundle's entry chunk.

// The app mounts one lazy desktop menu host. Let Settings open its existing
// dialog too, including a click just before the host finishes loading.
let updateHandler: (() => void) | undefined;
let updatePending = false;
export function requestDesktopUpdateCheck(): void {
  if (updateHandler) updateHandler();
  else updatePending = true;
}

export function registerDesktopUpdateCheck(check: () => void): () => void {
  updateHandler = check;
  if (updatePending) {
    updatePending = false;
    check();
  }
  return () => { if (updateHandler === check) updateHandler = undefined; };
}

/** Which menu items lead somewhere right now. */
export interface DesktopMenuState {
  settings: boolean;
  newChat: boolean;
  newRecording: boolean;
  /** TinyCloud One Help opens the in-app How it works page (else the docs site). */
  helpInApp: boolean;
}

export interface DesktopMenuInputs {
  /** Signed in, with the full app on screen. */
  isReady: boolean;
  /** The signed-out or offline recorder home (its own Settings, no Chat). */
  deviceCapture: boolean;
  nativeSignInScreenShown: boolean;
  /** This build records (New Recording). */
  voiceNotesInApp: boolean;
  /** A shared thread or share link covers the app. */
  shareLinkActive: boolean;
  /** Local validation has no Settings screen. */
  localValidation?: boolean;
}

const NOTHING: DesktopMenuState = { settings: false, newChat: false, newRecording: false, helpInApp: false };

/** Starts (and stays) all disabled until a screen that can answer the item is on screen. */
export function computeDesktopMenuState(inputs: DesktopMenuInputs): DesktopMenuState {
  if (inputs.shareLinkActive) return NOTHING;
  if (inputs.isReady) {
    return {
      settings: !inputs.localValidation,
      newChat: true,
      newRecording: inputs.voiceNotesInApp && !inputs.localValidation,
      helpInApp: true,
    };
  }
  if (inputs.deviceCapture && !inputs.nativeSignInScreenShown) {
    return { settings: true, newChat: false, newRecording: inputs.voiceNotesInApp, helpInApp: false };
  }
  return NOTHING;
}

export function sameDesktopMenuState(a: DesktopMenuState, b: DesktopMenuState): boolean {
  return a.settings === b.settings && a.newChat === b.newChat && a.newRecording === b.newRecording && a.helpInApp === b.helpInApp;
}

export type DesktopMenuAction = "check-updates" | "settings" | "new-chat" | "help";

export const MENU_ACTION_EVENT = "exo://menu-action";

/** What the native side sends and the claim answers with: each click has a new, higher id. */
export interface DesktopMenuActionPayload {
  id: number;
  action: DesktopMenuAction;
}

const ACTIONS: readonly DesktopMenuAction[] = ["check-updates", "settings", "new-chat", "help"];

function isPayload(value: unknown): value is DesktopMenuActionPayload {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return typeof record.id === "number" && typeof record.action === "string" &&
    (ACTIONS as readonly string[]).includes(record.action);
}

function inTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

/** Enables or disables the native items. Outside the desktop app it does nothing. */
export async function syncDesktopMenuState(state: DesktopMenuState): Promise<void> {
  if (!inTauri()) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("desktop_menu_sync_state", {
    settings: state.settings,
    newChat: state.newChat,
    newRecording: state.newRecording,
    helpInApp: state.helpInApp,
  });
}

/** The native side of the actions, replaceable in tests. */
export interface DesktopMenuActionSource {
  /** Calls the handler with each event's payload (possibly not a valid one). */
  listen(handler: (payload: unknown) => void): Promise<() => void>;
  /** The held action, once (`desktop_menu_take_pending_action`). */
  take(): Promise<unknown>;
}

export const tauriDesktopMenuActions: DesktopMenuActionSource = {
  async listen(handler) {
    const { listen } = await import("@tauri-apps/api/event");
    return listen<unknown>(MENU_ACTION_EVENT, (event) => handler(event.payload));
  },
  async take() {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<unknown>("desktop_menu_take_pending_action");
  },
};

/**
 * Delivers each menu click once. The event prompts a claim (as the record shortcut's does), so the
 * native side never holds an action that was already answered and a reload acts on nothing; a
 * click made before this listener existed is claimed on start. Ids drop repeats: an action seen
 * both as an event and as a claim runs once.
 */
export function watchDesktopMenuActions(source: DesktopMenuActionSource,
  handler: (action: DesktopMenuAction) => void): () => void {
  let live = true;
  let lastId = 0;
  let unlisten: (() => void) | null = null;
  const deliver = (candidates: unknown[]) => {
    if (!live) return;
    const fresh = candidates.filter(isPayload).sort((a, b) => a.id - b.id);
    for (const payload of fresh) {
      if (payload.id <= lastId) continue;
      lastId = payload.id;
      handler(payload.action);
    }
  };
  const claim = (eventPayload?: unknown) => source.take().then(
    (claimed) => deliver([eventPayload, claimed]),
    (error: unknown) => {
      console.warn("[desktopMenu] Could not claim the menu action", error);
      deliver([eventPayload]);
    },
  );
  void source.listen((payload) => void claim(payload)).then((stop) => {
    if (!live) { stop(); return; }
    unlisten = stop;
    void claim();
  }, (error: unknown) => console.warn("[desktopMenu] Could not listen for menu actions", error));
  return () => {
    live = false;
    unlisten?.();
  };
}

/** Menu actions in the desktop app; outside it, nothing is ever delivered. */
export function subscribeDesktopMenuActions(handler: (action: DesktopMenuAction) => void,
  source: DesktopMenuActionSource = tauriDesktopMenuActions): () => void {
  if (source === tauriDesktopMenuActions && !inTauri()) return () => {};
  return watchDesktopMenuActions(source, handler);
}

// File > New Chat reaches the Chat slot through this bus (bots/ChatSlot.tsx): it starts a new
// classic thread, or in the Bots view only focuses the composer. A request made before the slot is
// mounted (it mounts on demand) waits briefly for its first subscriber.
type NewChatHandler = () => void;
const NEW_CHAT_WAIT_MS = 15_000;
const newChatHandlers = new Set<NewChatHandler>();
let newChatPendingAt: number | null = null;
let classicNewChat: NewChatHandler | null = null;
let classicNewChatPendingAt: number | null = null;

export function requestNewChat(now: number = Date.now()): void {
  if (newChatHandlers.size === 0) {
    newChatPendingAt = now;
    return;
  }
  for (const handler of [...newChatHandlers]) handler();
}

export function subscribeNewChat(handler: NewChatHandler, now: number = Date.now()): () => void {
  newChatHandlers.add(handler);
  const pendingAt = newChatPendingAt;
  newChatPendingAt = null;
  if (pendingAt !== null && now - pendingAt <= NEW_CHAT_WAIT_MS) handler();
  return () => {
    newChatHandlers.delete(handler);
  };
}

/**
 * The classic chat's "start a new thread" (chat/ChatWorkspace.tsx). A request made while the classic
 * chat was still loading (it loads on demand) is answered as it registers, if still fresh.
 */
export function setClassicNewChat(handler: NewChatHandler, now: number = Date.now()): () => void {
  classicNewChat = handler;
  const pendingAt = classicNewChatPendingAt;
  classicNewChatPendingAt = null;
  if (pendingAt !== null && now - pendingAt <= NEW_CHAT_WAIT_MS) {
    handler();
    focusChatComposerSoon();
  }
  return () => {
    if (classicNewChat === handler) classicNewChat = null;
  };
}

/** Starts a new classic thread; false (and held for the classic chat to load) when none is mounted. */
export function startClassicNewChat(now: number = Date.now()): boolean {
  if (!classicNewChat) {
    classicNewChatPendingAt = now;
    return false;
  }
  classicNewChat();
  return true;
}

/** Test reset for the New Chat bus. */
export function __resetNewChatForTests(): void {
  newChatHandlers.clear();
  newChatPendingAt = null;
  classicNewChat = null;
  classicNewChatPendingAt = null;
}

/** Marks a chat composer's text field; File > New Chat focuses the one on screen. */
export const CHAT_COMPOSER_ATTR = "data-chat-composer";

/** Focuses the visible chat composer, if one is on screen. */
export function focusVisibleChatComposer(root?: ParentNode): boolean {
  const container = root ?? (typeof document !== "undefined" ? document : undefined);
  if (!container) return false;
  for (const field of container.querySelectorAll<HTMLTextAreaElement>(`textarea[${CHAT_COMPOSER_ATTR}]`)) {
    if (field.disabled || field.getClientRects().length === 0) continue;
    field.focus();
    return true;
  }
  return false;
}

/** Focuses the visible chat composer once it is on screen (it may appear a few frames later). */
export function focusChatComposerSoon(frames = 10): void {
  if (typeof window === "undefined" || typeof document === "undefined") return;
  const attempt = (left: number) => {
    if (typeof window === "undefined" || typeof document === "undefined") return;
    if (focusVisibleChatComposer() || left <= 0) return;
    window.requestAnimationFrame(() => attempt(left - 1));
  };
  window.requestAnimationFrame(() => attempt(frames));
}
