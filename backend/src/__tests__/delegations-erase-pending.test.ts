import { describe, expect, test } from "bun:test";
import { once } from "node:events";
import type { Server } from "node:http";
import express from "express";
import type { NextFunction, Request, Response } from "express";
import type { TinyCloudNode } from "@tinycloud/node-sdk";
import { createDelegationRouter } from "../routes/delegations.js";

// TC-4416: an address whose erase is unfinished takes no transcript grant and is shown no stored one as valid.
const ADDRESS = "0x7d033300000000000000000000000000000073f2";

async function withApp<T>(erasePending: ((address: string) => boolean) | undefined, run: (base: string, removed: string[]) => Promise<T>): Promise<T> {
  const removed: string[] = [];
  const app = express();
  app.use("/api/delegations", createDelegationRouter({
    backendDid: `did:pkh:eip155:1:${ADDRESS}`,
    configuredHost: "https://node.tinycloud.xyz",
    eligibility: () => true,
    ...(erasePending ? { erasePending } : {}),
    store: {
      load: async () => ({ envelope: "stored", expiresAt: Date.now() + 86_400_000 }) as never,
      store: async () => {},
      remove: async (address: string) => { removed.push(address); },
    },
    cache: { get: () => null, set: () => {}, evict: () => {} },
    node: { computeDelegationCid: () => "cid" } as unknown as TinyCloudNode,
    authMiddleware: (req: Request, _res: Response, next: NextFunction) => { req.user = { address: ADDRESS }; next(); },
  }));
  const server: Server = app.listen(0);
  await once(server, "listening");
  try {
    return await run(`http://127.0.0.1:${(server.address() as { port: number }).port}`, removed);
  } finally {
    const closing = once(server, "close");
    server.close();
    await closing;
  }
}

describe("the delegations route while an erase of the address is unfinished", () => {
  test("a grant is not accepted", async () => {
    await withApp((address) => address === ADDRESS, async (base) => {
      const response = await fetch(`${base}/api/delegations`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: "delivery_disabled" });
    });
  });

  test("a stored grant is reported as disabled and removed, not left valid", async () => {
    await withApp((address) => address === ADDRESS, async (base, removed) => {
      const body = await (await fetch(`${base}/api/delegations/status`)).json() as { delivery: string };
      expect(body.delivery).toBe("disabled");
      expect(removed).toEqual([ADDRESS]);
    });
  });

  test("an address with no unfinished erase is not refused for it, and a route without the hook is unchanged", async () => {
    for (const pending of [(_address: string) => false, undefined]) {
      await withApp(pending, async (base) => {
        const post = await fetch(`${base}/api/delegations`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
        expect(await post.text()).not.toContain("delivery_disabled");
        const status = await (await fetch(`${base}/api/delegations/status`)).json() as { delivery: string };
        expect(status.delivery).toBe("enabled");
      });
    }
  });
});
