import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

// The files that tie tinycloud.one to the iOS app: the domain's apple-app-site-association file and the app's
// Release entitlements. iOS opens a link in the app only when both sides agree.
const aasa = JSON.parse(readFileSync(new URL("../public/.well-known/apple-app-site-association", import.meta.url), "utf8")) as {
  applinks: { details: Array<{ appIDs: string[]; components: Array<{ "/": string }> }> };
  webcredentials: { apps: string[] };
};
const releaseEntitlements = readFileSync(new URL("../../mobile/ios/App/App/App.Release.entitlements", import.meta.url), "utf8");

const APP_ID = "R4QVKA785H.xyz.tinycloud.home";

describe("apple-app-site-association", () => {
  test("opens share links and the OpenKey sign-in return in the app", () => {
    expect(aasa.applinks.details).toHaveLength(1);
    const [detail] = aasa.applinks.details;
    expect(detail.appIDs).toEqual([APP_ID]);
    expect(detail.components.map((component) => component["/"])).toEqual(["/s/*", "/openkey/callback"]);
  });

  test("lists the app for web credentials, as the same app", () => {
    expect(aasa.webcredentials.apps).toEqual([APP_ID]);
  });
});

describe("the Release entitlements", () => {
  test("list the same domain for links and for web credentials", () => {
    const domains = [...releaseEntitlements.matchAll(/<string>([^<]+)<\/string>/g)].map((match) => match[1]);
    expect(domains).toEqual(["applinks:tinycloud.one", "webcredentials:tinycloud.one"]);
    expect(releaseEntitlements).toContain("<key>com.apple.developer.associated-domains</key>");
  });
});
