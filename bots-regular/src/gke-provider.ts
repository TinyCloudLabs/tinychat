// The gke-sandboxes provider: @getenergy/gke-sandboxes 0.3.0 on Google Cloud. Used by a deployed service and by
// scripts/real-cluster-check.ts; the tests use LocalProvider.

import { readFile } from "node:fs/promises";
import { GkeSandboxes, KubernetesApi, type SandboxResources } from "@getenergy/gke-sandboxes";
import { SandboxPolicy, sandboxPolicySpec } from "./egress-policy";
import { BRIDGE_PORT } from "./launcher";
import { type ExecResult, SANDBOX_ID, type SandboxProvider, type SandboxUse } from "./provider";

/** Where the bridge lives in the sandbox image (Dockerfile target `sandbox`). */
export const BRIDGE_SCRIPT = "/opt/bridge/bridge.ts";
export const ARM_COMMAND = "bun /opt/bridge/arm.ts";

export interface GkeProviderOptions {
  /** The Kubernetes API: https://kubernetes.default.svc inside the cluster, the cluster's DNS endpoint outside. */
  apiUrl: string;
  /** An access token for an identity bound to the library's `sandbox-controller` Role. */
  token: () => Promise<string>;
  namespace: string;
  serviceAccount: string;
  /** The sandbox image, pinned by digest. */
  image: string;
  /** What each sandbox reserves on its machine and may use at most (config.ts). */
  resources: SandboxResources;
  /** This service's namespace and the gateway container's port: all that the sandbox network policy lets out. */
  serviceNamespace: string;
  gatewayPort: number;
}

/** Inside the cluster: the service account token the kubelet keeps current, read for every call as it rotates. */
export const inClusterToken = async () =>
  (await readFile("/var/run/secrets/kubernetes.io/serviceaccount/token", "utf8")).trim();

export class GkeProvider implements SandboxProvider {
  readonly #sandboxes: GkeSandboxes;
  /** The sandbox namespace's network policy, checked before every start. */
  readonly policy: SandboxPolicy;
  /** The `touch` that `acquire` returned, per sandbox; the library offers no other. */
  readonly #touches = new Map<string, () => Promise<void>>();

  constructor(options: GkeProviderOptions) {
    const api = new KubernetesApi(options.apiUrl, options.token);
    this.policy = new SandboxPolicy(api, options.namespace, sandboxPolicySpec(options.serviceNamespace, options.gatewayPort, BRIDGE_PORT));
    this.#sandboxes = new GkeSandboxes(api, {
      namespace: options.namespace,
      serviceAccount: options.serviceAccount,
      image: options.image,
      resources: options.resources,
      // Starts the bridge with every pod.
      boot: () => ({ shell: `exec bun ${BRIDGE_SCRIPT}`, args: [] }),
      memoryWatchdog: { protect: [BRIDGE_SCRIPT] },
      // The service's own sleep call succeeds one second after its last touch. The library's sweeper sleeps sandboxes
      // left awake after its own idle time.
      idleTimeoutMs: 1000,
      onOperation: ({ operation, outcome, labels, durationMs, error }) =>
        console.log(JSON.stringify({
          bots: "sandbox",
          operation,
          outcome,
          sandbox: labels["energy-sandbox"],
          duration_ms: durationMs,
          error: error ? String(error).slice(0, 300) : undefined,
        })),
    });
  }

  async acquire(id: string, signal: AbortSignal): Promise<void> {
    await this.policy.ensure();
    const { touch } = await this.#sandboxes.acquire(id, signal);
    this.#touches.set(id, touch);
  }

  async exec(id: string, command: string, env: Record<string, string>, timeoutSeconds: number): Promise<ExecResult> {
    const result = await this.#sandboxes.environment(id, "started").process.executeCommand(command, "/", env, timeoutSeconds);
    return { exitCode: result.exitCode, output: result.result };
  }

  async endpoint(id: string, port: number): Promise<string> {
    return (await this.#sandboxes.endpoint({ id }, port)).url;
  }

  async touch(id: string): Promise<void> {
    await this.#touches.get(id)?.();
  }

  async sleep(id: string): Promise<void> {
    this.#touches.delete(id);
    await this.#sandboxes.sleep(id);
  }

  async destroy(id: string): Promise<void> {
    this.#touches.delete(id);
    await this.#sandboxes.delete(id);
  }

  /** Last used: the newest of the pod's last touch, the newest snapshot and the sandbox's creation. */
  async list(): Promise<SandboxUse[]> {
    return (await this.#sandboxes.list({}))
      .filter(record => SANDBOX_ID.test(record.name))
      .map(record => ({
        id: record.name,
        lastUsedMs: Math.max(
          record.createdMs || 0,
          record.sleptMs ?? 0,
          Number(record.pod?.metadata.annotations?.["getenergy.com/acquired-ms"]) || 0,
        ),
      }));
  }
}
