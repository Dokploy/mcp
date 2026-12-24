#!/usr/bin/env node

import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import { finished } from "node:stream";
import type { HttpBindings } from "@hono/node-server";
import { serve } from "@hono/node-server";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { Hono } from "hono";
import { createServer } from "./server.js";
import { createLogger } from "./utils/logger.js";

const PORT = 3000;
const DEFAULT_SESSION_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
// setTimeout fires immediately for delays above this value.
const MAX_TIMEOUT_MS = 2 ** 31 - 1;
const logger = createLogger("MCP-HTTP-Server");

const jsonrpcError = (code: number, message: string) => ({
  jsonrpc: "2.0" as const,
  error: { code, message },
  id: null,
});

// When MCP transport takes over the raw Node response, we must prevent
// Hono/@hono/node-server from trying to write its own response headers.
// We return a Promise that NEVER resolves — the underlying Node response
// is already being handled by the MCP transport, so Hono must not touch it.
function neverResolve(): Promise<never> {
  return new Promise(() => {});
}

interface StreamableSession {
  transport: StreamableHTTPServerTransport;
  openResponses: number;
  idleTimer?: NodeJS.Timeout;
}

export function parseSessionIdleTimeout(value: string | undefined): number {
  if (!value?.trim()) return DEFAULT_SESSION_IDLE_TIMEOUT_MS;

  const timeout = Number(value);
  if (Number.isInteger(timeout) && timeout > 0 && timeout <= MAX_TIMEOUT_MS) return timeout;

  logger.warn("Invalid MCP_SESSION_IDLE_TIMEOUT, using the default", {
    value,
    default: DEFAULT_SESSION_IDLE_TIMEOUT_MS,
  });
  return DEFAULT_SESSION_IDLE_TIMEOUT_MS;
}

export function createApp(sessionIdleTimeout = DEFAULT_SESSION_IDLE_TIMEOUT_MS) {
  const app = new Hono<{ Bindings: HttpBindings }>();

  const transports = {
    streamable: new Map<string, StreamableSession>(),
    sse: {} as Record<string, SSEServerTransport>,
  };

  // Clients often disappear without sending DELETE, so a session is closed once
  // it has had no open response (including the GET stream) for the idle timeout.
  function keepAliveWhileOpen(session: StreamableSession, outgoing: ServerResponse) {
    clearTimeout(session.idleTimer);
    session.openResponses++;

    finished(outgoing, () => {
      session.openResponses--;
      const { sessionId } = session.transport;
      if (session.openResponses > 0 || !sessionId || !transports.streamable.has(sessionId)) return;

      session.idleTimer = setTimeout(() => {
        logger.info("Closing idle MCP session", { sessionId });
        void session.transport.close();
      }, sessionIdleTimeout);
      session.idleTimer.unref();
    });
  }

  // Health check
  app.get("/health", (c) => c.json({ status: "ok", timestamp: new Date().toISOString() }));

  // Modern Streamable HTTP - POST
  app.post("/mcp", async (c) => {
    const { incoming, outgoing } = c.env;
    try {
      const sessionId = c.req.header("mcp-session-id");
      let session: StreamableSession;
      const body = await c.req.json();

      if (sessionId) {
        const existing = transports.streamable.get(sessionId);
        if (!existing) return c.json(jsonrpcError(-32001, "Session not found"), 404);
        session = existing;
      } else if (isInitializeRequest(body)) {
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (sid) => {
            transports.streamable.set(sid, session);
            logger.info("New MCP session initialized", { sessionId: sid });
          },
        });

        session = { transport, openResponses: 0 };

        transport.onclose = () => {
          clearTimeout(session.idleTimer);
          if (transport.sessionId) {
            logger.info("MCP session closed", { sessionId: transport.sessionId });
            transports.streamable.delete(transport.sessionId);
          }
        };

        const server = createServer();
        await server.connect(
          transport as unknown as import("@modelcontextprotocol/sdk/shared/transport.js").Transport,
        );
      } else {
        return c.json(
          jsonrpcError(
            -32000,
            "Bad Request: No valid session ID or invalid initialization request",
          ),
          400,
        );
      }

      keepAliveWhileOpen(session, outgoing);
      await session.transport.handleRequest(incoming, outgoing, body);
      return neverResolve();
    } catch (error) {
      logger.error("Error handling HTTP request", {
        error: error instanceof Error ? error.message : String(error),
      });
      return c.json(jsonrpcError(-32603, "Internal server error"), 500);
    }
  });

  // Modern Streamable HTTP - GET (SSE notifications)
  app.get("/mcp", async (c) => {
    const { incoming, outgoing } = c.env;
    const sessionId = c.req.header("mcp-session-id");

    if (!sessionId) {
      return c.json(jsonrpcError(-32000, "Missing session ID"), 400);
    }

    const session = transports.streamable.get(sessionId);
    if (!session) {
      return c.json(jsonrpcError(-32001, "Session not found"), 404);
    }

    try {
      keepAliveWhileOpen(session, outgoing);
      await session.transport.handleRequest(incoming, outgoing);
      return neverResolve();
    } catch (error) {
      logger.error("Error handling GET request", {
        error: error instanceof Error ? error.message : String(error),
      });
      return c.json(jsonrpcError(-32603, "Internal server error"), 500);
    }
  });

  // Modern Streamable HTTP - DELETE (session termination)
  app.delete("/mcp", async (c) => {
    const { incoming, outgoing } = c.env;
    const sessionId = c.req.header("mcp-session-id");

    if (!sessionId) {
      return c.json(jsonrpcError(-32000, "Missing session ID"), 400);
    }

    const session = transports.streamable.get(sessionId);
    if (!session) {
      return c.json(jsonrpcError(-32001, "Session not found"), 404);
    }

    try {
      keepAliveWhileOpen(session, outgoing);
      await session.transport.handleRequest(incoming, outgoing);
      return neverResolve();
    } catch (error) {
      logger.error("Error handling DELETE request", {
        error: error instanceof Error ? error.message : String(error),
      });
      return c.json(jsonrpcError(-32603, "Internal server error"), 500);
    }
  });

  // Legacy SSE endpoint
  app.get("/sse", async (c) => {
    const { outgoing } = c.env;
    try {
      const transport = new SSEServerTransport("/messages", outgoing);
      transports.sse[transport.sessionId] = transport;

      outgoing.on("close", () => {
        logger.info("Legacy SSE session closed", { sessionId: transport.sessionId });
        delete transports.sse[transport.sessionId];
      });

      const server = createServer();
      await server.connect(transport);
      logger.info("New legacy SSE session initialized", { sessionId: transport.sessionId });
      return neverResolve();
    } catch (error) {
      logger.error("Error handling SSE request", {
        error: error instanceof Error ? error.message : String(error),
      });
      return c.json(jsonrpcError(-32603, "Internal server error"), 500);
    }
  });

  // Legacy message endpoint
  app.post("/messages", async (c) => {
    const { incoming, outgoing } = c.env;
    try {
      const sessionId = c.req.query("sessionId");
      if (!sessionId) {
        return c.json(jsonrpcError(-32000, "sessionId query parameter is required"), 400);
      }

      const transport = transports.sse[sessionId];
      if (!transport) {
        return c.json(jsonrpcError(-32000, "No transport found for sessionId"), 400);
      }

      const body = await c.req.json();
      await transport.handlePostMessage(incoming, outgoing, body);
      return neverResolve();
    } catch (error) {
      logger.error("Error handling legacy message request", {
        error: error instanceof Error ? error.message : String(error),
      });
      return c.json(jsonrpcError(-32603, "Internal server error"), 500);
    }
  });

  return app;
}

export async function main() {
  const app = createApp(parseSessionIdleTimeout(process.env.MCP_SESSION_IDLE_TIMEOUT));

  serve({ fetch: app.fetch, port: PORT }, () => {
    logger.info("MCP Dokploy server started", {
      port: PORT,
      protocols: ["Streamable HTTP (MCP 2025-03-26)", "Legacy SSE (MCP 2024-11-05)"],
      endpoints: {
        modern: `http://localhost:${PORT}/mcp`,
        legacy: `http://localhost:${PORT}/sse`,
        health: `http://localhost:${PORT}/health`,
      },
    });
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    logger.error("Fatal error occurred", {
      error: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
    });
    process.exit(1);
  });
}
