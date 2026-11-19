// The NetworkPolicy named "sandboxes" in the sandbox namespace, kept by this service. It takes the place of the
// library's policy with the same name. The service writes it before its first sandbox starts, again whenever it
// finds it changed, and checks it before every sandbox start.

import { isDeepStrictEqual } from "node:util";
import type { KubernetesApi } from "@getenergy/gke-sandboxes";

export const POLICY_NAME = "sandboxes";
/** The label the library puts on every sandbox pod. */
const SANDBOX_POD = { "app.kubernetes.io/managed-by": "gke-sandboxes" };
/** The label on this service's pod (deploy/bots-regular.yaml). */
const SERVICE_POD = { app: "bots-regular" };
/** How long a check of the policy stands before a sandbox start checks it again. */
const CHECKED_FOR_MS = 60_000;

/** The parts of a NetworkPolicy spec this service writes. */
export interface NetworkPolicySpec {
  podSelector: unknown;
  policyTypes: string[];
  ingress: unknown[];
  egress: unknown[];
}

/**
 * Sandbox pods may send DNS queries to the cluster's DNS pods and requests to the gateway port of this service's pod,
 * and nothing else. Only this service's pod may reach a sandbox, on the bridge port.
 */
export function sandboxPolicySpec(serviceNamespace: string, gatewayPort: number, bridgePort: number): NetworkPolicySpec {
  const servicePod = {
    namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": serviceNamespace } },
    podSelector: { matchLabels: SERVICE_POD },
  };
  return {
    podSelector: { matchLabels: SANDBOX_POD },
    policyTypes: ["Ingress", "Egress"],
    ingress: [{ from: [servicePod], ports: [{ protocol: "TCP", port: bridgePort }] }],
    egress: [
      {
        to: [{
          namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "kube-system" } },
          podSelector: { matchExpressions: [{ key: "k8s-app", operator: "In", values: ["kube-dns", "node-local-dns"] }] },
        }],
        ports: [{ protocol: "UDP", port: 53 }, { protocol: "TCP", port: 53 }],
      },
      { to: [servicePod], ports: [{ protocol: "TCP", port: gatewayPort }] },
    ],
  };
}

export class SandboxPolicy {
  readonly #api: Pick<KubernetesApi, "request">;
  readonly #path: string;
  readonly #spec: NetworkPolicySpec;
  #checkedAt = 0;
  #checking: Promise<void> | undefined;

  constructor(api: Pick<KubernetesApi, "request">, namespace: string, spec: NetworkPolicySpec) {
    this.#api = api;
    this.#path = `/apis/networking.k8s.io/v1/namespaces/${namespace}/networkpolicies`;
    this.#spec = spec;
  }

  /** Resolves once the policy was found as written within the last minute; writes it first when it was not. */
  ensure(now = Date.now()): Promise<void> {
    if (now - this.#checkedAt < CHECKED_FOR_MS) return Promise.resolve();
    this.#checking ??= this.check().finally(() => { this.#checking = undefined; });
    return this.#checking;
  }

  /** Reads the policy; creates it when missing and replaces its spec when it differs. Throws if it still differs. */
  async check(): Promise<void> {
    const live = await this.#read();
    if (isDeepStrictEqual(live, this.#spec)) {
      this.#checkedAt = Date.now();
      return;
    }
    if (live === null) {
      await this.#api.request("POST", this.#path, {
        apiVersion: "networking.k8s.io/v1",
        kind: "NetworkPolicy",
        metadata: { name: POLICY_NAME },
        spec: this.#spec,
      });
    } else {
      await this.#api.request("PATCH", `${this.#path}/${POLICY_NAME}`, [{ op: "replace", path: "/spec", value: this.#spec }]);
    }
    console.log(JSON.stringify({ bots: "sandbox_policy", action: live === null ? "created" : "replaced" }));
    if (!isDeepStrictEqual(await this.#read(), this.#spec)) throw new Error("sandbox network policy differs after writing it");
    this.#checkedAt = Date.now();
  }

  async #read(): Promise<unknown> {
    const found = await this.#api.request("GET", `${this.#path}/${POLICY_NAME}`);
    if (found === null) return null;
    return found && typeof found === "object" && "spec" in found ? found.spec : {};
  }
}
