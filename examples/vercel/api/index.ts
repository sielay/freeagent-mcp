// One Vercel Function serves the MCP endpoint and every OAuth route.
// vercel.json rewrites the public paths here; the handler routes on the
// original path. Bad configuration throws at load, so the deployment fails
// closed and the error appears in the function logs.
import { createHttpHandler } from "@sielay/freeagent-mcp";

const handler = createHttpHandler();

export const GET = handler;
export const POST = handler;
export const DELETE = handler;
