import "server-only";

import { NextResponse } from "next/server";

import { withEditor } from "@/lib/http/route-handlers";
import { getCachedHostRuntimeEnv } from "@/lib/mcp/runtime-env.server";

const ROUTE = "/api/mcp-servers/runtime-env";

/**
 * GET /api/mcp-servers/runtime-env
 *
 * Lightweight local toolchain probe for Nango Desktop's MCP Market status bar
 * (Node/npx, uvx, Python, Git, Chrome/Edge). Pass `?refresh=1` to bypass cache.
 */
export const GET = withEditor(ROUTE, async ({ req }) => {
  const forceRefresh = req.nextUrl.searchParams.get("refresh") === "1";
  return NextResponse.json(getCachedHostRuntimeEnv(forceRefresh));
});
