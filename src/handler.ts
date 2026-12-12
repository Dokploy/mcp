import { posix } from "node:path";
import type { ToolDefinition } from "./types.js";
import apiClient from "./utils/apiClient.js";
import { getServerErrorMessage } from "./utils/apiError.js";
import { getClientConfig } from "./utils/clientConfig.js";
import { createLogger } from "./utils/logger.js";
import { redactSensitive } from "./utils/redactSensitive.js";
import { ResponseFormatter } from "./utils/responseFormatter.js";

const logger = createLogger("ToolHandler");

function buildMultipartFormData(input: Record<string, unknown>, binaryFields: string[]): FormData {
  const formData = new FormData();
  const binarySet = new Set(binaryFields);

  for (const [key, value] of Object.entries(input)) {
    if (value === undefined || value === null) continue;
    if (binarySet.has(key) && typeof value === "string") {
      const filename =
        key === "zip"
          ? "deployment.zip"
          : typeof input.destinationPath === "string"
            ? posix.basename(input.destinationPath) || key
            : key;
      formData.append(key, new Blob([Buffer.from(value, "base64")]), filename);
    } else {
      formData.append(key, String(value));
    }
  }

  return formData;
}

function summarizeBinaryFields(
  input: Record<string, unknown>,
  binaryFields: string[] | undefined,
): Record<string, unknown> {
  if (!binaryFields || binaryFields.length === 0) return input;
  const copy = { ...input };
  for (const field of binaryFields) {
    if (typeof copy[field] === "string") {
      copy[field] = `[base64:${(copy[field] as string).length} chars]`;
    }
  }
  return copy;
}

export function createHandler(tool: ToolDefinition) {
  return async (input: Record<string, unknown>) => {
    const { redactEnv, redactFields } = getClientConfig();
    const redact = <T>(value: T): T => (redactEnv ? redactSensitive(value, redactFields) : value);

    try {
      logger.info(`Executing tool: ${tool.name}`, {
        input: redact(summarizeBinaryFields(input, tool.binaryFields)),
      });

      const response =
        tool.method === "GET"
          ? await apiClient.get(tool.path, { params: input })
          : tool.binaryFields
            ? await apiClient.post(tool.path, buildMultipartFormData(input, tool.binaryFields), {
                headers: { "Content-Type": "multipart/form-data" },
              })
            : await apiClient.post(tool.path, input);

      return ResponseFormatter.success(
        `${tool.name} completed successfully`,
        redact(response.data),
      );
    } catch (error) {
      logger.error(`Tool execution failed: ${tool.name}`, {
        error: error instanceof Error ? error.message : "Unknown error",
      });

      if (error instanceof Error) {
        if (error.message.includes("401") || error.message.includes("Unauthorized")) {
          return ResponseFormatter.error(
            `Authentication failed for ${tool.name}`,
            "Please check your DOKPLOY_API_KEY configuration",
          );
        }
        if (error.message.includes("404") || error.message.includes("Not Found")) {
          return ResponseFormatter.error(
            "Resource not found",
            `The requested resource for ${tool.name} could not be found`,
          );
        }
      }

      const serverMessage = getServerErrorMessage(error);
      if (serverMessage) {
        return ResponseFormatter.error(serverMessage);
      }

      return ResponseFormatter.error(
        `Failed to execute ${tool.name}`,
        `Error: ${error instanceof Error ? error.message : "Unknown error"}`,
      );
    }
  };
}
