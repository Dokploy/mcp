import type { AddressInfo } from "node:net";
import { type ServerType, serve } from "@hono/node-server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Mock apiClient before server.ts is imported — it calls getClientConfig() at
// module level which requires DOKPLOY_URL/DOKPLOY_API_KEY env vars.
vi.mock("./utils/apiClient.js", () => ({
  default: { get: vi.fn(), post: vi.fn() },
  setAuthToken: vi.fn(),
  clearAuthToken: vi.fn(),
}));

const { createApp, parseSessionIdleTimeout } = await import("./http-server.js");

const IDLE_TIMEOUT = 200;
const UNKNOWN_SESSION_ID = "00000000-0000-0000-0000-000000000000";

describe("Streamable HTTP sessions", () => {
  let server: ServerType;
  let url: string;

  async function start(idleTimeout?: number) {
    await new Promise<void>((resolve) => {
      server = serve({ fetch: createApp(idleTimeout).fetch, port: 0 }, () => resolve());
    });
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  }

  beforeEach(() => {
    vi.stubEnv("DOKPLOY_TOOL_PRESET", "minimal");
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    if ("closeAllConnections" in server) server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  function request(method: string, sessionId?: string, body?: unknown) {
    return fetch(url, {
      method,
      headers: {
        "content-type": "application/json",
        accept: method === "GET" ? "text/event-stream" : "application/json, text/event-stream",
        ...(sessionId && { "mcp-session-id": sessionId }),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  }

  async function initialize(): Promise<string> {
    const response = await request("POST", undefined, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "test-client", version: "1.0.0" },
      },
    });
    await response.text();
    expect(response.status).toBe(200);
    return response.headers.get("mcp-session-id") as string;
  }

  async function ping(sessionId: string): Promise<number> {
    const response = await request("POST", sessionId, { jsonrpc: "2.0", id: 2, method: "ping" });
    await response.text();
    return response.status;
  }

  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it.each(["POST", "GET", "DELETE"])("returns 404 for an unknown session on %s", async (method) => {
    await start();
    const body = method === "POST" ? { jsonrpc: "2.0", id: 1, method: "tools/list" } : undefined;
    const response = await request(method, UNKNOWN_SESSION_ID, body);

    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({
      error: { code: -32001, message: "Session not found" },
    });
  });

  it.each([
    "POST",
    "GET",
    "DELETE",
  ])("returns 400 for a missing session ID on %s", async (method) => {
    await start();
    const body = method === "POST" ? { jsonrpc: "2.0", id: 1, method: "tools/list" } : undefined;

    expect((await request(method, undefined, body)).status).toBe(400);
  });

  it("returns 404 after the client deletes the session", async () => {
    await start();
    const sessionId = await initialize();

    expect(await ping(sessionId)).toBe(200);
    expect((await request("DELETE", sessionId)).status).toBe(200);
    expect(await ping(sessionId)).toBe(404);
  });

  it("closes a session that has been idle for the timeout", async () => {
    await start(IDLE_TIMEOUT);
    const sessionId = await initialize();

    await sleep(IDLE_TIMEOUT * 3);
    expect(await ping(sessionId)).toBe(404);
  });

  it("restarts the idle timeout on every request", async () => {
    await start(IDLE_TIMEOUT * 5);
    const sessionId = await initialize();

    for (let i = 0; i < 4; i++) {
      await sleep(IDLE_TIMEOUT * 2);
      expect(await ping(sessionId)).toBe(200);
    }
  });

  it("keeps a session while its GET stream is open and closes it afterwards", async () => {
    await start(IDLE_TIMEOUT);
    const sessionId = await initialize();
    const stream = await request("GET", sessionId);
    expect(stream.status).toBe(200);

    await sleep(IDLE_TIMEOUT * 3);
    expect(await ping(sessionId)).toBe(200);

    await stream.body?.cancel();
    await sleep(IDLE_TIMEOUT * 3);
    expect(await ping(sessionId)).toBe(404);
  });
});

describe("parseSessionIdleTimeout", () => {
  const DEFAULT = 30 * 60 * 1000;

  it.each([
    [undefined, DEFAULT],
    ["", DEFAULT],
    ["60000", 60_000],
    ["0", DEFAULT],
    ["-1", DEFAULT],
    ["30m", DEFAULT],
    ["2147483648", DEFAULT],
  ])("parses %s as %i", (value, expected) => {
    expect(parseSessionIdleTimeout(value)).toBe(expected);
  });
});
