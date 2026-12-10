// "Get the app" at the sidebar's foot, under the build line: the Mac app and the
// iPhone beta. A link to the app already running is left out, so the desktop app
// shows only iPhone and the phone apps show only Mac.
import { useContext } from "react";

import { openLinkInApp } from "@/feed/inAppLink";
import { PlatformContext, type AppPlatform } from "@/lib/platform";
import { cn } from "@/lib/utils";

/** The latest signed Mac release: its page lists the .dmg. */
export const MAC_APP_URL = "https://github.com/TinyCloudLabs/tinychat/releases/latest";
/** The iPhone beta's waiting list. */
export const IPHONE_BETA_URL = "https://tinycloud.xyz/beta";

const LINKS: readonly { id: "mac" | "iphone"; label: string; title: string; href: string; hiddenOn: readonly AppPlatform[] }[] = [
  { id: "mac", label: "Mac", title: "Download the Mac app", href: MAC_APP_URL, hiddenOn: ["tauri"] },
  { id: "iphone", label: "iPhone", title: "Join the iPhone beta", href: IPHONE_BETA_URL, hiddenOn: ["ios", "android"] },
];

export function appLinksFor(platform: AppPlatform) {
  return LINKS.filter((link) => !link.hiddenOn.includes(platform));
}

export function GetTheAppLinks({ className }: { className?: string }) {
  const platform = useContext(PlatformContext);
  const links = appLinksFor(platform);
  return (
    <p data-testid="get-the-app" className={cn("flex flex-wrap items-center justify-center gap-x-1 text-center text-meta text-muted-foreground", className)}>
      <span>Get the app:</span>
      {links.map((link, index) => (
        <span key={link.id} className="inline-flex items-center gap-x-1">
          {index > 0 && <span aria-hidden="true">·</span>}
          <a
            href={link.href}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={link.title}
            data-testid={`get-the-app-${link.id}`}
            onClick={(event) => openLinkInApp(link.href, event.nativeEvent, { sheet: false })}
            className="inline-flex min-h-11 items-center rounded px-1 font-medium text-foreground underline underline-offset-2 hover:text-foreground/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring fine:min-h-0"
          >
            {link.label}
          </a>
        </span>
      ))}
    </p>
  );
}
