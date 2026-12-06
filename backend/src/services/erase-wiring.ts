import type { TinyCloudNode } from "@tinycloud/node-sdk";
import { CONNECTOR_REGISTRY, LEDGER_ONLY_SOURCES } from "../routes/connector-webhooks.js";
import type { BackendStorageLane } from "./backend-storage-lane.js";
import { CredentialStore, KvCredentialRowStore } from "./credential-store.js";
import { EraseService } from "./erase-address.js";
import { createEraseRoots, createEraseSteps, type EraseStepPorts } from "./erase-steps.js";
import { createNodeEraseKv, EraseStore, type EraseKv } from "./erase-store.js";
import { createRecordingsEraser, purgePrivateCloud, type RecordingsEraserOptions } from "./recordings-erase.js";
import { KvTranscriptDeliveryStore } from "./transcript-delivery.js";

export interface EraseState {
  kv: EraseKv;
  store: EraseStore;
}

/** The erase's own storage and the in-memory tombstone set. Built before the session middleware, which reads the set. */
export function createEraseState(node: TinyCloudNode, lane: BackendStorageLane): EraseState {
  const kv = createNodeEraseKv(node, lane);
  return { kv, store: new EraseStore(kv) };
}

export interface AccountEraseDeps {
  node: TinyCloudNode;
  lane: BackendStorageLane;
  state: EraseState;
  /** Absent while the meeting transcriber is off; the index row is erased regardless. */
  transcriberApi?: RecordingsEraserOptions["api"];
  transcriberPurger?: RecordingsEraserOptions["purger"];
  transcriberIndex: RecordingsEraserOptions["index"] & NonNullable<EraseStepPorts["transcriberIndex"]>;
  privateCloud?: RecordingsEraserOptions["privateCloud"];
  /** The delivery worker's own state store, so its cache is evicted; absent while delivery is off. */
  deliveryStore?: NonNullable<EraseStepPorts["deliveryStore"]>;
  deliveryWorker?: EraseStepPorts["deliveryWorker"];
  calendar?: EraseStepPorts["calendar"];
  abortDrain: NonNullable<EraseStepPorts["abortDrain"]>;
  tokens?: EraseStepPorts["tokens"];
  queue?: EraseStepPorts["queue"];
  control?: EraseStepPorts["control"];
  removeGrants: EraseStepPorts["removeGrants"];
  bots?: EraseStepPorts["bots"];
  trustbotGrants?: EraseStepPorts["trustbotGrants"];
  loadTrustbotGrants?: EraseStepPorts["loadTrustbotGrants"];
}

/** The one address-keyed erase and everything it touches. */
export function createAccountEraseService(deps: AccountEraseDeps): EraseService {
  const sources = [...CONNECTOR_REGISTRY, ...LEDGER_ONLY_SOURCES];
  const recordings = deps.transcriberApi
    ? createRecordingsEraser({ api: deps.transcriberApi, index: deps.transcriberIndex, purger: deps.transcriberPurger, privateCloud: deps.privateCloud })
    : undefined;
  // The credential rows the connectors use, through the same lane and custody.
  const credentials = new CredentialStore(new KvCredentialRowStore(deps.node, deps.lane));
  return new EraseService({
    store: deps.state.store,
    kv: deps.state.kv,
    roots: createEraseRoots(sources, deps.trustbotGrants ?? [], deps.loadTrustbotGrants),
    steps: createEraseSteps({
      kv: deps.state.kv,
      sources,
      calendar: deps.calendar,
      deleteCredential: (source, address) => credentials.delete(source, address),
      abortDrain: deps.abortDrain,
      tokens: deps.tokens,
      queue: deps.queue,
      control: deps.control,
      removeGrants: deps.removeGrants,
      bots: deps.bots,
      // Without the capture provider's client nothing here can remove a recording, and the index is the only map to them: an
      // address that has entries is not erased (the step fails and the index row stays) until the provider is configured.
      removeRecordings: recordings
        ? (address) => recordings.removeAll(address)
        : async (address) => ({
            removed: 0,
            deleting: 0,
            listOnly: 0,
            notDeleted: 0,
            failed: (await deps.transcriberIndex.entries(address)).ids.length,
            privateCloud: deps.privateCloud ? await purgePrivateCloud(deps.privateCloud, address) : { deleted: null, failed: false },
          }),
      deliveryStore: deps.deliveryStore ?? new KvTranscriptDeliveryStore(deps.node, deps.lane),
      deliveryWorker: deps.deliveryWorker,
      trustbotGrants: deps.trustbotGrants,
      loadTrustbotGrants: deps.loadTrustbotGrants,
      transcriberIndex: deps.transcriberIndex,
    }),
  });
}
