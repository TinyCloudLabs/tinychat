import { expect, spyOn, test } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { audioBaseKey, blobPartSource, putAudio } from "@/lib/audio/audioStore";
import { createNamingRunner } from "@/lib/speakerNaming/namingRunner";
import { CALL, namingSpace } from "@/lib/speakerNaming/namingSpace.fixture";
import { deleteVoiceprintDelegation, saveVoiceprintDelegation } from "@/lib/speakerNaming/voiceprintDelegationStore";
import { createLiveVoiceprintMatcher } from "@/lib/speakerNaming/voiceprintLiveMatcher";
import { TRANSCRIPTION_SAMPLE_RATE } from "@/lib/voiceNotes/voiceNoteAudio";
import { VOICE_NOTE_SOURCE } from "@/lib/voiceNotes/voiceNoteStore";
import { installDom } from "@/test/dom";
import { VoiceprintInviteButton } from "./VoiceprintInviteButton";

const recordAgain = "No voiceprint in use. Ask this person to record their voice again.";
const modelMismatch = "Different speaker model. Ask this peer to enroll again.";
const notEnrolledBody = { error: "template_not_enrolled" };
const notEnrolled = () => Response.json(notEnrolledBody, { status: 409 });

function pendingConflict() {
  let stream!: ReadableStreamDefaultController<string>;
  const response = new Response(new ReadableStream<string>({
    start(controller) { stream = controller; },
  }), { status: 409 });
  return { response, finish() { stream.enqueue(JSON.stringify(notEnrolledBody)); stream.close(); } };
}

async function setupPeerList() {
  const { tcw, note, metadata, sqlite } = namingSpace();
  const restoreDom = installDom();
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const close = async () => {
    await act(async () => root.unmount());
    restoreDom();
    sqlite.close();
  };
  try {
    const sourceId = "sample-call";
    await note(sourceId, CALL);
    const get = tcw.kv.get.bind(tcw.kv);
    Object.assign(tcw.kv, { async get(key: string, options?: { binary?: boolean }) {
      const res = await get(key);
      if (res.ok && options?.binary && res.data.data instanceof Blob) {
        res.data.data = new Uint8Array(await res.data.data.arrayBuffer());
      }
      return res;
    } });
    await putAudio(tcw.kv, audioBaseKey(VOICE_NOTE_SOURCE, sourceId), blobPartSource(new Blob(["sample"])), {
      fileName: "sample.wav", mimeType: "audio/wav",
    });
    const permission = { delegateId: "sample-grant", ownerDid: "did:test:peer", displayName: "Robin Vale",
      expiresAt: "2099-01-01T00:00:00Z", savedAt: "2030-01-01T00:00:00Z" };
    await saveVoiceprintDelegation(tcw, permission);
    let answer: (delegateId: string) => Response | Promise<Response>;
    let comparisons = 0;
    const matcher = createLiveVoiceprintMatcher({
      tcw, openkeyApiUrl: "https://openkey.example", getAuthToken: async () => "test-token",
      decode: async () => ({ sampleRate: TRANSCRIPTION_SAMPLE_RATE, channels: [new Float32Array(40 * TRANSCRIPTION_SAMPLE_RATE)] }),
      embed: async () => "sample-embedding",
      fetchImpl: (async (_url, init) => {
        comparisons++;
        return answer(JSON.parse(String(init?.body)).delegationCid);
      }) as typeof fetch,
    });
    const run = () => matcher({ sourceId, eligibleLabels: ["Speaker 1", "Speaker 2"], candidateNames: [] }, new AbortController().signal);
    const compare = async (response: Response | Error) => {
      answer = () => {
        if (response instanceof Error) throw response;
        return response.clone();
      };
      const before = comparisons;
      await act(async () => { await run(); });
      return comparisons - before;
    };
    const start = async () => {
      const conflict = pendingConflict();
      const requested = Promise.withResolvers<void>();
      answer = () => { requested.resolve(); return conflict.response; };
      const comparison = run();
      await act(async () => { await requested.promise; });
      return async () => {
        await act(async () => { conflict.finish(); await comparison; });
      };
    };
    const refresh = () => act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Refresh voiceprint permissions"]')!.click());
    await act(async () => root.render(<VoiceprintInviteButton tcw={tcw} openkeyHost="https://openkey.example" variant="inline" />));
    expect(container.textContent).toContain("Robin Vale");
    return { tcw, sourceId, note, metadata, permission, matcher, container, compare, run, start, refresh, close,
      respond: (handler: typeof answer) => { answer = handler; } };
  } catch (error) {
    await close();
    throw error;
  }
}

test("the open peer list shows and clears the record-again warning from comparisons", async () => {
  const { tcw, container, permission, compare, refresh, close } = await setupPeerList();
  try {
    const uninformative = [
      () => Response.json({ error: "biometrics_disabled" }, { status: 404 }),
      () => Response.json({ error: "other_conflict" }, { status: 409 }),
      () => new Response(null, { status: 409 }),
      ...[401, 403, 429, 503].map((status) => () => new Response(null, { status })),
      () => new Error("offline"),
    ];
    for (const fail of uninformative) {
      await compare(fail());
      expect(container.textContent).not.toContain(recordAgain);
    }
    expect(await compare(notEnrolled())).toBe(1);
    expect(container.textContent).toContain(recordAgain);
    for (const fail of uninformative) {
      await compare(fail());
      expect(container.textContent).toContain(recordAgain);
    }
    for (const match of [false, true]) {
      await compare(Response.json({ match }));
      expect(container.textContent).not.toContain(recordAgain);
      expect(await compare(notEnrolled())).toBe(1);
      expect(container.textContent).toContain(recordAgain);
    }
    await act(async () => {
      await saveVoiceprintDelegation(tcw, { ...permission, delegateId: "renewed-grant", savedAt: "2031-01-01T00:00:00Z" });
    });
    await refresh();
    expect(container.textContent).toContain("Robin Vale");
    expect(container.textContent).not.toContain(recordAgain);
    await compare(notEnrolled());
    expect(container.textContent).toContain(recordAgain);
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Remove Robin Vale from saved contacts"]')!.click());
    await refresh();
    expect(container.textContent).not.toContain("Robin Vale");
    expect(container.textContent).not.toContain(recordAgain);
  } finally {
    await close();
  }
});

test("the peer list keeps the record-again line after a permission lookup fails", async () => {
  const { tcw, container, compare, refresh, close } = await setupPeerList();
  try {
    expect(await compare(notEnrolled())).toBe(1);
    expect(container.textContent).toContain(recordAgain);

    const list = spyOn(tcw.kv, "list").mockResolvedValue({
      ok: false, error: { code: "KV_LIST_FAILED", message: "Unavailable" },
    });
    try {
      expect(await compare(notEnrolled())).toBe(0);
    } finally {
      list.mockRestore();
    }

    await refresh();
    expect(container.textContent).toContain("Robin Vale");
    expect(container.textContent).toContain(recordAgain);
  } finally {
    await close();
  }
});

test("the peer list gives the record-again line precedence over a later model mismatch", async () => {
  const { container, compare, refresh, close } = await setupPeerList();
  try {
    await compare(notEnrolled());
    await compare(new Response(null, { status: 422 }));
    await refresh();
    expect(container.textContent).toContain(recordAgain);
    expect(container.textContent).not.toContain(modelMismatch);
  } finally {
    await close();
  }
});

test("a completed comparison leaves the model mismatch visible again", async () => {
  const { container, compare, refresh, close } = await setupPeerList();
  try {
    await compare(new Response(null, { status: 422 }));
    await refresh();
    expect(container.textContent).toContain(modelMismatch);
    await compare(notEnrolled());
    expect(container.textContent).toContain(recordAgain);
    expect(container.textContent).not.toContain(modelMismatch);
    await compare(Response.json({ match: false }));
    await refresh();
    expect(container.textContent).toContain(modelMismatch);
    expect(container.textContent).not.toContain(recordAgain);
  } finally {
    await close();
  }
});

test("the peer list reflects the latest answered comparison", async () => {
  const { container, compare, start, close } = await setupPeerList();
  try {
    const finish = await start();
    try {
      await compare(Response.json({ match: true }));
    } finally {
      await finish();
    }
    expect(container.textContent).not.toContain(recordAgain);
  } finally {
    await close();
  }
});

test("an unanswered comparison does not hide a record-again result", async () => {
  const { container, run, respond, start, close } = await setupPeerList();
  try {
    const finish = await start();
    const requested = Promise.withResolvers<void>();
    const newer = Promise.withResolvers<Response>();
    respond(() => { requested.resolve(); return newer.promise; });
    const comparison = run();
    try {
      await act(async () => { await requested.promise; });
      await finish();
      expect(container.textContent).toContain(recordAgain);
    } finally {
      await act(async () => { newer.resolve(Response.json({ match: true })); await comparison; });
    }
    expect(container.textContent).not.toContain(recordAgain);
  } finally {
    await close();
  }
});

for (const change of ["removal", "replacement"]) {
  test(`a restored permission starts without a record-again line after ${change}`, async () => {
    const { tcw, container, permission, start, refresh, close } = await setupPeerList();
    try {
      const finish = await start();
      try {
        if (change === "removal") {
          await deleteVoiceprintDelegation(tcw, permission.delegateId);
          await refresh();
          expect(container.textContent).not.toContain(permission.displayName);
        } else {
          await saveVoiceprintDelegation(tcw, { ...permission, delegateId: "replacement-grant", savedAt: "2031-01-01T00:00:00Z" });
          await refresh();
          expect(container.textContent).toContain(permission.displayName);
        }
        await saveVoiceprintDelegation(tcw, permission);
        await refresh();
      } finally {
        await finish();
      }
      expect(container.textContent).toContain(permission.displayName);
      expect(container.textContent).not.toContain(recordAgain);
    } finally {
      await close();
    }
  });
}

test("naming saves another peer's name while a conflict body is pending", async () => {
  const { tcw, sourceId, note, metadata, permission, matcher, respond, container, close } = await setupPeerList();
  const conflict = pendingConflict();
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const runner = createNamingRunner({
    tcw, automatic: async () => true, voiceprintEnabled: () => true,
    matchVoiceprints: matcher, read: async () => ({ replies: [], paywall: false }),
  });
  try {
    try {
      await note(sourceId, CALL.filter(({ speaker_name }) => speaker_name !== "Speaker 2"));
      await saveVoiceprintDelegation(tcw, { ...permission, delegateId: "second-grant", ownerDid: "did:test:second",
        displayName: "Morgan West", savedAt: "2029-01-01T00:00:00Z" });
      respond((id) => id === permission.delegateId ? conflict.response : Response.json({ match: true }));
      runner.consider(sourceId);
      const timeout = Promise.withResolvers<void>();
      deadline = setTimeout(timeout.resolve, 750);
      await Promise.race([runner.idle(), timeout.promise]);
      expect(Object.values(metadata(sourceId).speaker_names ?? {})).toContain("Morgan West");
      expect(container.textContent).not.toContain(recordAgain);
    } finally {
      clearTimeout(deadline);
      await act(async () => { conflict.finish(); await runner.idle(); });
    }
    expect(container.textContent).toContain(recordAgain);
  } finally {
    runner.cancelAll();
    await close();
  }
});
