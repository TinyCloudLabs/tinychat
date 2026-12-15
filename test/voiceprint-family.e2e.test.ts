import { expect, test } from "bun:test";
import { createRequire } from "node:module";
import { chromium } from "playwright";

const frontend = new URL("../frontend/", import.meta.url).pathname;
const app = "https://tinycloud.one";
const api = "https://api.openkey.so";
const scope = "tinycloud-one/v1";
const expiresAt = "2099-01-01T00:00:00Z";
const requesterDid = `did:pkh:eip155:1:0x${"a".repeat(40)}`;
const peer = { delegationCid: "fixture-peer", optionalDisplayName: "Alice Chen", purpose: "voiceprint_peer_match",
  ownerDid: `did:pkh:eip155:1:0x${"b".repeat(40)}`, expiresAt };

// No live traffic: every page, popup, callback, token and API response is
// supplied by this isolated browser context. Never continue a routed request.
test("One settings: connect, request explicit re-consent, discover without a pending link and handle disabled invites", async () => {
  const { build } = createRequire(`${frontend}package.json`)("esbuild");
  const built = await build({ entryPoints: [frontend + "src/harness/voiceprintFamily.fixture.tsx"],
    bundle: true, write: false, format: "esm", platform: "browser", define: {
      "import.meta.env": "{}",
      "import.meta.env.VITE_BIOMETRICS_VOICEPRINTS": JSON.stringify("true"),
      "import.meta.env.VITE_BIOMETRICS_VOICEPRINT_FAMILY": JSON.stringify("true"),
    } });
  const bundle = built.outputFiles[0].text;
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({ offline: true, serviceWorkers: "block", viewport: { width: 390, height: 844 } });
    let canInvite = true;
    let approved = false;
    let authorized = false;
    let discoveries = 0;
    const requests: Record<string, unknown>[] = [];
    const unexpected: string[] = [];
    await context.route("**/*", async (route) => {
      const req = route.request();
      const { origin, pathname, searchParams } = new URL(req.url());
      if (origin === app) {
        if (pathname === "/") return route.fulfill({ contentType: "text/html", body: '<div id="root"></div><script type="module" src="/bundle.js"></script>' });
        if (pathname === "/bundle.js") return route.fulfill({ contentType: "text/javascript", body: bundle });
        if (pathname === "/voiceprint-connect/" || pathname === "/voiceprint-connect/callback.js") {
          return route.fulfill({ path: frontend + "public" + pathname + (pathname.endsWith("/") ? "index.html" : "") });
        }
        if (pathname === "/favicon.ico") return route.fulfill({ status: 204 });
      }
      if (origin === api) {
        const headers = { "access-control-allow-origin": app, "access-control-allow-headers": "authorization,content-type" };
        if (req.method() === "OPTIONS") return route.fulfill({ headers, status: 204 });
        if (pathname === "/api/auth/oauth2/authorize") {
          authorized = searchParams.get("client_id") === "ok_b7f45f3f3a0cb66ebc361bd4badfe15d" &&
            searchParams.get("redirect_uri") === `${app}/voiceprint-connect/` && searchParams.get("code_challenge_method") === "S256";
          const callback = `${app}/voiceprint-connect/?code=fixture&state=${encodeURIComponent(searchParams.get("state")!)}`;
          return route.fulfill({ contentType: "text/html", body: `<meta http-equiv="refresh" content="0;url=${callback}">` });
        }
        if (pathname === "/api/auth/oauth2/token" && authorized) {
          expect(new URLSearchParams(req.postData()!).get("client_id")).toBe("ok_b7f45f3f3a0cb66ebc361bd4badfe15d");
          return route.fulfill({ headers, json: { access_token: "fixture", expires_in: 3600 } });
        }
        if (req.headers().authorization === "Bearer fixture") {
          if (pathname === "/api/biometrics/consent-links/family-grants" && req.method() === "GET") {
            discoveries++;
            const grants = approved ? [peer, { ...peer, ownerDid: `did:pkh:eip155:1:0x${"c".repeat(40)}`,
              delegationCid: "unnamed-peer", optionalDisplayName: null }] : [];
            return route.fulfill({ headers, json: { familyScope: scope, requesterDid, canInvite, grants } });
          }
          if (pathname === "/api/biometrics/consent-links" && req.method() === "POST") {
            requests.push(req.postDataJSON());
            return route.fulfill({ headers, status: 201, json: { familyScope: scope, linkId: "fixture", expiresAt } });
          }
        }
      }
      unexpected.push(`${req.method()} ${req.resourceType()}`);
      await route.abort();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8_000);
    await page.goto(app);
    const toggle = page.getByRole("checkbox", { name: "Ask for all TinyCloud One devices" });
    const refresh = page.getByRole("button", { name: "Refresh voiceprint permissions" });
    await page.getByRole("button", { name: "Connect OpenKey" }).click();
    await toggle.waitFor();
    expect(await page.getByText("Preview Contact", { exact: true }).count()).toBe(0);
    expect(await toggle.isChecked()).toBe(false);
    expect(await page.getByText(/Declining changes nothing/).isVisible()).toBe(true);
    await page.getByRole("button", { name: "Ask again for all devices" }).click();
    expect(await toggle.isChecked()).toBe(true);
    expect(await page.getByPlaceholder("Colleague name (optional)").inputValue()).toBe("Alice Chen");
    expect(requests).toHaveLength(0);
    await page.getByTestId("create-voiceprint-invite-btn").click();
    await page.getByText(/All-device invite created/).waitFor();
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ familyScope: scope, purpose: "voiceprint_peer_match", requesterDid });
    expect(await toggle.isChecked()).toBe(false);
    approved = true;
    await refresh.click();
    await page.getByText(/Revoking all-device access/).waitFor();
    expect(await page.getByText("Alice Chen", { exact: true }).count()).toBe(1);
    await page.getByLabel("Name in your notes").fill("Bob Stone");
    await page.getByRole("button", { name: "Save name" }).click();
    await page.getByText("Bob Stone", { exact: true }).waitFor();
    canInvite = false;
    await refresh.click();
    await page.getByText("Bob Stone", { exact: true }).waitFor();
    expect(await toggle.count()).toBe(0);
    expect(discoveries).toBe(3);
    expect(unexpected).toEqual([]);
  } finally {
    await browser.close();
  }
}, 60_000);
