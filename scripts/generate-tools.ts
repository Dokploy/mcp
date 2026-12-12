import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { type JsonSchema, jsonSchemaToZod } from "json-schema-to-zod";

interface OpenAPISpec {
  paths: Record<string, Record<string, OperationObject>>;
}

interface OperationObject {
  operationId: string;
  tags?: string[];
  summary?: string | null;
  description?: string | null;
  parameters?: ParameterObject[];
  requestBody?: {
    content: {
      "application/json"?: {
        schema: JsonSchema;
      };
      "multipart/form-data"?: {
        schema: JsonSchema;
      };
    };
  };
}

interface ParameterObject {
  name: string;
  in: string;
  schema: JsonSchema;
  required?: boolean;
  description?: string;
}

const SPEC_PATH = resolve(import.meta.dirname, "../src/generated/openapi.json");
const OUTPUT_PATH = resolve(import.meta.dirname, "../src/generated/tools.ts");
const TOOLS_MD_PATH = resolve(import.meta.dirname, "../TOOLS.md");
const CHECK = process.argv.includes("--check");
const GENERATED_DATE_LINE = /^\/\/ Generated from openapi\.json on .*$/m;

function isUpToDate(path: string, expected: string): boolean {
  if (!existsSync(path)) return false;
  const strip = (content: string) => content.replace(GENERATED_DATE_LINE, "");
  return strip(readFileSync(path, "utf8")) === strip(expected);
}

function deriveAnnotations(method: string, operationId: string): string {
  const id = operationId.toLowerCase();
  const isRead = method === "get";
  const isDelete = id.includes("delete") || id.includes("remove");
  const isCreate = id.includes("create");

  const annotations: Record<string, boolean> = {};

  if (isRead) {
    annotations.readOnlyHint = true;
  }
  if (isDelete) {
    annotations.destructiveHint = true;
  }
  if (isRead || (!isCreate && !isDelete)) {
    annotations.idempotentHint = true;
  }
  annotations.openWorldHint = true;

  return JSON.stringify(annotations);
}

function formatTitle(operationId: string): string {
  // "application-create" -> "Application Create"
  return operationId
    .split("-")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

function getAllowedDiscriminatorValues(propSchema: unknown): string[] | null {
  if (propSchema === null || typeof propSchema !== "object") return null;
  const record = propSchema as Record<string, unknown>;
  if (typeof record.const === "string" || typeof record.const === "number") {
    return [String(record.const)];
  }
  if (Array.isArray(record.enum) && record.enum.length > 0) {
    return record.enum.map((v) => String(v));
  }
  return null;
}

function isDisjointDiscriminatedOneOf(branches: unknown[]): boolean {
  if (branches.length < 2) return false;
  const branchObjects: Record<string, unknown>[] = [];
  for (const branch of branches) {
    if (branch === null || typeof branch !== "object" || Array.isArray(branch)) return false;
    const obj = branch as Record<string, unknown>;
    if (obj.type !== "object" || obj.properties === null || typeof obj.properties !== "object") {
      return false;
    }
    branchObjects.push(obj);
  }

  const firstProps = Object.keys(branchObjects[0]!.properties as Record<string, unknown>);
  for (const candidateKey of firstProps) {
    const seen = new Set<string>();
    let disjoint = true;

    for (const branch of branchObjects) {
      const props = branch.properties as Record<string, unknown>;
      const required = Array.isArray(branch.required) ? branch.required : [];
      if (!required.includes(candidateKey)) {
        disjoint = false;
        break;
      }
      const values = getAllowedDiscriminatorValues(props[candidateKey]);
      if (!values) {
        disjoint = false;
        break;
      }
      for (const val of values) {
        if (seen.has(val)) {
          disjoint = false;
          break;
        }
        seen.add(val);
      }
      if (!disjoint) break;
    }

    if (disjoint) return true;
  }

  return false;
}

// Dokploy emits discriminated unions as `{ type: "object", oneOf: [...] }`, which
// json-schema-to-zod turns into `.superRefine(...)` closures that zodToJsonSchema
// later drops from `tools/list`. When branches have disjoint discriminators,
// `anyOf` is equivalent to `oneOf` and compiles to a serialisable `z.union([...])`.
function normalizeSchemaForZod(schema: unknown): unknown {
  if (schema === null || typeof schema !== "object") return schema;
  if (Array.isArray(schema)) return schema.map(normalizeSchemaForZod);

  const record = { ...(schema as Record<string, unknown>) };
  if (Array.isArray(record.oneOf) && isDisjointDiscriminatedOneOf(record.oneOf)) {
    record.anyOf = record.oneOf.map(normalizeSchemaForZod);
    delete record.oneOf;
    if (record.type === "object" && !record.properties) {
      delete record.type;
    }
  }

  for (const [key, value] of Object.entries(record)) {
    if (key !== "anyOf") {
      record[key] = normalizeSchemaForZod(value);
    }
  }
  return record;
}

function getRequestBodyContent(
  op: OperationObject,
  method: string,
): {
  schema?: JsonSchema;
  binaryFields?: string[];
} {
  if (method !== "post") return {};
  const jsonSchema = op.requestBody?.content?.["application/json"]?.schema;
  if (jsonSchema) {
    return { schema: jsonSchema };
  }
  const multipartSchema = op.requestBody?.content?.["multipart/form-data"]?.schema;
  if (multipartSchema) {
    const binaryFields: string[] = [];
    if (
      typeof multipartSchema === "object" &&
      multipartSchema !== null &&
      "properties" in multipartSchema &&
      multipartSchema.properties &&
      typeof multipartSchema.properties === "object"
    ) {
      for (const [propName, propVal] of Object.entries(multipartSchema.properties)) {
        if (
          propVal !== null &&
          typeof propVal === "object" &&
          (propVal as Record<string, unknown>).format === "binary"
        ) {
          binaryFields.push(propName);
        }
      }
    }
    return { schema: multipartSchema, binaryFields };
  }
  return {};
}

function getZodSchema(
  op: OperationObject,
  method: string,
): {
  zodSchema: string;
  binaryFields?: string[];
} {
  const body = getRequestBodyContent(op, method);
  if (body.schema) {
    const normalized = normalizeSchemaForZod(body.schema) as JsonSchema;
    return {
      zodSchema: jsonSchemaToZod(normalized, { zodVersion: 3 }),
      ...(body.binaryFields && body.binaryFields.length > 0
        ? { binaryFields: body.binaryFields }
        : {}),
    };
  }

  if (op.parameters && op.parameters.length > 0) {
    const properties: Record<string, unknown> = {};
    const required: string[] = [];

    for (const param of op.parameters) {
      const paramSchema =
        typeof param.schema === "object" && param.schema !== null
          ? { ...param.schema, ...(param.description ? { description: param.description } : {}) }
          : param.schema;
      properties[param.name] = normalizeSchemaForZod(paramSchema);
      if (param.required) {
        required.push(param.name);
      }
    }

    return {
      zodSchema: jsonSchemaToZod(
        {
          type: "object",
          properties,
          ...(required.length > 0 ? { required } : {}),
        },
        { zodVersion: 3 },
      ),
    };
  }

  return { zodSchema: "z.object({})" };
}

interface JsonSchemaObject {
  type?: string;
  format?: string;
  properties?: Record<string, JsonSchemaObject>;
  required?: string[];
  anyOf?: JsonSchemaObject[];
  oneOf?: JsonSchemaObject[];
  enum?: string[];
  items?: JsonSchemaObject;
}

interface ToolMdEntry {
  operationId: string;
  method: string;
  tag: string;
  description: string;
  params: { name: string; type: string; required: boolean }[];
}

function schemaTypeToString(schema: JsonSchemaObject): string {
  if (schema.enum) {
    return schema.enum.map((v) => `"${v}"`).join(" | ");
  }
  if (schema.anyOf) {
    return [...new Set(schema.anyOf.map((s) => s.type || "unknown"))].join(" | ");
  }
  if (schema.oneOf) {
    return [...new Set(schema.oneOf.map((s) => s.type || "unknown"))].join(" | ");
  }
  if (schema.type === "array" && schema.items) {
    return `${schemaTypeToString(schema.items)}[]`;
  }
  if (schema.type === "string" && schema.format === "binary") {
    return "string (base64)";
  }
  return schema.type || "unknown";
}

function extractParams(op: OperationObject, method: string): ToolMdEntry["params"] {
  const params: ToolMdEntry["params"] = [];

  const body = getRequestBodyContent(op, method);
  if (body.schema) {
    const schema = body.schema;
    if (typeof schema === "object" && schema !== null && "properties" in schema) {
      const s = schema as JsonSchemaObject;
      const requiredSet = new Set(s.required || []);
      for (const [name, propSchema] of Object.entries(s.properties || {})) {
        params.push({
          name,
          type: schemaTypeToString(propSchema),
          required: requiredSet.has(name),
        });
      }
    }
  }

  if (op.parameters) {
    for (const param of op.parameters) {
      const pSchema = typeof param.schema === "object" && param.schema !== null ? param.schema : {};
      params.push({
        name: param.name,
        type: schemaTypeToString(pSchema as JsonSchemaObject),
        required: param.required ?? false,
      });
    }
  }

  return params;
}

function generateToolsMd(entries: ToolMdEntry[]): string {
  const grouped = new Map<string, ToolMdEntry[]>();
  for (const entry of entries) {
    const list = grouped.get(entry.tag) || [];
    list.push(entry);
    grouped.set(entry.tag, list);
  }

  const lines: string[] = [
    "# Dokploy MCP Server - Tools Documentation",
    "",
    "> Auto-generated from the [Dokploy OpenAPI spec](https://docs.dokploy.com/openapi.json). Run `pnpm generate` to update.",
    "",
    `- **Total Tools**: ${entries.length}`,
    `- **Categories**: ${grouped.size}`,
    "",
    "## Categories",
    "",
  ];

  // Table of contents
  const sortedTags = [...grouped.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  for (const [tag, tools] of sortedTags) {
    lines.push(`- [${tag}](#${tag}) (${tools.length} tools)`);
  }
  lines.push("");

  // Each category
  for (const [tag, tools] of sortedTags) {
    lines.push(`## ${tag}`, "");
    lines.push("| Tool | Method | Parameters |");
    lines.push("|------|--------|------------|");

    for (const tool of tools) {
      const requiredParams = tool.params.filter((p) => p.required);
      const optionalParams = tool.params.filter((p) => !p.required);

      const parts: string[] = [];
      if (requiredParams.length > 0) {
        parts.push(requiredParams.map((p) => `\`${p.name}\` (${p.type})`).join(", "));
      }
      if (optionalParams.length > 0) {
        const optCount = optionalParams.length;
        if (optCount <= 3) {
          parts.push(optionalParams.map((p) => `\`${p.name}\`?`).join(", "));
        } else {
          parts.push(`+${optCount} optional`);
        }
      }
      if (parts.length === 0) {
        parts.push("None");
      }

      lines.push(`| \`${tool.operationId}\` | ${tool.method} | ${parts.join(", ")} |`);
    }
    lines.push("");
  }

  lines.push(
    "## Annotations",
    "",
    "All tools include semantic annotations to help MCP clients understand their behavior:",
    "",
    "- **readOnlyHint**: GET endpoints that only retrieve data",
    "- **destructiveHint**: Operations that delete or remove resources",
    "- **idempotentHint**: Safe to repeat without side effects",
    "- **openWorldHint**: All tools interact with the external Dokploy API",
    "",
  );

  return lines.join("\n");
}

function main() {
  console.log("Reading OpenAPI spec...");
  const spec: OpenAPISpec = JSON.parse(readFileSync(SPEC_PATH, "utf-8"));
  const paths = Object.entries(spec.paths);
  console.log(`Processing ${paths.length} paths...`);

  const tools: string[] = [];
  const mdEntries: ToolMdEntry[] = [];
  let errorCount = 0;

  for (const [path, methods] of paths) {
    for (const [method, op] of Object.entries(methods)) {
      const operationId = op.operationId;
      if (!operationId) {
        console.warn(`Skipping ${method.toUpperCase()} ${path}: no operationId`);
        continue;
      }

      try {
        const { zodSchema, binaryFields } = getZodSchema(op, method);
        const description = (op.summary || op.description || `${method.toUpperCase()} ${path}`)
          .replace(/`/g, "'")
          .replace(/\\/g, "\\\\");
        const title = formatTitle(operationId);
        const annotations = deriveAnnotations(method, operationId);
        const tag = op.tags?.[0] || "unknown";
        const binaryFieldsLine = binaryFields
          ? `\n    binaryFields: ${JSON.stringify(binaryFields)},`
          : "";

        tools.push(`  {
    name: ${JSON.stringify(operationId)},
    description: ${JSON.stringify(description)},
    tag: ${JSON.stringify(tag)},
    method: ${JSON.stringify(method.toUpperCase() as "GET" | "POST")},
    path: ${JSON.stringify(path)},
    schema: ${zodSchema},${binaryFieldsLine}
    annotations: {
      title: ${JSON.stringify(title)},
      ...${annotations},
    },
  }`);

        mdEntries.push({
          operationId,
          method: method.toUpperCase(),
          tag,
          description,
          params: extractParams(op, method),
        });
      } catch (err) {
        errorCount++;
        console.error(`Error processing ${operationId}:`, (err as Error).message);
      }
    }
  }

  // Write generated tools.ts
  const output = `// AUTO-GENERATED FILE — DO NOT EDIT MANUALLY
// Generated from openapi.json on ${new Date().toISOString().split("T")[0]}
// Run \`pnpm generate\` to regenerate

import { z } from "zod";
import type { ToolDefinition } from "../types.js";

export const generatedTools: ToolDefinition[] = [
${tools.join(",\n")},
];
`;

  const md = generateToolsMd(mdEntries);

  if (CHECK) {
    const files: [string, string][] = [
      [OUTPUT_PATH, output],
      [TOOLS_MD_PATH, md],
    ];
    const stale = files
      .filter(([path, expected]) => !isUpToDate(path, expected))
      .map(([path]) => path);
    if (stale.length > 0) {
      for (const path of stale) console.error(`Out of date: ${path}`);
      console.error("Run `pnpm generate` and commit the result.");
      process.exit(1);
    }
    console.log(`Generated files are up to date (${tools.length} tools)`);
    return;
  }

  writeFileSync(OUTPUT_PATH, output);
  console.log(`Generated ${tools.length} tools (${errorCount} errors) -> ${OUTPUT_PATH}`);

  // Write TOOLS.md
  writeFileSync(TOOLS_MD_PATH, md);
  console.log(`Generated TOOLS.md with ${mdEntries.length} tools -> ${TOOLS_MD_PATH}`);
}

main();
