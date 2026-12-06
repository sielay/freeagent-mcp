import type { z } from "zod";
import type { FreeAgentClient } from "../freeagent/client.js";

export interface ToolContext {
  client: FreeAgentClient;
}

export interface ToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export interface ToolDefinition<S extends z.ZodObject = z.ZodObject> {
  name: string;
  title: string;
  description: string;
  inputSchema: S;
  annotations: ToolAnnotations;
  /** Write tools register only when ENABLE_WRITE_TOOLS=true. */
  write: boolean;
  /** Emails clients or changes invoice state; also needs ENABLE_CLIENT_FACING_WRITES=true. */
  clientFacing: boolean;
  handler: (args: z.infer<S>, context: ToolContext) => Promise<string>;
}

export const READ_ONLY: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

/** Declares a read-only tool. Write tools get their own helper when they exist. */
export function readTool<S extends z.ZodObject>(
  def: Omit<ToolDefinition<S>, "annotations" | "write" | "clientFacing">,
): ToolDefinition<S> {
  return { ...def, annotations: READ_ONLY, write: false, clientFacing: false };
}
