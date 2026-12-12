// TC-1441: /api/agent/chat offers and runs web_search only for a turn the user turned it on for.
import { describe, expect, test } from "bun:test";
import { orchestrateToolCalling, type AgentChatConfig } from "../routes/agent-chat.js";
import { mockMcpFromFetch } from "./mcp-test-helpers.js";

interface Body { tools?: Array<{ function: { name: string } }>; tool_choice?: unknown; messages: Array<{ role: string; content: string; tool_calls?: unknown }> }

function sse(delta: object, finish: string): Response {
  return new Response(`data: ${JSON.stringify({ id: "c", choices: [{ delta, finish_reason: finish }], usage: { prompt_tokens: 1, completion_tokens: 1 } })}\n\ndata: [DONE]\n\n`);
}
const callTool = (name: string) => sse({ tool_calls: [{ index: 0, id: "call", function: { name, arguments: '{"query":"news"}' } }] }, "tool_calls");
const answer = () => sse({ content: "Answer." }, "stop");

async function turn(over: Partial<AgentChatConfig>, replies: Array<() => Response> = [answer]) {
  const bodies: Body[] = [];
  const dispatched: string[] = [];
  const frames: string[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("https://mcp-tools.test/tools/")) {
      dispatched.push(url.split("/").at(-1)!);
      return Response.json({ ok: true, result: { text: "result", data: {} } });
    }
    bodies.push(JSON.parse(String(init?.body)) as Body);
    return (replies[bodies.length - 1] ?? answer)();
  }) as typeof fetch;
  const result = await orchestrateToolCalling({
    config: {
      agentId: "agent", entityIdFor: () => "entity", ...mockMcpFromFetch(fetchImpl), webSearchEnabled: false,
      redpillApiKey: "test", redpillBaseUrl: "https://model.test", defaultModel: () => "m", isModelOffered: () => true,
      redpillFetch: fetchImpl, fetchImpl, streamPolicy: { heartbeatMs: 100, turnTimeoutMs: 30000, drainGraceMs: 100 }, ...over,
    },
    model: "m", messages: [{ role: "user", content: "What is in the news?" }], entityId: "entity", write: frame => { frames.push(frame); },
  });
  return { result, bodies, dispatched, text: frames.join("") };
}
const names = (body: Body) => body.tools?.map(tool => tool.function.name);
const system = (body: Body) => body.messages.find(message => message.role === "system")!.content;

describe("web search off", () => {
  test("a turn with meeting access is offered only the meeting tools", async () => {
    const { bodies, result } = await turn({});
    expect(result.errorCode).toBeUndefined();
    expect(names(bodies[0]!)).toEqual(expect.arrayContaining(["tinycloud_find_meetings"]));
    expect(names(bodies[0]!)).not.toContain("web_search");
    expect(bodies[0]!.tool_choice).toBe("auto");
    expect(system(bodies[0]!)).toContain("Web search is off");
  });

  test("a turn without meeting access sends neither tools nor tool_choice", async () => {
    const { bodies, text } = await turn({ privateAccessActive: false });
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).not.toHaveProperty("tools");
    expect(bodies[0]).not.toHaveProperty("tool_choice");
    expect(system(bodies[0]!)).toContain("Web search is off");
    expect(system(bodies[0]!)).not.toContain("Use web_search");
    expect(text).toContain("Answer.");
  });

  for (const name of ["web_search", "Web_Search"]) {
    test(`a ${name} call the model makes anyway is answered, not run`, async () => {
      for (const privateAccessActive of [true, false]) {
        const { bodies, dispatched, text, result } = await turn({ privateAccessActive }, [() => callTool(name), answer]);
        expect(dispatched).toEqual([]);
        expect(text).not.toContain("tool_activity");
        expect(bodies[1]!.messages.at(-1)).toMatchObject({ role: "tool" });
        expect(text).toContain("Answer.");
        expect(result.errorCode).toBeUndefined();
      }
    });
  }

  test("a model that only ever calls it runs out of rounds without a request that offers tools it lacks", async () => {
    const { bodies, dispatched, result } = await turn({ privateAccessActive: false }, Array.from({ length: 3 }, () => () => callTool("web_search")));
    expect(dispatched).toEqual([]);
    expect(result.errorCode).toBe("routing_mismatch");
    for (const body of bodies) expect(body).not.toHaveProperty("tools");
    // The last round is the plain question again, with no tool transcript and no mention of web results.
    expect(bodies.at(-1)!.messages.some(message => message.role === "tool" || message.tool_calls !== undefined)).toBe(false);
    expect(JSON.stringify(bodies.at(-1))).not.toContain("Public-web results");
  });
});

describe("web search on", () => {
  test("it is offered and runs", async () => {
    const { bodies, dispatched, text } = await turn({ webSearchEnabled: true }, [() => callTool("web_search"), answer]);
    expect(names(bodies[0]!)).toContain("web_search");
    expect(system(bodies[0]!)).not.toContain("Web search is off");
    expect(dispatched).toEqual(["web_search"]);
    expect(text).toContain("Answer.");
  });

  test("without meeting access it is the only tool", async () => {
    const { bodies } = await turn({ webSearchEnabled: true, privateAccessActive: false });
    expect(names(bodies[0]!)).toEqual(["web_search"]);
    expect(bodies[0]!.tool_choice).toBe("auto");
    expect(system(bodies[0]!)).toContain("Use web_search");
  });
});
