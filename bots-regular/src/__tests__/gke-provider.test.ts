import { afterAll, describe, expect, test } from "bun:test";
import { DEFAULT_RESOURCES } from "@getenergy/gke-sandboxes";
import { botIdFor } from "../../../bots/src/owner";
import { sandboxPolicySpec } from "../egress-policy";
import { GkeProvider } from "../gke-provider";
import { BRIDGE_PORT } from "../launcher";
import { sandboxIdFor } from "../provider";

const A = "did:pkh:eip155:1:0x00000000000000000000000000000000000000aa";
const B = "did:pkh:eip155:1:0x00000000000000000000000000000000000000bb";
const ID_A = sandboxIdFor(botIdFor(A, "main"));
const ID_B = sandboxIdFor(botIdFor(B, "main"));
const ID_NEW = sandboxIdFor(botIdFor(A, "0123456789abcdef0123456789abcdef"));
const MANAGER = { "app.kubernetes.io/managed-by": "gke-sandboxes" };
const RESTORE = "podsnapshot.gke.io/ps-name";

interface Metadata {
  name: string;
  uid: string;
  resourceVersion: string;
  creationTimestamp: string;
  labels: Record<string, string>;
  annotations: Record<string, string>;
}

let serial = 0;
const metadata = (name: string, labels: Record<string, string>, annotations: Record<string, string> = {}, created = "2026-11-19T00:00:00Z"): Metadata =>
  ({ name, uid: `uid-${++serial}`, resourceVersion: String(serial), creationTimestamp: created, labels, annotations });
const snapshot = (name: string, id: string, createdMs: string, created: string) => ({
  metadata: metadata(name, { ...MANAGER, "energy-sandbox": id, "energy-created-ms": createdMs }, {}, created),
  status: { conditions: [{ type: "Ready", status: "True" }] },
});

// A's sandbox has a snapshot, and an older one from an earlier sandbox under the same id; B's has its own.
const snapshots = [
  snapshot("snap-a", ID_A, "1000", "2026-11-18T10:00:00Z"),
  snapshot("snap-a-earlier-sandbox", ID_A, "500", "2026-11-18T09:00:00Z"),
  snapshot("snap-b", ID_B, "2000", "2026-11-18T11:00:00Z"),
];
const pods: { metadata: Metadata; status: unknown }[] = [];
const posted: { labels: Record<string, string>; annotations: Record<string, string> }[] = [];

function matches(labels: Record<string, string>, selector: string): boolean {
  return selector.split(",").every(term => {
    const [key, value] = term.split("=");
    return value === undefined ? key! in labels : labels[key!] === value;
  });
}

/** Enough of the Kubernetes API for one acquire: lists, pod creation and the network policy. */
const api = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    const selector = url.searchParams.get("labelSelector") ?? "";
    if (url.pathname.endsWith("/networkpolicies/sandboxes")) {
      return Response.json({ metadata: { name: "sandboxes" }, spec: sandboxPolicySpec("bots-regular", 8081, BRIDGE_PORT) });
    }
    if (url.pathname.endsWith("/podsnapshots") && req.method === "GET") {
      return Response.json({ items: snapshots.filter(item => matches(item.metadata.labels, selector)) });
    }
    if (url.pathname.endsWith("/pods") && req.method === "GET") {
      return Response.json({ items: pods.filter(item => matches(item.metadata.labels, selector)) });
    }
    if (url.pathname.endsWith("/pods") && req.method === "POST") {
      const body = await req.json() as { metadata: { name: string; labels: Record<string, string>; annotations: Record<string, string> } };
      posted.push({ labels: body.metadata.labels, annotations: body.metadata.annotations });
      // As GKE leaves it once started, and as the library leaves it once it has checked a restore.
      const pod = {
        metadata: metadata(body.metadata.name, body.metadata.labels, { ...body.metadata.annotations, "getenergy.com/restore-verified": "true" }),
        status: { phase: "Running", podIP: "10.0.0.9", conditions: [{ type: "Ready", status: "True" }] },
      };
      pods.push(pod);
      return Response.json(pod);
    }
    return new Response(null, { status: 404 });
  },
});
afterAll(() => void api.stop(true));

describe("the snapshot a sandbox starts from", () => {
  test("comes only from the library's record of that sandbox id, which only the owner and bot make", async () => {
    const provider = new GkeProvider({
      apiUrl: `http://127.0.0.1:${api.port}`,
      token: async () => "test-token",
      namespace: "sandboxes",
      serviceAccount: "sandbox",
      image: `example.invalid/sandbox@sha256:${"0".repeat(64)}`,
      resources: DEFAULT_RESOURCES,
      serviceNamespace: "bots-regular",
      gatewayPort: 8081,
    });
    for (const id of [ID_A, ID_B, ID_NEW]) await provider.acquire(id, AbortSignal.timeout(10_000));

    expect(posted.map(pod => (RESTORE in pod.annotations ? pod.annotations[RESTORE] : "no snapshot"))).toEqual(["snap-a", "snap-b", "no snapshot"]);
    expect(posted.map(pod => pod.labels)).toEqual([
      { ...MANAGER, "energy-sandbox": ID_A, "energy-created-ms": "1000" },
      { ...MANAGER, "energy-sandbox": ID_B, "energy-created-ms": "2000" },
      { ...MANAGER, "energy-sandbox": ID_NEW, "energy-created-ms": expect.stringMatching(/^\d+$/) },
    ]);
  });
});
