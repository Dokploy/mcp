import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";
import { runMcpConformance } from "vitest-mcp-conformance";

vi.mock("./utils/apiClient.js", () => ({
	default: { get: vi.fn(), post: vi.fn() },
	setAuthToken: vi.fn(),
	clearAuthToken: vi.fn(),
}));

const { createServer } = await import("./server.js");

describe("MCP wire protocol conformance (2025-11-25)", () => {
	it("passes MCP initialize handshake, tool inputSchema validation, and JSON-RPC error checks", async () => {
		process.env.DOKPLOY_TOOL_PRESET = "core";
		try {
			const report = await runMcpConformance({
				kind: "in-memory",
				name: "dokploy-mcp",
				transport: async () => {
					const server = createServer();
					const [clientTransport, serverTransport] =
						InMemoryTransport.createLinkedPair();
					await server.connect(serverTransport);
					return clientTransport;
				},
			});

			expect(report.passed, JSON.stringify(report.revisions, null, 2)).toBe(
				true,
			);
			expect(report.revisions.every((rev) => rev.passed)).toBe(true);
		} finally {
			delete process.env.DOKPLOY_TOOL_PRESET;
		}
	});
});
