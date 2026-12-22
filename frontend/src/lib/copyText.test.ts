import { expect, test } from "bun:test";
import { installDom } from "@/test/dom";
import { copyText } from "./copyText";

test("clipboard denial and a throwing fallback leave no copied text in the dialog and preserve keyboard focus", async () => {
  const restore = installDom();
  try {
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    const button = document.createElement("button");
    dialog.append(button);
    document.body.append(dialog);
    button.focus();
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async () => { throw new Error("denied"); } } });
    document.execCommand = () => { throw new Error("unavailable"); };
    expect(await copyText("synthetic")).toBe(false);
    expect(document.querySelector("textarea")).toBeNull();
    expect(document.activeElement).toBe(button);
    document.execCommand = () => dialog.querySelector("textarea")?.value === "synthetic";
    expect(await copyText("synthetic")).toBe(true);
    expect(document.querySelector("textarea")).toBeNull();
  } finally {
    restore();
  }
});
