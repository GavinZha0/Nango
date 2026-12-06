import { describe, it, expect } from "vitest";
import {
  classifyError,
  resolveProviderErrorMessage,
} from "@/lib/copilot/classify-error";

describe("classifyError", () => {
  it("classifies HTTP 401 as system error", () => {
    const res = classifyError(new Error("HTTP 401: Unauthorized session"));
    expect(res.scope).toBe("system");
    expect(res.status).toBe(401);
    expect(res.message).toBe("Your session has expired. Please sign in again.");
  });

  it("classifies HTTP 403 as system error", () => {
    const res = classifyError({ message: "HTTP 403: Forbidden access" });
    expect(res.scope).toBe("system");
    expect(res.status).toBe(403);
    expect(res.message).toContain("Access denied");
  });

  it("classifies network offline as system error", () => {
    const res = classifyError(new Error("Failed to fetch"));
    expect(res.scope).toBe("system");
    expect(res.message).toContain("Network connection lost");
  });

  it("classifies model 404 as session error", () => {
    const res = classifyError(
      new Error("The model `meta-llama/llama-4` does not exist (HTTP 404)"),
    );
    expect(res.scope).toBe("session");
    expect(res.status).toBe(404);
    expect(res.message).toContain("meta-llama/llama-4");
  });

  it("classifies 429 rate limit as session error", () => {
    const res = classifyError({ message: "HTTP 429: Rate limit exceeded" });
    expect(res.scope).toBe("session");
    expect(res.status).toBe(429);
    expect(res.message).toContain("Rate limit reached");
  });

  it("classifies HTTP 503 service unavailable as system error", () => {
    const res = classifyError({ message: "HTTP 503: Service Unavailable" });
    expect(res.scope).toBe("system");
    expect(res.status).toBe(503);
    expect(res.message).toContain("No built-in agents or services are available");
  });

  it("classifies generic 500 runtime failure as session error", () => {
    const res = classifyError(new Error("Internal error occurred"));
    expect(res.scope).toBe("session");
    expect(res.message).toBe("Internal error occurred");
  });
});

describe("resolveProviderErrorMessage", () => {
  it("suppresses run-level and benign codes to avoid duplicate toasts", () => {
    for (const code of [
      "agent_run_failed",
      "agent_run_failed_event",
      "agent_run_error_event",
      "tool_not_found",
      "subscriber_callback_failed",
    ]) {
      expect(
        resolveProviderErrorMessage({ code, error: new Error("boom") }),
      ).toBeNull();
    }
  });

  it("maps non-run infrastructure and client errors to user-facing messages", () => {
    expect(
      resolveProviderErrorMessage({
        code: "agent_thread_locked",
        error: new Error("locked"),
      }),
    ).toContain("already running");

    expect(
      resolveProviderErrorMessage({
        code: "agent_connect_failed",
        error: new Error("Internal server error"),
      }),
    ).toContain("load conversation history");

    expect(
      resolveProviderErrorMessage({
        code: "agent_connect_failed",
        error: new Error("HTTP 401: Unauthorized"),
      }),
    ).toBe("Your session has expired. Please sign in again.");

    expect(
      resolveProviderErrorMessage({
        code: "runtime_info_fetch_failed",
        error: new Error("HTTP 503: Service Unavailable"),
      }),
    ).toContain("No built-in agents or services are available");

    expect(
      resolveProviderErrorMessage({
        code: "agent_not_found",
        error: new Error("missing"),
      }),
    ).toContain("selected agent is unavailable");

    expect(
      resolveProviderErrorMessage({
        code: "header_resolution_failed",
        error: new Error("headers failed"),
      }),
    ).toContain("chat request headers");

    expect(
      resolveProviderErrorMessage({
        code: "tool_handler_failed",
        error: new Error("handler threw"),
      }),
    ).toContain("client tool failed");

    expect(
      resolveProviderErrorMessage({
        code: "tool_argument_parse_failed",
        error: new Error("bad json"),
      }),
    ).toContain("client tool failed");
  });
});
