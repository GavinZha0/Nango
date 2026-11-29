/**
 * GET /api/admin/sandbox/wasm  — inspect local Pyodide WASM runtime status.
 * POST /api/admin/sandbox/wasm — pre-install Pyodide core + optional packages.
 *
 * See docs/sandbox.md.
 */

import "server-only";

import { NextResponse } from "next/server";
import { z } from "zod";

import { withAdmin } from "@/lib/http/route-handlers";
import { parseBody } from "@/lib/http/validation";
import {
  getWasmRuntimeStatus,
  installWasmRuntime,
} from "@/lib/sandbox/adapters/wasm/runtime-manager.server";

const ROUTE = "/api/admin/sandbox/wasm";

const installSchema = z
  .object({
    packages: z.array(z.string().trim().min(1)).max(32).optional(),
  })
  .strict();

export const GET = withAdmin(ROUTE, async () => {
  const status = await getWasmRuntimeStatus();
  return NextResponse.json(status);
});

export const POST = withAdmin(ROUTE, async ({ req }) => {
  const raw = await req.text();
  let packages: string[] | undefined;
  if (raw.trim().length > 0) {
    const parsedReq = new Request(req.url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: raw,
    });
    const body = await parseBody(parsedReq, installSchema);
    packages = body.packages;
  }

  const status = await installWasmRuntime(packages);
  return NextResponse.json(status);
});
