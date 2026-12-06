import { expect, test } from "bun:test";
import express from "express";
import type { NextFunction, Request, Response } from "express";
import { createBillingRouter } from "../routes/billing.js";

// TC-4416: the public billing config is how the app learns whether the server runs the account erase.
async function configFor(accountEraseEnabled?: boolean) {
  const app = express();
  const pass = (_req: Request, _res: Response, next: NextFunction) => next();
  app.use("/api/billing", createBillingRouter({ authMiddleware: pass, ...(accountEraseEnabled === undefined ? {} : { accountEraseEnabled }) }));
  const server = await new Promise<import("http").Server>(resolve => { const instance = app.listen(0, () => resolve(instance)); });
  try {
    const { port } = server.address() as { port: number };
    const response = await fetch(`http://127.0.0.1:${port}/api/billing/config`);
    expect(response.status).toBe(200);
    return (await response.json()) as { accountEraseEnabled?: unknown; paywallEnabled?: unknown };
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
  }
}

test("the config reports the account erase on only when the server was told it runs", async () => {
  expect((await configFor(true)).accountEraseEnabled).toBe(true);
});

test("the config reports the account erase off when the server says off or says nothing", async () => {
  expect((await configFor(false)).accountEraseEnabled).toBe(false);
  expect((await configFor()).accountEraseEnabled).toBe(false);
});
