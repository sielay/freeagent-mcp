import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createFreeAgentServer, type FreeAgentServerOptions } from "../../src/core/server.js";
import { FreeAgentClient } from "../../src/freeagent/client.js";
import type { MockFreeAgent } from "./mock-freeagent.js";

export function staticClient(fa: MockFreeAgent, token = "fa-access-1"): FreeAgentClient {
  return new FreeAgentClient({
    environment: "sandbox",
    fetch: fa.fetch,
    timeoutMs: 2000,
    tokens: {
      getAccessToken: () => Promise.resolve(token),
      refreshAfterRejection: () => Promise.reject(new Error("no refresh in this test")),
    },
  });
}

export async function connect(options: FreeAgentServerOptions): Promise<Client> {
  const server = createFreeAgentServer(options);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(clientTransport);
  return client;
}

export function textOf(result: unknown): string {
  const content = (result as { content?: { type: string; text?: string }[] }).content ?? [];
  return content.map((c) => c.text ?? "").join("\n");
}
