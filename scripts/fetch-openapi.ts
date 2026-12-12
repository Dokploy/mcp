import { existsSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const DEFAULT_OPENAPI_URL = "https://docs.dokploy.com/openapi.json";
const GENERATED_OUTPUT_PATH = resolve(import.meta.dirname, "../src/generated/openapi.json");
const ROOT_OUTPUT_PATH = resolve(import.meta.dirname, "../openapi.json");

function splitSuperJsonPath(pathStr: string): string[] {
  const parts: string[] = [];
  let cur = "";
  for (let i = 0; i < pathStr.length; i++) {
    const ch = pathStr[i];
    if (ch === "\\" && i + 1 < pathStr.length) {
      cur += pathStr[++i];
    } else if (ch === ".") {
      parts.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  parts.push(cur);
  return parts;
}

function unwrapOpenApiPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const result = payload.result as Record<string, unknown> | undefined;
  const data = result?.data as Record<string, unknown> | undefined;
  const spec = ((data?.json as Record<string, unknown> | undefined) ?? payload) as Record<
    string,
    unknown
  >;
  const meta = data?.meta as Record<string, unknown> | undefined;
  const metaValues = (meta?.values as Record<string, unknown> | undefined) ?? {};

  for (const [key, value] of Object.entries(metaValues)) {
    if (Array.isArray(value) && value[0] === "undefined") {
      const segments = splitSuperJsonPath(key);
      let cursor: unknown = spec;
      for (let i = 0; i < segments.length - 1; i++) {
        if (cursor === null || typeof cursor !== "object") {
          cursor = null;
          break;
        }
        cursor = (cursor as Record<string, unknown>)[segments[i]!];
      }
      const last = segments[segments.length - 1];
      if (cursor !== null && typeof cursor === "object" && last !== undefined) {
        delete (cursor as Record<string, unknown>)[last];
      }
    }
  }

  if (Array.isArray(spec.servers)) {
    spec.servers = [{ url: "https://your-dokploy-instance.com/api" }];
  }
  if (spec.externalDocs !== null && typeof spec.externalDocs === "object") {
    spec.externalDocs = {
      description: "Full documentation",
      url: "https://docs.dokploy.com",
    };
  }

  return spec;
}

async function main() {
  const dokployUrl = process.env.DOKPLOY_URL?.replace(/\/+$/, "");
  const apiKey = process.env.DOKPLOY_API_KEY;
  const url =
    dokployUrl && apiKey ? `${dokployUrl}/api/settings.getOpenApiDocument` : DEFAULT_OPENAPI_URL;
  const headers: Record<string, string> =
    dokployUrl && apiKey ? { Accept: "application/json", "x-api-key": apiKey } : {};

  console.log(`Fetching OpenAPI spec from ${url}...`);
  const response = await fetch(url, { headers });

  if (!response.ok) {
    throw new Error(`Failed to fetch: ${response.status} ${response.statusText}`);
  }

  const raw = (await response.json()) as Record<string, unknown>;
  const spec = unwrapOpenApiPayload(raw);
  const paths = Object.keys((spec.paths as Record<string, unknown>) || {});
  console.log(`Found ${paths.length} endpoints`);

  const serialized = JSON.stringify(spec, null, 2);
  writeFileSync(GENERATED_OUTPUT_PATH, serialized);
  console.log(`Written to ${GENERATED_OUTPUT_PATH}`);

  if (existsSync(ROOT_OUTPUT_PATH)) {
    writeFileSync(ROOT_OUTPUT_PATH, serialized);
    console.log(`Written to ${ROOT_OUTPUT_PATH}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
