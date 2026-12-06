import { describe, expect, it } from "vitest";
import { z } from "zod";
import { selectTools } from "../src/core/server.js";
import type { ToolDefinition } from "../src/core/tool.js";
import { ALL_TOOLS } from "../src/core/tools/index.js";
import { mockFreeAgent } from "./helpers/mock-freeagent.js";
import { connect, staticClient } from "./helpers/mcp.js";

const fakeWrite = (name: string, clientFacing: boolean): ToolDefinition => ({
  name,
  title: name,
  description: name,
  inputSchema: z.object({}).strict(),
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  write: true,
  clientFacing,
  handler: () => Promise.resolve("done"),
});

describe("tool registration", () => {
  it("every v1 tool is read-only and annotated", async () => {
    const mcp = await connect({ client: staticClient(mockFreeAgent()) });
    const { tools } = await mcp.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(ALL_TOOLS.map((t) => t.name).sort());
    for (const tool of tools) {
      expect(tool.annotations?.readOnlyHint).toBe(true);
      expect(tool.annotations?.destructiveHint).toBe(false);
      expect(tool.inputSchema["additionalProperties"]).toBe(false);
    }
  });

  it("write tools are absent by default", async () => {
    const tools = [...ALL_TOOLS, fakeWrite("create_thing", false)];
    const mcp = await connect({ client: staticClient(mockFreeAgent()), tools });
    const names = (await mcp.listTools()).tools.map((t) => t.name);
    expect(names).not.toContain("create_thing");
  });

  it("write tools register only with ENABLE_WRITE_TOOLS, client-facing ones need a second flag", () => {
    const tools = [fakeWrite("create_thing", false), fakeWrite("email_invoice", true)];
    expect(selectTools(tools, {}).map((t) => t.name)).toEqual([]);
    expect(selectTools(tools, { enableClientFacingWrites: true }).map((t) => t.name)).toEqual([]);
    expect(selectTools(tools, { enableWriteTools: true }).map((t) => t.name)).toEqual(["create_thing"]);
    expect(selectTools(tools, { enableWriteTools: true, enableClientFacingWrites: true }).map((t) => t.name)).toEqual([
      "create_thing",
      "email_invoice",
    ]);
  });

  it("v1 ships no write tools at all", () => {
    expect(ALL_TOOLS.filter((t) => t.write)).toEqual([]);
  });
});
