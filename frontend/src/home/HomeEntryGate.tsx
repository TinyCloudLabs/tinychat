import { useLayoutEffect, useRef, type ReactNode } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { PATHS } from "../shell/routes";
import { afterFeedFirst } from "../lib/localFirst/requestLanes";
import type { FirstScreen } from "./firstScreenStore";

/** A Home entry uses the device preference or opens Feed. The remote read only refreshes the next entry. */
export function HomeEntryGate({ load, cached, children }: {
  load: () => Promise<FirstScreen>;
  cached?: () => FirstScreen | null;
  children: ReactNode;
}) {
  const { pathname, state, key, search, hash } = useLocation();
  const navigate = useNavigate();
  const entry = pathname === PATHS.feed && (state as { homeEntry?: boolean } | null)?.homeEntry === true;
  const opensApps = entry && cached?.() === "apps";
  const handled = useRef<string | null>(null);

  useLayoutEffect(() => {
    if (!entry || handled.current === key) return;
    handled.current = key;
    navigate({ pathname: opensApps ? PATHS.apps : PATHS.feed, search, hash }, { replace: true, state: null });
    void Promise.resolve().then(() => afterFeedFirst(load)).catch(() => {});
  }, [entry, key, opensApps, load, search, hash, navigate]);

  return opensApps ? null : children;
}
