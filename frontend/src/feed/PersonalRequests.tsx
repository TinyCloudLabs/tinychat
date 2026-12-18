import { createContext, useCallback, useContext, useLayoutEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

interface Visibility { count: number; visible: boolean }
const empty = { count: 0, visible: false };
const Placement = createContext<{
  host: HTMLDivElement | null;
  report: (next: Visibility) => void;
  visibility: Visibility;
} | null>(null);

/**
 * Main's existing authenticated controller still owns the request, reply draft and submit.
 * The Feed receives only a count and a DOM outlet. Never put question text in a connected
 * agent's card model, ranking, snapshot, or keyboard dispatch.
 */
export function PersonalRequestsProvider({ children }: { children: ReactNode }) {
  const [host] = useState(() => typeof document === "undefined" ? null : document.createElement("div"));
  const [visibility, report] = useState<Visibility>(empty);
  return <Placement.Provider value={{ host, report, visibility }}>{children}</Placement.Provider>;
}

export function usePersonalRequestsOutlet() {
  const placement = useContext(Placement);
  const host = placement?.host;
  // Move the same host if filtering or loading moves the section. Retargeting createPortal
  // would remount the question and lose an answer being typed.
  const attach = useCallback((node: HTMLDivElement | null) => {
    if (!host) return;
    if (node) node.appendChild(host);
    else host.remove();
  }, [host]);
  return {
    ...(placement?.visibility ?? empty),
    outlet: host ? <div ref={attach} data-personal-requests="" /> : null,
  };
}

export function PersonalRequests({ count, children }: { count: number; children: ReactNode }) {
  const placement = useContext(Placement);
  const report = placement?.report;
  useLayoutEffect(() => {
    if (!report) return;
    report({ count, visible: true });
    return () => report(empty);
  }, [count, report]);
  // The standalone composer has no Feed layout. Keep the existing inline path there.
  return placement?.host ? createPortal(children, placement.host) : children;
}
