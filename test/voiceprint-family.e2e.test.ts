import { expect, test } from "bun:test";
import { createRequire } from "node:module";
import { chromium, webkit } from "playwright";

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
  const engine = process.env.EXO_UI_ENGINE === "webkit" ? webkit : chromium;
  // WebKit's offline mode fails navigation before interception. Route all
  // requests locally, with a closed proxy as a second network boundary.
  const browser = await engine.launch({ headless: true, proxy: { server: "http://127.0.0.1:1" } });
  try {
    const context = await browser.newContext({ offline: engine === chromium, serviceWorkers: "block", viewport: { width: 390, height: 844 } });
    let canInvite = true;
    let approved = false;
    let authorized = false;
    let prompts = 0;
    let rotation = 0;
    let duplicate = false;
    let rejectAccess = false;
    let deny = false;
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
          prompts++;
          authorized = searchParams.get("client_id") === "ok_b7f45f3f3a0cb66ebc361bd4badfe15d" &&
            searchParams.get("redirect_uri") === `${app}/voiceprint-connect/` && searchParams.get("code_challenge_method") === "S256";
          const callback = `${app}/voiceprint-connect/?code=fixture&state=${encodeURIComponent(searchParams.get("state")!)}`;
          return route.fulfill({ contentType: "text/html", body: `<meta http-equiv="refresh" content="0;url=${callback}">` });
        }
        if (pathname === "/api/auth/oauth2/token" && authorized) {
          expect(new URLSearchParams(req.postData()!).get("client_id")).toBe("ok_b7f45f3f3a0cb66ebc361bd4badfe15d");
          const form = new URLSearchParams(req.postData()!);
          if (form.get("grant_type") === "refresh_token") {
            if (form.get("refresh_token") !== `renew-${rotation}`) duplicate = true;
            if (deny || duplicate) return route.fulfill({ headers, status: 400, json: { error: "invalid_grant" } });
            rotation++;
          }
          return route.fulfill({ headers, json: { access_token: `access-${rotation}`, refresh_token: `renew-${rotation}`, expires_in: 300 } });
        }
        if (/^Bearer access-\d+$/.test(req.headers().authorization ?? "")) {
          if (rejectAccess) {
            rejectAccess = false;
            return route.fulfill({ headers, status: 401, json: { error: "Unauthorized" } });
          }
          if (pathname === "/api/biometrics/consent-links/family-grants" && req.method() === "GET") {
            discoveries++;
            const grants = approved ? [{ ...peer, optionalDisplayName: "Bob Stone" }] : [];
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
    const name = page.getByRole("textbox", { name: "Colleague name" });
    const invite = page.getByTestId("create-voiceprint-invite-btn");
    expect(await invite.isDisabled()).toBe(true);
    await name.fill("   ");
    await name.press("Enter");
    expect(await invite.isDisabled()).toBe(true);
    await page.getByRole("button", { name: "Ask again for all devices" }).click();
    expect(await toggle.isChecked()).toBe(true);
    expect(await name.inputValue()).toBe("Alice Chen");
    expect(requests).toHaveLength(0);
    await invite.click();
    await page.getByText(/All-device invite created/).waitFor();
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ familyScope: scope, purpose: "voiceprint_peer_match", requesterDid, recipientName: "Alice Chen" });
    expect(await toggle.isChecked()).toBe(false);
    approved = true;
    await refresh.click();
    await page.getByText(/Revoking all-device access/).waitFor();
    await page.getByText("Bob Stone", { exact: true }).waitFor();
    expect(await page.getByText("Alice Chen", { exact: true }).count()).toBe(0);
    canInvite = false;
    await refresh.click();
    await page.getByText("Bob Stone", { exact: true }).waitFor();
    expect(await toggle.count()).toBe(0);
    expect(discoveries).toBeGreaterThanOrEqual(3);
    const disconnect = page.getByRole("button", { name: /Disconnect voiceprints/ });
    await disconnect.waitFor();
    if (process.env.VOICEPRINT_SCREENSHOT) await page.screenshot({ path: process.env.VOICEPRINT_SCREENSHOT });
    expect(await page.evaluate(async () => {
      const row = await new Promise<any>((resolve, reject) => {
        const db = indexedDB.open("one.voiceprint.renewal.v1");
        db.onsuccess = () => {
          const request = db.result.transaction("vault").objectStore("vault").get(0);
          request.onsuccess = () => { db.result.close(); resolve(request.result); };
          request.onerror = () => reject(request.error);
        };
        db.onerror = () => reject(db.error);
      });
      return row.key instanceof CryptoKey && row.key.extractable === false && row.ciphertext instanceof ArrayBuffer &&
        !/renew-|access-/.test(JSON.stringify([row, localStorage, sessionStorage]));
    })).toBe(true);
    rejectAccess = true;
    await refresh.click();
    await page.getByText("Bob Stone", { exact: true }).waitFor();
    expect(rotation).toBe(1);
    const other = await context.newPage();
    other.setDefaultTimeout(8_000);
    await Promise.all([page.reload(), other.goto(app)]);
    await Promise.all([disconnect.waitFor(), other.getByRole("button", { name: /Disconnect voiceprints/ }).waitFor()]);
    await other.getByText("Bob Stone", { exact: true }).waitFor();
    expect(duplicate).toBe(false);
    expect(rotation).toBe(3);
    await page.reload();
    await disconnect.waitFor();
    expect(rotation).toBe(4);
    expect(prompts).toBe(1);

    // Independent profile: the very same wallet must still connect explicitly.
    const separate = await browser.newContext({ offline: engine === chromium, serviceWorkers: "block" });
    await separate.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.origin === app && url.pathname === "/") return route.fulfill({ contentType: "text/html",
        body: '<div id="root"></div><script type="module" src="/bundle.js"></script>' });
      if (url.origin === app && url.pathname === "/bundle.js") return route.fulfill({ contentType: "text/javascript", body: bundle });
      return route.abort();
    });
    const isolated = await separate.newPage();
    await isolated.goto(app);
    await isolated.getByRole("button", { name: "Connect OpenKey" }).waitFor();
    await separate.close();

    await disconnect.click();
    await other.reload();
    await other.getByRole("button", { name: "Connect OpenKey" }).waitFor();
    await page.getByRole("button", { name: "Connect OpenKey" }).click();
    await disconnect.waitFor();
    deny = true;
    await page.reload();
    await page.getByText("Alice Chen", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Connect OpenKey" }).waitFor();
    await page.reload();
    await page.getByText("Alice Chen", { exact: true }).waitFor();
    expect(prompts).toBe(2);
    expect(duplicate).toBe(false);
    expect(unexpected).toEqual([]);
  } finally {
    await browser.close();
  }
}, 60_000);
