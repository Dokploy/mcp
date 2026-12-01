import type { ToolDefinition } from "./types.js";
import apiClient from "./utils/apiClient.js";
import { getServerErrorMessage } from "./utils/apiError.js";
import { getClientConfig } from "./utils/clientConfig.js";
import { createLogger } from "./utils/logger.js";
import { withReadRetries } from "./utils/readRetry.js";
import { redactSensitive } from "./utils/redactSensitive.js";
import { ResponseFormatter } from "./utils/responseFormatter.js";

const logger = createLogger("ToolHandler");

export function createHandler(tool: ToolDefinition) {
  return async (input: Record<string, unknown>) => {
    const { redactEnv, redactFields, retryAttempts, retryDelay, timeout } = getClientConfig();
    const redact = <T>(value: T): T => (redactEnv ? redactSensitive(value, redactFields) : value);

    try {
      logger.info(`Executing tool: ${tool.name}`, { input: redact(input) });

      const response = await withReadRetries(
        (remaining) =>
          tool.method === "GET"
            ? apiClient.get(tool.path, { params: input, timeout: remaining })
            : apiClient.post(tool.path, input, { timeout: remaining }),
        { method: tool.method, attempts: retryAttempts, delayMs: retryDelay, budgetMs: timeout },
      );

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
