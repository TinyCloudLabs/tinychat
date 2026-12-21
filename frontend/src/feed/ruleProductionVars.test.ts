import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { feedRuleApprovalEnabled } from "./ruleApprovalFeature";

// Production web builds read VITE_* only from [env.production.vars] in wrangler.toml; phone and desktop builds read
// frontend/.env.production (docs/deployment.md).
const read = (relative: string) => readFileSync(new URL(relative, import.meta.url), "utf8");

test("production web builds turn Feed rules on", () => {
  const wrangler = Bun.TOML.parse(read("../../../wrangler.toml")) as { env: { production: { vars: Record<string, string> } } };
  expect(feedRuleApprovalEnabled(wrangler.env.production.vars)).toBe(true);
});

test("phone and desktop builds turn Feed rules on", () => {
  const line = read("../../.env.production").split("\n").filter((item) => item.startsWith("VITE_FEED_RULE_APPROVAL_ENABLED="));
  expect(line).toHaveLength(1);
  expect(feedRuleApprovalEnabled({ VITE_FEED_RULE_APPROVAL_ENABLED: line[0]!.split("=")[1]!.trim() })).toBe(true);
});
