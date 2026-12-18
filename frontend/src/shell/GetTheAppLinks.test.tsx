// "Get the app" at the sidebar's foot: Mac and iPhone links, leaving out the app already running.
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { PlatformContext, type AppPlatform } from "@/lib/platform";
import { GetTheAppLinks, IPHONE_BETA_URL, MAC_APP_URL, appLinksFor } from "./GetTheAppLinks";

const render = (platform: AppPlatform) =>
  renderToStaticMarkup(<PlatformContext.Provider value={platform}><GetTheAppLinks /></PlatformContext.Provider>);

describe("GetTheAppLinks", () => {
  test("on the web: the Mac app's latest release and the iPhone app, each in a new tab", () => {
    const html = render("web");
    expect(html).toContain(`href="${MAC_APP_URL}"`);
    expect(html).toContain(`href="${IPHONE_BETA_URL}"`);
    expect(IPHONE_BETA_URL).toBe("https://tinycloud.xyz/beta");
    expect(html.match(/target="_blank"/g)).toHaveLength(2);
    expect(html).toContain('aria-label="Download the Mac app"');
    expect(html).toContain('aria-label="Get the iPhone app"');
    expect(html).not.toContain("Join the iPhone beta");
  });

  test("the desktop app leaves out Mac, the phone apps leave out iPhone", () => {
    expect(appLinksFor("tauri").map((link) => link.id)).toEqual(["iphone"]);
    expect(appLinksFor("ios").map((link) => link.id)).toEqual(["mac"]);
    expect(appLinksFor("android").map((link) => link.id)).toEqual(["mac"]);
    expect(render("tauri")).not.toContain(MAC_APP_URL);
    expect(render("ios")).not.toContain(IPHONE_BETA_URL);
  });
});
