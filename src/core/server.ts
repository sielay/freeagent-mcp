import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { FreeAgentApiError, type FreeAgentClient } from "../freeagent/client.js";
import { FreeAgentOAuthError } from "../freeagent/oauth.js";
import { silentLogger, type Logger } from "../logging/logger.js";
import { CursorError } from "./pagination.js";
import type { ToolDefinition } from "./tool.js";
import { ALL_TOOLS } from "./tools/index.js";

export interface ToolCallEvent {
  tool: string;
  ok: boolean;
  errorCode?: string;
  durationMs: number;
}

export interface FreeAgentServerOptions {
  client: FreeAgentClient;
  /** Registers write tools. v1 ships none; the flag gates future ones. */
  enableWriteTools?: boolean;
  /** Also registers tools that email clients or change invoice state. Needs enableWriteTools. */
  enableClientFacingWrites?: boolean;
  logger?: Logger;
  /** Audit hook. Receives the tool name and outcome only, never arguments or results. */
  onToolCall?: (event: ToolCallEvent) => void | Promise<void>;
  serverInfo?: { name: string; version: string };
  /** Override the tool set, for tests. */
  tools?: readonly ToolDefinition[];
}

export const PACKAGE_VERSION = "0.0.0";

/** Selects the tools a server exposes under the given flags. */
export function selectTools(
  tools: readonly ToolDefinition[],
  flags: { enableWriteTools?: boolean | undefined; enableClientFacingWrites?: boolean | undefined },
): ToolDefinition[] {
  return tools.filter((tool) => {
    if (!tool.write) return true;
    if (flags.enableWriteTools !== true) return false;
    return !tool.clientFacing || flags.enableClientFacingWrites === true;
  });
}

export function createFreeAgentServer(options: FreeAgentServerOptions): McpServer {
  const logger = options.logger ?? silentLogger;
  const server = new McpServer(
    options.serverInfo ?? { name: "freeagent-mcp", version: PACKAGE_VERSION },
    {
      instructions:
        "Read-only access to one company's FreeAgent books. Tools return a summary line first, then compact rows. Pass next_cursor back to get more rows.",
    },
  );
  const tools = selectTools(options.tools ?? ALL_TOOLS, options);
  for (const tool of tools) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: { title: tool.title, ...tool.annotations },
      },
      async (args: unknown): Promise<CallToolResult> => {
        const started = Date.now();
        let ok = false;
        let errorCode: string | undefined;
        try {
          // The SDK has validated already; parse again so the handler gets typed, defaulted values.
          const parsed = tool.inputSchema.parse(args);
          const text = await tool.handler(parsed, { client: options.client });
          ok = true;
          return { content: [{ type: "text", text }] };
        } catch (error) {
          const mapped = describeError(error);
          errorCode = mapped.code;
          if (mapped.code === "internal") {
            logger.error("tool failed", { tool: tool.name, error_name: errorName(error) });
          }
          return { isError: true, content: [{ type: "text", text: mapped.message }] };
        } finally {
          const event: ToolCallEvent = { tool: tool.name, ok, durationMs: Date.now() - started };
          if (errorCode !== undefined) event.errorCode = errorCode;
          logger.info("tool call", { tool: tool.name, ok, error_code: errorCode, duration_ms: event.durationMs });
          try {
            await options.onToolCall?.(event);
          } catch (hookError) {
            logger.error("audit hook failed", { error_name: errorName(hookError) });
          }
        }
      },
    );
  }
  return server;
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

/** Maps errors to safe, user-facing messages. FreeAgent bodies never reach the model. */
export function describeError(error: unknown): { code: string; message: string } {
  if (error instanceof CursorError) return { code: "bad_cursor", message: error.message };
  if (error instanceof FreeAgentOAuthError) {
    if (error.code === "invalid_grant") {
      return { code: "reconnect", message: "FreeAgent no longer accepts the stored authorisation. Reconnect the connector, or run `login` again for stdio." };
    }
    if (error.code === "rate_limited") {
      return { code: "rate_limited", message: "FreeAgent is limiting token refreshes. Try again in a minute." };
    }
    return { code: "upstream", message: "FreeAgent's sign-in service did not respond as expected. Try again shortly." };
  }
  if (error instanceof FreeAgentApiError) {
    switch (error.code) {
      case "unauthorized":
        return { code: error.code, message: "FreeAgent rejected the stored credentials. Reconnect the connector, or run `login` again for stdio." };
      case "forbidden":
        return { code: error.code, message: "The FreeAgent user who connected lacks the access level this needs. Reports need the \"Tax, Accounting and Users\" level." };
      case "not_found":
        return { code: error.code, message: "FreeAgent has no record with that ID." };
      case "rate_limited":
        return { code: error.code, message: `FreeAgent's rate limit was reached. Retry after ${error.retryAfterSeconds ?? 60} seconds.` };
      case "timeout":
        return { code: error.code, message: "FreeAgent did not respond in time. Try again." };
      case "bad_request":
        return { code: error.code, message: "FreeAgent rejected the request parameters. Check IDs and dates." };
      case "upstream":
      case "bad_response":
        return { code: error.code, message: "FreeAgent returned an unexpected response. Try again shortly." };
    }
  }
  return { code: "internal", message: "The server hit an internal error. The details were logged without any data." };
}
