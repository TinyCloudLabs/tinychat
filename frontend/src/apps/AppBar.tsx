// The open app's bar (One's new navigation, ONE_NAV_ENABLED): the app's icon and name as the screen's heading, Pin
// (labelled), and the app's own page in a new tab when it has one. Every app screen in One has it: framed apps, the
// apps One can't frame here, and One's own Recording and Connectors. Apps can return to the grid from this bar.
import { useContext } from "react";
import { ChevronLeftIcon, ExternalLinkIcon, PinIcon } from "lucide-react";
import { useNavigate } from "react-router-dom";

import { openLinkInApp } from "@/feed/inAppLink";
import { APPS_PIN, APPS_UNPIN, appPinnedToast, appUnpinnedToast } from "@/lib/homeStrings";
import { PlatformContext } from "@/lib/platform";
import { cn } from "@/lib/utils";
import { NAV_APP_IDS } from "@/shell/navApps";
import { AppsTabContext, goUp } from "@/shell/navigation";
import { PATHS } from "@/shell/routes";
import { useNavPins, type PinId } from "@/shell/navPins";
import { AppTileIcon, type GlyphId } from "./icons";
import { PinToast, usePinToast } from "./PinToast";
import { openSeparately, pinApp, unpinApp } from "./strings";

const BUTTON =
  "tap-transparent inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors duration-150 hover:bg-surface-2 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring fine:min-h-10 fine:min-w-10";
const ICON_BUTTON = `${BUTTON} w-11 fine:w-10`;

export interface AppBarProps {
  name: string;
  glyph: GlyphId;
  /** The signed-in account the pins are kept under; null hides Pin. */
  accountDid: string | null;
  pin: PinId;
  /** The app's own page; absent for One's own screens. */
  url?: string;
}

export function AppBar({ name, glyph, accountDid, pin, url }: AppBarProps) {
  const { pins, pin: addPin, unpin } = useNavPins(accountDid, NAV_APP_IDS);
  const pinned = pins.includes(pin);
  const platform = useContext(PlatformContext);
  const appsActive = useContext(AppsTabContext);
  const navigate = useNavigate();
  const [message, showMessage] = usePinToast();

  return (
    <header data-testid="app-bar" className="flex h-12 shrink-0 items-center gap-1 border-b border-border/70 pl-1 pr-1.5">
      {appsActive && (
        <button type="button" className={ICON_BUTTON} aria-label="Back to Apps" onClick={() => goUp(navigate, PATHS.apps)}>
          <ChevronLeftIcon aria-hidden className="size-5" />
        </button>
      )}
      <h1 tabIndex={-1} className="flex min-w-0 flex-1 items-center gap-2.5 pl-2 text-headline text-foreground outline-none">
        <AppTileIcon id={glyph} className="size-[26px]" />
        <span className="truncate">{name}</span>
      </h1>
      {accountDid !== null ? (
        <button
          type="button"
          aria-pressed={pinned}
          aria-label={pinned ? unpinApp(name) : pinApp(name)}
          onClick={() => {
            if (pinned) unpin(pin);
            else addPin(pin);
            showMessage(pinned ? appUnpinnedToast(name) : appPinnedToast(name));
          }}
          className={cn(BUTTON, "gap-1.5 px-2.5 text-label font-medium", pinned && "text-foreground")}
        >
          <PinIcon aria-hidden className={cn("size-[18px]", pinned && "fill-current")} />
          <span aria-hidden>{pinned ? APPS_UNPIN : APPS_PIN}</span>
        </button>
      ) : null}
      {url !== undefined ? (
        <a
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={openSeparately(name, platform === "ios" || platform === "android")}
          onClick={(event) => openLinkInApp(url, event.nativeEvent, { sheet: false })}
          className={ICON_BUTTON}
        >
          <ExternalLinkIcon aria-hidden className="size-5" />
        </a>
      ) : null}
      <PinToast message={message} />
    </header>
  );
}
