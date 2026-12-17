import { Window } from "happy-dom";

type DomAnimation = { finished?: Promise<unknown>; cancel(): void };
type DomWithAnimation = { Animation?: { prototype?: DomAnimation } };
const wrappedAnimationCancel = new WeakSet<(...args: never[]) => unknown>();

/** Installs an isolated browser DOM for interaction tests that mount React. */
export function installDom(storage?: { localStorage?: Storage; sessionStorage?: Storage }) {
  const dom = new Window({ url: "http://localhost/chat/capture" });
  const animationProto = (dom as unknown as DomWithAnimation).Animation?.prototype;
  if (animationProto && typeof animationProto.cancel === "function" && !wrappedAnimationCancel.has(animationProto.cancel)) {
    const cancelAnimation = animationProto.cancel;
    const guardedCancel = function cancel(this: DomAnimation) {
      void this.finished?.catch(() => {});
      return cancelAnimation.call(this);
    };
    wrappedAnimationCancel.add(guardedCancel);
    animationProto.cancel = guardedCancel;
  }
  Object.assign(dom, { TypeError, Error });
  const target = globalThis as typeof globalThis & Record<string, unknown>;
  const storageByName = { localStorage: storage?.localStorage, sessionStorage: storage?.sessionStorage };
  for (const name of ["localStorage", "sessionStorage"] as const) {
    const value = storageByName[name];
    if (value) Object.defineProperty(dom, name, { configurable: true, value });
  }
  const names = ["window", "document", "navigator", "HTMLElement", "HTMLInputElement", "Element", "Node", "NodeFilter", "KeyboardEvent", "CompositionEvent", "Event", "CustomEvent", "FocusEvent", "InputEvent", "MouseEvent", "PointerEvent", "MutationObserver", "customElements", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"] as const;
  const installedNames = storage ? [...names, "localStorage", "sessionStorage"] : names;
  const previous = new Map<string, PropertyDescriptor | undefined>();
  for (const name of installedNames) {
    previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(target, name, { configurable: true, writable: true, value: name === "window" ? dom : name === "document" ? dom.document : name === "navigator" ? dom.navigator : name in dom ? (dom as unknown as Record<string, unknown>)[name] : (dom.window as unknown as Record<string, unknown>)[name] });
  }
  Object.defineProperty(target, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });
  return () => {
    dom.happyDOM.abort();
    void dom.happyDOM.close().catch(() => {});
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(target, name, descriptor);
      else Reflect.deleteProperty(target, name);
    }
    Reflect.deleteProperty(target, "IS_REACT_ACT_ENVIRONMENT");
  };
}
