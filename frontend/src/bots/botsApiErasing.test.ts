import { expect, test } from "bun:test";

import { BotsError, createBotsApi } from "./botsApi";

function answering(response: Response) {
  return createBotsApi({ baseUrl: "https://backend.test/", getToken: () => "session-token", fetch: async () => response });
}

async function codeOf(response: Response): Promise<string | undefined> {
  try {
    await answering(response).listMainMessages();
  } catch (error) {
    return error instanceof BotsError ? error.code : "not a BotsError";
  }
  return undefined;
}

test("a 503 that names an account erase in progress is told apart from any other failure", async () => {
  expect(await codeOf(Response.json({ error: "account_erasing", message: "This account is being erased." }, { status: 503 }))).toBe("account_erasing");
});

test("a 503 with any other body, or none, is a plain failure", async () => {
  expect(await codeOf(Response.json({ error: "unavailable" }, { status: 503 }))).toBe("failed");
  expect(await codeOf(new Response("<html>bad gateway</html>", { status: 503 }))).toBe("failed");
  expect(await codeOf(Response.json({ error: "account_erasing" }, { status: 500 }))).toBe("failed");
});
