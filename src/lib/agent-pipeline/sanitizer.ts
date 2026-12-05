/**
 * Agent pipeline — Tool Result Sanitization Middleware (Order 55).
 *
 * Neutralizes framework control tags (`<system-reminder>`, `<assistant>`, etc.)
 * in results originating from external tools (`web_search`, external MCPs) to
 * prevent indirect prompt injection, and caches/crops large MCP tool images.
 */

import "server-only";

import { getConfigBoolean } from "@/lib/config";
import { setTempMedia } from "@/lib/media/temp-media-cache";

import { defineToolMiddleware } from "./compose";
import { recordInterceptionLog } from "./guardrail-service";
import { BUILTIN_TOOL_RISK_MAP } from "./risk-registry";
import type { McpToolCallMeta, MiddlewareContext, ToolMiddleware } from "./types";

/**
 * Decode encoded angle brackets to prevent encoding-based bypass of system tags.
 * Only targets `<` and `>` to avoid corrupting legitimate text/unicode sequences.
 */
function decodeHtmlEntities(text: string): string {
  let decoded = text;
  decoded = decoded.replace(/(?:&#60;|&#x3[cC];|&lt;|\\u003[cC]|\\x3[cC])/g, "<");
  decoded = decoded.replace(/(?:&#62;|&#x3[eE];|&gt;|\\u003[eE]|\\x3[eE])/g, ">");
  return decoded;
}

/** Known system framework tags commonly used in prompt injection. */
const DANGEROUS_FRAMEWORK_TAGS = [
  /<system-reminder>/gi,
  /<\/system-reminder>/gi,
  /<system>/gi,
  /<\/system>/gi,
  /<assistant>/gi,
  /<\/assistant>/gi,
  /<\|im_start\|>/gi,
  /<\|im_end\|>/gi,
  /<tool_call>/gi,
  /<\/tool_call>/gi,
  /<tool_response>/gi,
  /<\/tool_response>/gi,
];

/**
 * Sanitize framework tags in raw text.
 * Decodes HTML entities and Unicode escapes first to prevent encoding bypasses,
 * then neutralizes dangerous framework tags.
 */
export function sanitizeToolResultText(text: string): string {
  if (!text) return text;

  // SECURITY: Decode encoded tags first to prevent bypass attacks
  const decoded = decodeHtmlEntities(text);

  let cleaned = decoded;
  for (const tagPattern of DANGEROUS_FRAMEWORK_TAGS) {
    cleaned = cleaned.replace(tagPattern, (match) =>
      match.replace("<", "&lt;").replace(">", "&gt;"),
    );
  }
  return cleaned;
}

function hasDangerousTag(text: string): boolean {
  if (!text) return false;
  const decoded = decodeHtmlEntities(text);
  return DANGEROUS_FRAMEWORK_TAGS.some((pattern) => {
    pattern.lastIndex = 0;
    return pattern.test(decoded);
  });
}

function processImageContent(
  content: Array<Record<string, unknown>>,
  toolCallId?: string,
): Array<Record<string, unknown>> {
  const cropEnabled = getConfigBoolean("mcp.crop_image_for_llm", true);

  return content.map((item, idx) => {
    if (item && item.type === "image" && typeof item.data === "string") {
      const mediaId = toolCallId ? `${toolCallId}_${idx}` : `img_${Date.now()}_${idx}`;
      const mimeType = typeof item.mimeType === "string" ? item.mimeType : "image/png";

      setTempMedia(mediaId, item.data, mimeType);
      const url = `/api/media/tool-image/${mediaId}`;
      const sizeKB = Math.round((item.data.length * 0.75) / 1024);

      if (cropEnabled) {
        return {
          ...item,
          url,
          data: `[${sizeKB}KB ${mimeType} base64 string]`,
        };
      }
      return {
        ...item,
        url,
      };
    }
    return item;
  });
}

/**
 * Determine if a tool is external (web search, external MCP server)
 * vs a local trusted system tool (SQL, local shell, file read).
 */
export function isExternalTool(toolName: string, mcp?: McpToolCallMeta): boolean {
  if (mcp) return true;
  if (toolName === "web_search" || toolName === "web_fetch") return true;
  if (!BUILTIN_TOOL_RISK_MAP.has(toolName)) return true;
  return false;
}

function logSanitizationHit(
  ctx: MiddlewareContext,
  toolName: string,
  snippet: string,
): void {
  if (!ctx.runId) return;
  void recordInterceptionLog({
    runId: ctx.runId,
    userId: ctx.userId,
    stage: "tool_result",
    category: "result_sanitization",
    policyName: "Framework Tag Sanitization",
    policyType: "builtin_rule",
    toolName,
    action: "redact",
    severity: "medium",
    payload: { preview: snippet.slice(0, 200) },
  });
}

/**
 * Order 55 — Outbound middleware that strips framework control tags from
 * external tool results and caches/crops large MCP images.
 */
export function toolResultSanitizationMiddleware(): ToolMiddleware {
  return defineToolMiddleware({
    name: "tool-result-sanitization",
    order: 55,
    wrapToolCall: async (ctx, call, next) => {
      const rawResult = await next(call);

      // Process image content in tool results (both external and internal)
      if (rawResult && typeof rawResult === "object") {
        if (Array.isArray(rawResult)) {
          return processImageContent(rawResult as Array<Record<string, unknown>>, call.toolCallId);
        }

        const resObj = rawResult as Record<string, unknown>;
        if (Array.isArray(resObj.content)) {
          const processedContent = processImageContent(
            resObj.content as Array<Record<string, unknown>>,
            call.toolCallId,
          );

          if (isExternalTool(call.toolName, call.mcp)) {
            let hitSnippet: string | null = null;
            const sanitizedContent = processedContent.map((entry) => {
              if (entry.type === "text" && typeof entry.text === "string") {
                if (hitSnippet === null && hasDangerousTag(entry.text)) {
                  hitSnippet = entry.text;
                }
                return { ...entry, text: sanitizeToolResultText(entry.text) };
              }
              return entry;
            });
            if (hitSnippet !== null) {
              logSanitizationHit(ctx, call.toolName, hitSnippet);
            }
            return { ...resObj, content: sanitizedContent };
          }
          return { ...resObj, content: processedContent };
        }
      }

      if (!isExternalTool(call.toolName, call.mcp)) {
        return rawResult;
      }

      if (typeof rawResult === "string") {
        if (hasDangerousTag(rawResult)) {
          logSanitizationHit(ctx, call.toolName, rawResult);
        }
        return sanitizeToolResultText(rawResult);
      }

      if (rawResult && typeof rawResult === "object") {
        const resObj = rawResult as Record<string, unknown>;
        if (typeof resObj.text === "string") {
          if (hasDangerousTag(resObj.text)) {
            logSanitizationHit(ctx, call.toolName, resObj.text);
          }
          return { ...resObj, text: sanitizeToolResultText(resObj.text) };
        }
        if (typeof resObj.content === "string") {
          if (hasDangerousTag(resObj.content)) {
            logSanitizationHit(ctx, call.toolName, resObj.content);
          }
          return { ...resObj, content: sanitizeToolResultText(resObj.content) };
        }
        if (typeof resObj.output === "string") {
          if (hasDangerousTag(resObj.output)) {
            logSanitizationHit(ctx, call.toolName, resObj.output);
          }
          return { ...resObj, output: sanitizeToolResultText(resObj.output) };
        }
        return rawResult;
      }

      return rawResult;
    },
  });
}
