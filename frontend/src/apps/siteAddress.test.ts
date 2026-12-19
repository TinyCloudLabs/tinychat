import { expect, test } from "bun:test";
import { PATHS, screenFor } from "@/shell/routes";
import { openSitePath, siteTargetOf, siteUrl } from "./siteAddress";

test("an address, a bare host and a site's name all point to the site, path and query kept", () => {
  expect(siteTargetOf(" https://My-App.tinycloud.site/Reports/a?b=C#frag ")).toEqual({ host: "my-app.tinycloud.site", path: "/Reports/a?b=C" });
  expect(siteTargetOf("my-app.tinycloud.site")).toEqual({ host: "my-app.tinycloud.site", path: "/" });
  expect(siteTargetOf("my-app")).toEqual({ host: "my-app.tinycloud.site", path: "/" });
});

test("anything that isn't a tinycloud.site site is refused", () => {
  for (const input of [
    "", "   ", "two words", "http://my-app.tinycloud.site", "https://tinycloud.site", "https://example.com", "https://a.b.tinycloud.site",
    "https://my-app.tinycloud.site.example.com", "https://my-app.tinycloud.site@example.com", "https://me@my-app.tinycloud.site",
    "https://my-app.tinycloud.site:8443", "javascript://my-app.tinycloud.site", "-bad.tinycloud.site",
  ]) expect([input, siteTargetOf(input)]).toEqual([input, null]);
});

test("One's address for a site opens its screen, under Apps, and reads back the same site", () => {
  const target = { host: "my-app.tinycloud.site", path: "/r?x=1&y=2" };
  const url = new URL(openSitePath(target), "https://tinycloud.one");
  expect(url.pathname).toBe(PATHS.openSite);
  expect(siteTargetOf(url.searchParams.get("site")!)).toEqual(target);
  expect(siteUrl(target)).toBe("https://my-app.tinycloud.site/r?x=1&y=2");
  for (const addApp of [true, false]) expect(screenFor(PATHS.openSite, addApp)).toEqual({ id: "openSite", destination: "apps", noteId: null });
});
