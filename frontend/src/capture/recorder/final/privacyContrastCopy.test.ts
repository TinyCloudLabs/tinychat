// TC-1441: where a Private problem offers Powerful, it says plainly that Powerful is not private and that AssemblyAI
// processes the audio outside TinyCloud's private enclave; no bare "Choose Powerful" / "use Powerful" nudge remains.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { fileProblem } from "@/chat/AudioUploadPanel";
import { POWERFUL_PROVIDER_NAME, POWERFUL_SWITCH_CONTRAST } from "./finalCopy";

const src = (path: string) => readFileSync(join(import.meta.dir, "../../..", path), "utf8");

describe("privacy-contrast copy", () => {
  test("names the provider from the one constant and says it leaves the enclave", () => {
    expect(POWERFUL_SWITCH_CONTRAST).toContain(POWERFUL_PROVIDER_NAME);
    expect(POWERFUL_SWITCH_CONTRAST).toContain("not private");
    expect(POWERFUL_SWITCH_CONTRAST).toContain("outside TinyCloud's private enclave");
    expect(POWERFUL_SWITCH_CONTRAST).toStartWith("explicitly switch to Powerful");
  });

  test("an unsupported file for Private offers Powerful only with the contrast", () => {
    expect(fileProblem({ name: "clip.mov", type: "video/quicktime", size: 10 }, "private-cloud"))
      .toBe(`Private transcription takes MP3, WAV, OGG, M4A/MP4, WebM or FLAC audio. Convert the file, or ${POWERFUL_SWITCH_CONTRAST}.`);
  });

  test("the Private-unavailable and busy messages use the contrast, and the passive nudges are gone", () => {
    const panel = src("chat/AudioUploadPanel.tsx");
    const upload = src("lib/audioUpload.ts");
    expect(panel).toContain("You can ${POWERFUL_SWITCH_CONTRAST}.");
    expect(upload).toContain("Retry later, or ${POWERFUL_SWITCH_CONTRAST}.");
    for (const text of [panel, upload]) {
      expect(text).not.toContain("Choose Powerful");
      expect(text).not.toContain("Use Powerful instead");
      expect(text).not.toContain("or use Powerful.");
    }
  });
});
