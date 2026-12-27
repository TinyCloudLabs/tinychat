import { STORAGE_READ_ONLY_NOTICE } from "./storageStatus";

// The SDK panel and its toasts render inside an open shadow root on a body child.
const SDK_STORAGE_FULL_PROMPT = "Free up space or upgrade to keep saving.";
export const SDK_STORAGE_FULL_TEXT = `Storage is full. ${SDK_STORAGE_FULL_PROMPT}`;

/** The panel's Storage section link (`storage.manage`, wrapped in `.storage-link`) and any link to the account app. */
const PURCHASE_LINKS = '.storage-link, a.storage-manage, a[href^="https://account.tinycloud.xyz"]';
const STYLE_ID = "tinycloud-home-no-purchase-links";

function reword(root: ShadowRoot, hidePurchaseLinks: boolean): void {
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const text = node.nodeValue?.trim();
    if (text === SDK_STORAGE_FULL_TEXT || text === SDK_STORAGE_FULL_PROMPT) node.nodeValue = STORAGE_READ_ONLY_NOTICE;
  }
  if (!hidePurchaseLinks) return;
  // The toast can take its link from the node, so identify it by its message.
  for (const toast of root.querySelectorAll(".toast")) {
    if (!toast.textContent?.includes(STORAGE_READ_ONLY_NOTICE)) continue;
    for (const link of toast.querySelectorAll("a")) link.hidden = true;
  }
}

function patch(root: ShadowRoot, hidePurchaseLinks: boolean): MutationObserver {
  if (hidePurchaseLinks && root.getElementById(STYLE_ID) === null) {
    const style = root.ownerDocument.createElement("style");
    style.id = STYLE_ID;
    style.textContent = `${PURCHASE_LINKS}, .toast a[hidden] { display: none !important; }`;
    root.append(style);
  }
  reword(root, hidePurchaseLinks);
  const observer = new MutationObserver(() => reword(root, hidePurchaseLinks));
  observer.observe(root, { childList: true, subtree: true, characterData: true });
  return observer;
}

/** Use One's storage copy everywhere; remove the purchase links only in the phone apps. */
export function patchSdkStorageNotice(hidePurchaseLinks: boolean, doc: Document = document): () => void {
  const patched = new Map<ShadowRoot, MutationObserver>();
  const scan = () => {
    // The SDK removes its host when its last client unregisters and makes a new one later.
    for (const [root, observer] of patched) {
      if (!root.host.isConnected) {
        observer.disconnect();
        patched.delete(root);
      }
    }
    for (const host of doc.body.children) {
      const root = host.shadowRoot;
      if (root !== null && !patched.has(root)) patched.set(root, patch(root, hidePurchaseLinks));
    }
  };
  scan();
  const hosts = new MutationObserver(scan);
  hosts.observe(doc.body, { childList: true });
  return () => {
    hosts.disconnect();
    for (const observer of patched.values()) observer.disconnect();
    patched.clear();
  };
}
