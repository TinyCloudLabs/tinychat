import { describe, expect, test } from "bun:test";
import { POLICY_NAME, SandboxPolicy, sandboxPolicySpec } from "../egress-policy";

const PATH = "/apis/networking.k8s.io/v1/namespaces/sandboxes/networkpolicies";
const SPEC = sandboxPolicySpec("bots-regular", 8081, 7070);

/** A Kubernetes API holding at most one policy, recording each call. */
function fakeApi(initial: unknown) {
  let stored: unknown = initial === null ? null : { metadata: { name: POLICY_NAME }, spec: initial };
  const calls: string[] = [];
  return {
    calls,
    set(spec: unknown) { stored = { metadata: { name: POLICY_NAME }, spec }; },
    async request(method: "GET" | "POST" | "PATCH" | "DELETE", path: string, body?: unknown): Promise<unknown> {
      calls.push(`${method} ${path}`);
      if (method === "GET") return structuredClone(stored);
      if (method === "POST") stored = structuredClone(body);
      if (method === "PATCH") {
        const [op] = body as { op: string; path: string; value: unknown }[];
        if (op?.op !== "replace" || op.path !== "/spec") throw new Error("unexpected patch");
        stored = { metadata: { name: POLICY_NAME }, spec: structuredClone(op.value) };
      }
      return stored;
    },
  };
}

describe("the sandbox network policy", () => {
  test("lets sandboxes reach the cluster's DNS pods and the gateway port of the service pod, and nothing else", () => {
    expect(SPEC.policyTypes).toEqual(["Ingress", "Egress"]);
    expect(JSON.stringify(SPEC)).not.toContain("ipBlock");
    expect(SPEC.egress).toEqual([
      {
        to: [{
          namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "kube-system" } },
          podSelector: { matchExpressions: [{ key: "k8s-app", operator: "In", values: ["kube-dns", "node-local-dns"] }] },
        }],
        ports: [{ protocol: "UDP", port: 53 }, { protocol: "TCP", port: 53 }],
      },
      {
        to: [{
          namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "bots-regular" } },
          podSelector: { matchLabels: { app: "bots-regular" } },
        }],
        ports: [{ protocol: "TCP", port: 8081 }],
      },
    ]);
    expect(SPEC.ingress).toEqual([{
      from: [{
        namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "bots-regular" } },
        podSelector: { matchLabels: { app: "bots-regular" } },
      }],
      ports: [{ protocol: "TCP", port: 7070 }],
    }]);
  });

  test("is created when missing, put back when changed, and left alone when it matches", async () => {
    const missing = fakeApi(null);
    await new SandboxPolicy(missing, "sandboxes", SPEC).check();
    expect(missing.calls).toEqual([`GET ${PATH}/${POLICY_NAME}`, `POST ${PATH}`, `GET ${PATH}/${POLICY_NAME}`]);
    expect(await missing.request("GET", "")).toMatchObject({ spec: SPEC });

    // The library's own policy, as a re-apply of its manifests leaves it: everything outside private ranges allowed.
    const libraryPolicy = {
      podSelector: { matchLabels: { "app.kubernetes.io/managed-by": "gke-sandboxes" } },
      policyTypes: ["Egress"],
      egress: [{ to: [{ ipBlock: { cidr: "0.0.0.0/0", except: ["10.0.0.0/8", "169.254.0.0/16"] } }] }],
    };
    const changed = fakeApi(libraryPolicy);
    await new SandboxPolicy(changed, "sandboxes", SPEC).check();
    expect(changed.calls).toEqual([`GET ${PATH}/${POLICY_NAME}`, `PATCH ${PATH}/${POLICY_NAME}`, `GET ${PATH}/${POLICY_NAME}`]);
    expect(await changed.request("GET", "")).toMatchObject({ spec: SPEC });

    const matching = fakeApi(structuredClone(SPEC));
    await new SandboxPolicy(matching, "sandboxes", SPEC).check();
    expect(matching.calls).toEqual([`GET ${PATH}/${POLICY_NAME}`]);
  });

  test("a sandbox start checks it again a minute after the last check, and fails when it cannot be put back", async () => {
    const api = fakeApi(structuredClone(SPEC));
    const policy = new SandboxPolicy(api, "sandboxes", SPEC);
    await policy.ensure();
    api.set({ podSelector: {}, policyTypes: ["Egress"], egress: [{}] });
    await policy.ensure();
    expect(api.calls).toHaveLength(1);
    await policy.ensure(Date.now() + 61_000);
    expect(await api.request("GET", "")).toMatchObject({ spec: SPEC });

    const stuck = {
      async request(method: string): Promise<unknown> {
        return method === "GET" ? { spec: { podSelector: {}, policyTypes: ["Egress"], egress: [{}] } } : {};
      },
    };
    await expect(new SandboxPolicy(stuck, "sandboxes", SPEC).ensure()).rejects.toThrow("sandbox network policy differs after writing it");
  });
});
