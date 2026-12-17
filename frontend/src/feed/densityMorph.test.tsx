import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { MotionGlobalConfig } from "motion/react";
import { createRoot, type Root } from "react-dom/client";
import { installDom } from "@/test/dom";
import { MorphConfig, MorphItem, MotionFeatures } from "./densityMorph";

let restore: (() => void) | undefined;
const roots = new Set<Root>();

afterEach(async () => {
  for (const root of roots) await act(async () => root.unmount());
  roots.clear();
  MotionGlobalConfig.skipAnimations = false;
  restore?.();
  restore = undefined;
});

function renderTree() {
  restore ??= installDom();
  MotionGlobalConfig.skipAnimations = true;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.add(root);
  return {
    host,
    async update(next: React.ReactNode) {
      await act(async () => root.render(<MotionFeatures><MorphConfig><ul>{next}</ul></MorphConfig></MotionFeatures>));
    },
  };
}

test("MorphItem with morph=false renders a plain <li> with no Motion wrapper div and forwards attributes", async () => {
  const view = renderTree();
  await view.update(
    <MorphItem morph={false} contentKey="full" data-card-key="k1" className="custom-card">
      <article data-body="true">Expanded body</article>
    </MorphItem>,
  );
  const li = view.host.querySelector<HTMLLIElement>('li[data-card-key="k1"]');
  expect(li).not.toBeNull();
  expect(li?.className).toContain("custom-card");
  expect(li?.className).not.toContain("data-[morphing]:overflow-clip");
  // Direct child is the article itself, with no intermediate Motion MorphContent wrapper div.
  expect(li?.firstElementChild?.tagName).toBe("ARTICLE");
  expect(li?.textContent).toBe("Expanded body");
});

test("MorphItem toggles cleanly between morph=false (Expanded) and morph=true (Compact/Cards)", async () => {
  const view = renderTree();
  await view.update(
    <MorphItem key="card-1" morph={false} contentKey="full" data-card-key="k1">
      <article>Full view</article>
    </MorphItem>,
  );
  expect(view.host.querySelector('li[data-card-key="k1"]')?.firstElementChild?.tagName).toBe("ARTICLE");

  await view.update(
    <MorphItem key="card-1" morph={true} contentKey="compact" data-card-key="k1">
      <article>Compact view</article>
    </MorphItem>,
  );
  const compactLi = view.host.querySelector('li[data-card-key="k1"]');
  expect(compactLi?.textContent).toBe("Compact view");
  expect(compactLi?.className).toContain("data-[morphing]:overflow-clip");
  expect(compactLi?.firstElementChild?.tagName).toBe("DIV");

  await view.update(
    <MorphItem key="card-1" morph={false} contentKey="full" data-card-key="k1">
      <article>Back to full</article>
    </MorphItem>,
  );
  const backLi = view.host.querySelector('li[data-card-key="k1"]');
  expect(backLi?.textContent).toBe("Back to full");
  expect(backLi?.firstElementChild?.tagName).toBe("ARTICLE");
});
