// A build with One's new navigation and Add an app on (VITE_ONE_APPS, VITE_ONE_NAV and VITE_ONE_ADD_APP all "true"), as
// previews build: the shell and the Apps page take it from the flags alone. Run by src/shell/oneNav.flag.test.ts in its
// own process, with those flags in its environment.
import { afterAll, describe, expect, test } from "bun:test";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";

import type { SessionStore } from "@tinyboilerplate/client";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";

import { ADD_APP_TITLE, APP_NAMES, CONNECTORS_NAME, MAIN_TAB_LABEL, PILL_LABELS } from "@/apps/strings";
import { CaptureSurface } from "@/capture/CaptureSurface";
import { DesktopCaptureHome } from "@/capture/home/desktop/DesktopCaptureHome";
import { MeetingSourcesInline } from "@/capture/meetingSources/MeetingSourcesDialog";
import { StaticRecorderProvider } from "@/capture/recorder/RecorderProvider";
import { ConnectorsPage } from "@/chat/ConnectorsPage";
import { APPS_PIN } from "@/lib/homeStrings";
import { AppsPage } from "@/home/AppsPage";
import { AppShell } from "@/shell/AppShell";
import { NAV_APP_IDS } from "@/shell/navApps";
import { ONE_ADD_APP_ENABLED, ONE_NAV_ENABLED } from "@/shell/navPins";
import { PATHS, screenFor } from "@/shell/routes";
import { installDom } from "@/test/dom";

// The Apps page reads the page's origin.
afterAll(installDom());

const ACCOUNT = "did:pkh:eip155:1:0x00000000000000000000000000000000000000a1";
const render = (node: ReactNode, path: string) => renderToStaticMarkup(<MemoryRouter initialEntries={[path]}>{node}</MemoryRouter>);

describe("One's new navigation and Add an app on", () => {
  test("the build reads the flags", () => {
    expect(ONE_NAV_ENABLED).toBe(true);
    expect(ONE_ADD_APP_ENABLED).toBe(true);
  });

  test("a phone gets the pill with the main tab, Chat, Apps and You", () => {
    const markup = render(
      <AppShell
        screen={screenFor(PATHS.chat)}
        accountDid={ACCOUNT}
        platform="web"
        pendingMeetings={0}
        chat={<p>chat-slot</p>}
        capture={<p>capture-slot</p>}
        connectors={<p>connectors-slot</p>}
        settings={<p>settings-slot</p>}
        feed={<p>feed-slot</p>}
        apps={<p>apps-slot</p>}
      />,
      PATHS.chat,
    );
    expect(markup).not.toContain('data-testid="tab-bar"');
    const pill = markup.slice(markup.indexOf('data-testid="pill-bar"'), markup.indexOf("</nav>", markup.indexOf('data-testid="pill-bar"')));
    expect([...pill.matchAll(/aria-label="([^"]*)"/g)].map((match) => match[1])).toEqual([MAIN_TAB_LABEL, PILL_LABELS.chat, PILL_LABELS.apps, PILL_LABELS.you]);
  });

  test("the Apps page is the grid, ending with Add an app, with no Pin row; Add an app has its own screen", () => {
    const markup = render(<AppsPage accountDid={ACCOUNT} />, PATHS.apps);
    expect(markup).toContain(`href="${PATHS.addApp}"`);
    expect(markup).toContain(ADD_APP_TITLE);
    expect(markup).toContain(`>${APP_NAMES["xyz.tinycloud.share"]}<`);
    expect(markup).not.toContain(`>${APPS_PIN}<`);
    expect(screenFor(PATHS.addApp).id).toBe("addApp");
  });

  test("Share can be pinned", () => {
    expect(NAV_APP_IDS).toContain("xyz.tinycloud.share");
  });

  test("on Mac desktop (platform tauri), OneAppsPage opens unframed apps in 1 click directly from the grid", async () => {
    const { PlatformContext } = await import("@/lib/platform");
    const markup = render(
      <PlatformContext.Provider value="tauri">
        <AppsPage accountDid={ACCOUNT} />
      </PlatformContext.Provider>,
      PATHS.apps,
    );
    expect(markup).toContain('href="https://secrets.tinycloud.xyz/app"');
    expect(markup).toContain('target="_blank"');
    expect(markup).toContain("lucide-arrow-up-right");
  });

  test("Recording and Connectors render one AppBar heading without duplicate PageHeaders, inline actions, and inline sources", () => {
    const tcw = { did: ACCOUNT } as unknown as TinyCloudWeb;
    const sessionStore = {} as SessionStore;
    const noop = () => {};

    const phoneCapture = render(
      <StaticRecorderProvider value={{ available: true }}>
        <AppShell
          screen={screenFor(PATHS.capture)}
          accountDid={ACCOUNT}
          platform="ios"
          pendingMeetings={0}
          chat={<p>chat-slot</p>}
          capture={<CaptureSurface tcw={tcw} backendUrl="http://127.0.0.1" sessionStore={sessionStore} active screen={screenFor(PATHS.capture)} />}
          connectors={<p>connectors-slot</p>}
          settings={<p>settings-slot</p>}
          feed={<p>feed-slot</p>}
          apps={<p>apps-slot</p>}
        />
      </StaticRecorderProvider>,
      PATHS.capture,
    );
    const captureHome = phoneCapture.slice(
      phoneCapture.indexOf('data-testid="capture-home"'),
      phoneCapture.indexOf('data-testid="capture-library"'),
    );
    expect(captureHome.match(/<h1/g)).toBeNull();
    expect(phoneCapture).toContain(`>${APP_NAMES.capture}<`);
    expect(phoneCapture).not.toContain(">Capture<");
    expect(captureHome.indexOf('data-testid="capture-actions"')).toBeLessThan(captureHome.indexOf('data-testid="capture-recent"'));

    const desktopCapture = render(
      <StaticRecorderProvider value={{ available: true }}>
        <DesktopCaptureHome
          tcw={tcw}
          backendUrl="http://127.0.0.1"
          sessionStore={sessionStore}
          layout="desktop"
          inProgress={{ upload: null, paused: null, meetings: [], busyId: null, onOpenUpload: noop, onContinue: noop, onOpenMeeting: noop, onEnd: noop }}
          recent={{ status: "ready", items: [] }}
          onRetryRecent={noop}
          onUpload={noop}
          onMeeting={noop}
          now={new Date(2026, 9, 9, 9, 41)}
        />
      </StaticRecorderProvider>,
      PATHS.capture,
    );
    expect(desktopCapture.match(/<h1/g)).toBeNull();
    expect(desktopCapture).toContain('data-testid="capture-library-link"');

    const connectorsShell = render(
      <AppShell
        screen={screenFor(PATHS.connectors)}
        accountDid={ACCOUNT}
        platform="web"
        pendingMeetings={0}
        chat={<p>chat-slot</p>}
        capture={<p>capture-slot</p>}
        connectors={
          <>
            <ConnectorsPage tcw={tcw} backendUrl="http://127.0.0.1" sessionStore={sessionStore} />
            <MeetingSourcesInline tcw={tcw} backendUrl="http://127.0.0.1" sessionStore={sessionStore} />
          </>
        }
        settings={<p>settings-slot</p>}
        feed={<p>feed-slot</p>}
        apps={<p>apps-slot</p>}
      />,
      PATHS.connectors,
    );
    expect(connectorsShell.match(/<h1/g)).toHaveLength(1);
    expect(connectorsShell).toContain(`>${CONNECTORS_NAME}<`);
    expect(connectorsShell).toContain('data-testid="meeting-sources-inline"');
    expect(connectorsShell).not.toContain('class="ms-entry"');
  });
});
