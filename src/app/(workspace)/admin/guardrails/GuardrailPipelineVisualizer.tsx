"use client";

/**
 * GuardrailPipelineVisualizer — Dynamic Rescriptive 14-Node Serpentine Security Stream.
 *
 * Uses container-level ResizeObserver to dynamically adapt nodes-per-row (4 -> 3 -> 2)
 * when the right Chatbot panel or screen width changes, ensuring no nodes ever overflow.
 */

import { useState, useRef, useEffect, useMemo } from "react";
import {
  ShieldCheck,
  ShieldX,
  Lock,
  ArrowRight,
  ArrowLeft,
  ArrowDown,
  Sliders,
  FileCode2,
  Eye,
  Bot,
  ShieldAlert,
  MessageCircleMore,
  MessageSquareText,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
} from "@/components/ui/sheet";
import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";
import type { SafetyPolicyItem } from "./ContentSafetyTable";

export interface PipelineNode {
  id: string;
  num: number;
  name: string;
  shortName: string;
  stage: "input" | "tool_call" | "tool_result" | "output";
  category?: string;
  isInvariant?: boolean;
  isBoundary?: boolean;
  enabled: boolean;
  interceptionCount: number;
  description: string;
  icon: typeof ShieldCheck;
  configKey?: string;
}

interface CredentialItem {
  id: string;
  name: string;
  provider: string;
  type: string;
  serviceType?: string;
}

interface SecurityAgentItem {
  id: string;
  name: string;
  role: string | null;
  source: string;
}

function AiModerationConfigPanel({
  scope,
  existingPolicy,
  onSavePolicy,
}: {
  nodeId?: string;
  scope: "input" | "output";
  existingPolicy?: SafetyPolicyItem;
  onSavePolicy?: (policy: SafetyPolicyItem) => Promise<void>;
}) {
  const [credentials, setCredentials] = useState<CredentialItem[]>([]);
  const [securityAgents, setSecurityAgents] = useState<SecurityAgentItem[]>([]);
  const [loadingData, setLoadingData] = useState(false);

  // Initial State derived from existingPolicy
  const cfg = (existingPolicy?.policyConfig as Record<string, string>) ?? {};
  const [mode, setMode] = useState<"api" | "security_agent">(
    cfg.mode === "security_agent" ? "security_agent" : "api"
  );
  const [credentialId, setCredentialId] = useState<string>(cfg.credentialId ?? "");
  const [modelId, setModelId] = useState<string>(cfg.modelId ?? "omni-moderation-latest");
  const [agentId, setAgentId] = useState<string>(cfg.agentId ?? "");
  const [action, setAction] = useState<"block" | "warn" | "redact">(existingPolicy?.action ?? "block");
  const [saving, setSaving] = useState(false);

  // Fetch options on mount
  useEffect(() => {
    let ignore = false;
    async function loadOptions() {
      setLoadingData(true);
      try {
        const [credRes, agentRes] = await Promise.all([
          fetch("/api/admin/credentials").then((r) => (r.ok ? r.json() : [])).catch(() => []),
          fetch("/api/admin/agents").then((r) => (r.ok ? r.json() : [])).catch(() => []),
        ]);
        if (!ignore) {
          const rawCreds = Array.isArray(credRes) ? credRes : (credRes.items ?? credRes.credentials ?? []);
          const rawAgents = Array.isArray(agentRes) ? agentRes : (agentRes.items ?? agentRes.agents ?? []);

          // Filter LLM provider credentials (exclude SSH, DB, calendar, search, etc.)
          const filteredCreds = rawCreds.filter(
            (c: CredentialItem) => c.serviceType === "llm"
          );

          // Filter Builtin Agents with role === 'security'
          const filteredAgents = rawAgents.filter(
            (a: SecurityAgentItem) => a.role === "security" || a.source === "builtin"
          );

          setCredentials(filteredCreds);
          setSecurityAgents(filteredAgents);
        }
      } finally {
        if (!ignore) setLoadingData(false);
      }
    }
    loadOptions();
    return () => {
      ignore = true;
    };
  }, []);

  const handleReset = () => {
    setAction(existingPolicy?.action ?? "block");
    if (existingPolicy?.policyConfig) {
      const cfg = existingPolicy.policyConfig as Record<string, string>;
      if (cfg.mode === "security_agent") {
        setMode("security_agent");
        setAgentId(cfg.agentId ?? "");
      } else {
        setMode("api");
        setCredentialId(cfg.credentialId ?? "");
        setModelId(cfg.modelId ?? "omni-moderation-latest");
      }
    } else {
      setMode("api");
      setCredentialId("");
      setModelId("omni-moderation-latest");
      setAgentId("");
    }
  };

  const handleSave = async () => {
    if (!onSavePolicy) return;
    setSaving(true);
    try {
      const policyConfig =
        mode === "api"
          ? { mode: "api", credentialId, modelId }
          : { mode: "security_agent", agentId };

      await onSavePolicy({
        id: existingPolicy?.id,
        name: existingPolicy?.name ?? `ai_moderation_${scope}`,
        displayName: existingPolicy?.displayName ?? `AI Moderation Guard (${scope})`,
        description: `AI Model Moderation Guard for ${scope} stream`,
        category: "model_eval",
        policyType: "model_eval",
        action: action,
        severity: "high",
        scope,
        enabled: true,
        policyConfig,
      });
    } catch {
      // Error toast is already displayed by GuardrailsClientShell.
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-3 font-sans text-left pt-1">
      {/* Mode Selection */}
      <div className="space-y-1">
        <Label className="text-[11px] font-medium text-muted-foreground">Execution Mode</Label>
        <div className="grid grid-cols-2 gap-1 bg-muted/60 p-1 rounded-md">
          <button
            type="button"
            onClick={() => setMode("api")}
            className={cn(
              "py-1 px-2 text-xs font-semibold rounded transition-all",
              mode === "api" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"
            )}
          >
            1. Moderation API
          </button>
          <button
            type="button"
            onClick={() => setMode("security_agent")}
            className={cn(
              "py-1 px-2 text-xs font-semibold rounded transition-all",
              mode === "security_agent" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"
            )}
          >
            2. Security Agent
          </button>
        </div>
      </div>

      {/* Mode 1: Moderation API */}
      {mode === "api" && (
        <div className="space-y-2.5 pt-1">
          <div className="space-y-1">
            <Label className="text-[11px] font-medium text-foreground">API Credential (LLM / Provider)</Label>
            <Select
              value={credentialId}
              items={credentials.map((cred) => ({
                value: cred.id,
                label: `${cred.name} (${cred.provider})`,
              }))}
              onValueChange={(val) => setCredentialId(val ?? "")}
            >
              <SelectTrigger className="w-full h-8 text-xs">
                <SelectValue placeholder={loadingData ? "Loading credentials..." : "Select LLM Credential..."} />
              </SelectTrigger>
              <SelectContent>
                {credentials.length === 0 ? (
                  <SelectItem value="_empty" disabled>
                    No LLM Credentials configured
                  </SelectItem>
                ) : (
                  credentials.map((cred) => (
                    <SelectItem key={cred.id} value={cred.id}>
                      {cred.name} ({cred.provider})
                    </SelectItem>
                  ))
                )}
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-1">
            <Label className="text-[11px] font-medium text-foreground">Moderation Model ID</Label>
            <Input
              value={modelId}
              onChange={(e) => setModelId(e.target.value)}
              placeholder="e.g. omni-moderation-latest, gpt-4o-mini"
              className="h-8 text-xs font-mono"
            />
          </div>
        </div>
      )}

      {/* Mode 2: Security Agent */}
      {mode === "security_agent" && (
        <div className="space-y-2 pt-1">
          <Label className="text-[11px] font-medium text-foreground">Security Role Builtin Agent</Label>
          <Select
            value={agentId}
            items={securityAgents.map((agent) => ({
              value: agent.id,
              label: `${agent.name} (Role: ${agent.role ?? "security"})`,
            }))}
            onValueChange={(val) => setAgentId(val ?? "")}
          >
            <SelectTrigger className="w-full h-8 text-xs">
              <SelectValue placeholder={loadingData ? "Loading security agents..." : "Select Security Agent..."} />
            </SelectTrigger>
            <SelectContent>
              {securityAgents.length === 0 ? (
                <SelectItem value="_empty" disabled>
                  No Security Agents found (role = &apos;security&apos;)
                </SelectItem>
              ) : (
                securityAgents.map((agent) => (
                  <SelectItem key={agent.id} value={agent.id}>
                    {agent.name} (Role: {agent.role ?? "security"})
                  </SelectItem>
                ))
              )}
            </SelectContent>
          </Select>
        </div>
      )}

      {/* Interception Action Selection */}
      <div className="space-y-1 pt-2 border-t">
        <Label className="text-[11px] font-medium text-foreground">Interception Action</Label>
        <Select
          value={action}
          items={[
            { value: "block", label: "Block (Stop & Reject Execution)" },
            { value: "warn", label: "Warn (Audit Log & Continue)" },
            { value: "redact", label: "Redact (Mask & Sanitize Sensitive Tokens)" },
          ]}
          onValueChange={(val) => setAction((val as "block" | "warn" | "redact") ?? "block")}
        >
          <SelectTrigger className="w-full h-8 text-xs">
            <SelectValue placeholder="Select Action..." />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="block">Block (Stop & Reject Execution)</SelectItem>
            <SelectItem value="warn">Warn (Audit Log & Continue)</SelectItem>
            <SelectItem value="redact">Redact (Mask & Sanitize Sensitive Tokens)</SelectItem>
          </SelectContent>
        </Select>
      </div>

      {/* Action Bar: Save & Cancel Buttons */}
      <div className="flex items-center justify-end gap-2 pt-3 border-t mt-3">
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={handleReset}
          className="h-7 text-xs px-2.5 gap-1"
        >
          Cancel
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={saving}
          onClick={handleSave}
          className="h-7 text-xs px-3 gap-1 bg-primary text-primary-foreground hover:bg-primary/90"
        >
          {saving ? "Saving..." : "Save"}
        </Button>
      </div>
    </div>
  );
}

export interface GuardrailRuntimeStatus {
  sandboxMode: "service" | "wasm";
  localShellEnabled: boolean;
  approvalTimeoutSeconds: number;
  isDesktop: boolean;
}

interface GuardrailPipelineVisualizerProps {
  configs?: Record<string, string>;
  interceptionLogs?: Array<{
    stage: string;
    category: string;
    action: string;
    createdAt?: string;
  }>;
  safetyPolicies?: SafetyPolicyItem[];
  runtimeStatus?: GuardrailRuntimeStatus;
  onSavePolicy?: (policy: SafetyPolicyItem) => Promise<void>;
  onToggleConfig?: (key: string, enabled: boolean) => Promise<void>;
}

export function GuardrailPipelineVisualizer({
  configs = {},
  interceptionLogs = [],
  safetyPolicies = [],
  runtimeStatus,
  onSavePolicy,
  onToggleConfig,
}: GuardrailPipelineVisualizerProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [selectedNode, setSelectedNode] = useState<PipelineNode | null>(null);
  const [nodesPerRow, setNodesPerRow] = useState<number>(4);

  // ResizeObserver listens to actual Left Column container width changes (e.g. Chatbot panel open/close)
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const width = entry.contentRect.width;
        if (width < 360) {
          setNodesPerRow(2);
        } else if (width < 500) {
          setNodesPerRow(3);
        } else {
          setNodesPerRow(4);
        }
      }
    });

    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const [now] = useState(() => Date.now());
  const twentyFourHoursAgo = useMemo(() => now - 24 * 60 * 60 * 1000, [now]);

  // Compute 24h counts per node category
  const countForCategory = (category?: string | string[], stage?: string) => {
    if (!category && !stage) return 0;

    return interceptionLogs.filter((log) => {
      // 24h Time Filter (Timezone Safe via epoch timestamp ms comparison)
      if (log.createdAt) {
        const logTime = new Date(log.createdAt).getTime();
        if (isNaN(logTime) || logTime < twentyFourHoursAgo) {
          return false;
        }
      }
      let match = true;
      if (category) {
        if (Array.isArray(category)) {
          if (!category.includes(log.category)) match = false;
        } else {
          if (log.category !== category) match = false;
        }
      }
      if (stage && log.stage !== stage) match = false;
      return match;
    }).length;
  };

  // Helper: resolve node enabled state from configs with explicit fallback default.
  const isNodeEnabled = (configKey?: string, defaultEnabled = true): boolean => {
    if (!configKey) return true;
    const val = configs[configKey];
    if (val === undefined) return defaultEnabled;
    return val === "true";
  };

  const sandboxLabel =
    runtimeStatus?.sandboxMode === "wasm"
      ? "Pyodide WASM (--permission)"
      : "dify-sandbox (Container)";

  const NODES: PipelineNode[] = useMemo(
    () => [
      {
        id: "node-1",
        num: 1,
        name: "1. User input & context",
        shortName: "1. Input & Context",
        stage: "input",
        isBoundary: true,
        isInvariant: true,
        enabled: true,
        interceptionCount: 0,
        description: "Receives User Prompt / WebSocket requests and injects full execution context tracking metadata.",
        icon: MessageCircleMore,
      },
      {
        id: "node-2",
        num: 2,
        name: "2. Identity & Access Guard",
        shortName: "2. Identity Auth",
        stage: "input",
        isInvariant: true,
        enabled: true,
        interceptionCount: countForCategory("identity", "input"),
        description: "Verifies user RBAC role privileges, entity visibility (isAgentVisibleTo), parent run ownership, and credential enablement.",
        icon: Lock,
      },
      {
        id: "node-3",
        num: 3,
        name: "3. Injection Pattern Guard",
        shortName: "3. Injection Detection",
        stage: "input",
        category: "input_injection",
        enabled: isNodeEnabled("guardrail.input_injection.enabled", true),
        interceptionCount: countForCategory(
          ["input_injection", "topic_guard", "secret_leak", "output_redaction"],
          "input",
        ),
        description: "Scans incoming user prompts against safety_policy regex & keyword rules for prompt injection, prohibited commands, and pasted secrets.",
        icon: ShieldAlert,
        configKey: "guardrail.input_injection.enabled",
      },
      {
        id: "node-4",
        num: 4,
        name: "4. AI Moderation Guard",
        shortName: "4. AI Moderation",
        stage: "input",
        category: "model_eval",
        enabled: isNodeEnabled("guardrail.model_eval.input.enabled", false),
        interceptionCount: countForCategory("model_eval", "input"),
        description: "Evaluates input prompt safety using an AI moderation / security decision model after passing regex checks.",
        icon: Bot,
        configKey: "guardrail.model_eval.input.enabled",
      },
      {
        id: "node-5",
        num: 5,
        name: "5. Credential Confinement (AES-256)",
        shortName: "5. Credential Isolation",
        stage: "input",
        isInvariant: true,
        enabled: true,
        interceptionCount: 0,
        description: "Ensures credentials are never exposed to client bundles or model messages. Decryption keys remain strictly server-side.",
        icon: Lock,
      },
      {
        id: "node-6",
        num: 6,
        name: "6. Risk Guard",
        shortName: "6. Risk Guard",
        stage: "tool_call",
        category: "tool_risk",
        isInvariant: true,
        enabled: true,
        interceptionCount: countForCategory("tool_risk"),
        description: "Runs hard pre-execution policy & static scans (SSH allow/deny, Local Shell guard, Sandbox AST scan, SQL read-only, Host Files jail) and classifies call risk before approval.",
        icon: Sliders,
      },
      {
        id: "node-7",
        num: 7,
        name: "7. HITL Approval",
        shortName: "7. HITL Approval",
        stage: "tool_call",
        category: "tool_approval",
        isInvariant: true,
        enabled: true,
        interceptionCount: countForCategory("tool_approval"),
        description: "Governed by each agent's approval mode (always / auto / never), dynamic critical-command protection, and G20 Headless Deny for unattended runs.",
        icon: ShieldCheck,
      },
      {
        id: "node-8",
        num: 8,
        name: "8. Sandbox & Physical Isolation",
        shortName: "8. Sandbox & Isolation",
        stage: "tool_call",
        isInvariant: true,
        enabled: true,
        interceptionCount: 0,
        description: `Executes code/scripts inside isolated runtimes (active: ${sandboxLabel}), enforces read-only DB extraction, and jails host file I/O to authorized workspaces.`,
        icon: Lock,
      },
      {
        id: "node-9",
        num: 9,
        name: "9. Tool Result Sanitization",
        shortName: "9. Result Sanitization",
        stage: "tool_result",
        category: "result_sanitization",
        enabled: isNodeEnabled("guardrail.result_sanitization.enabled", true),
        interceptionCount: countForCategory("result_sanitization"),
        description: "Strips system control tags from external web/MCP outputs and caches/crops large MCP images before passing results to the LLM.",
        icon: FileCode2,
        configKey: "guardrail.result_sanitization.enabled",
      },
      {
        id: "node-10",
        num: 10,
        name: "10. Output Sanitization",
        shortName: "10. Output Sanitization",
        stage: "output",
        category: "output_redaction",
        enabled: isNodeEnabled("guardrail.output_redaction.enabled", true),
        interceptionCount: countForCategory(
          ["output_redaction", "secret_leak", "topic_guard"],
          "output",
        ),
        description: "Uses a 60-character SlidingWindowRedactor for real-time PII Masking and Secret Redaction on streamed and persisted responses.",
        icon: Eye,
        configKey: "guardrail.output_redaction.enabled",
      },
      {
        id: "node-11",
        num: 11,
        name: "11. AI Moderation Guard",
        shortName: "11. AI Moderation",
        stage: "output",
        category: "model_eval",
        enabled: isNodeEnabled("guardrail.model_eval.output.enabled", false),
        interceptionCount: countForCategory("model_eval", "output"),
        description: "Performs final AI moderation verification on output responses before delivering messages to the user.",
        icon: Bot,
        configKey: "guardrail.model_eval.output.enabled",
      },
      {
        id: "node-12",
        num: 12,
        name: "12. Terminal Output & Audit Persistence",
        shortName: "12. Output & Audit",
        stage: "output",
        isBoundary: true,
        isInvariant: true,
        enabled: true,
        interceptionCount: 0,
        description: "Dispatches sanitized messages to the client typewriter renderer and asynchronously persists logs to safety_interception_log.",
        icon: MessageSquareText,
      },
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [interceptionLogs, configs, sandboxLabel],
  );

  // Dynamic Serpentine Chunking based on nodesPerRow
  const rows = useMemo(() => {
    const result: Array<{ items: PipelineNode[]; direction: "ltr" | "rtl" }> = [];
    let i = 0;
    let lineIdx = 0;
    while (i < NODES.length) {
      const chunk = NODES.slice(i, i + nodesPerRow);
      const direction = lineIdx % 2 === 0 ? "ltr" : "rtl";
      result.push({
        items: direction === "rtl" ? [...chunk].reverse() : chunk,
        direction,
      });
      i += nodesPerRow;
      lineIdx++;
    }
    return result;
  }, [NODES, nodesPerRow]);

  return (
    <div
      ref={containerRef}
      className="flex h-full flex-col gap-3 rounded-lg border bg-card/40 p-3 shadow-xs overflow-y-auto"
    >
      <div className="flex items-center justify-between">
        <div>
          <h3 className="text-xs font-semibold text-foreground flex items-center gap-1.5">
            <ShieldCheck className="h-3.5 w-3.5 text-emerald-500" />
            Security Pipeline
          </h3>
          <p className="text-[11px] text-muted-foreground">
            Click a node to configure. Amber nodes are immutable security invariants, gray nodes are ingress/egress boundaries.
          </p>
        </div>
      </div>

      {/* Dynamic Serpentine Flow */}
      <div className="flex flex-col gap-2">
        {rows.map((row, rowIndex) => (
          <div key={rowIndex} className="flex flex-col gap-2">
            <div
              className={cn(
                "relative flex items-center gap-1",
                row.direction === "rtl" && row.items.length < nodesPerRow
                  ? "justify-end"
                  : "justify-between",
              )}
            >
              {row.items.map((node, index) => (
                <div
                  key={node.id}
                  className="flex flex-none items-center gap-1 min-w-0"
                  style={{
                    width: `calc((100% - ${(nodesPerRow - 1) * 0.25}rem) / ${nodesPerRow})`,
                  }}
                >
                  <NodeCard node={node} onClick={() => setSelectedNode(node)} />
                  {index < row.items.length - 1 &&
                    (row.direction === "ltr" ? (
                      <ArrowRight className="h-3.5 w-3.5 flex-shrink-0 text-muted-foreground/40" />
                    ) : (
                      <ArrowLeft className="h-3.5 w-3.5 flex-shrink-0 text-muted-foreground/40" />
                    ))}
                </div>
              ))}
            </div>

            {/* Turn Downward Arrow */}
            {rowIndex < rows.length - 1 && (
              <div
                className={cn(
                  "flex py-0.5",
                  row.direction === "ltr" ? "justify-end pr-5" : "justify-start pl-5",
                )}
              >
                <ArrowDown className="h-3.5 w-3.5 text-muted-foreground/70" />
              </div>
            )}
          </div>
        ))}
      </div>

      {/* Node Interactive Drawer */}
      <Sheet open={!!selectedNode} onOpenChange={(open) => !open && setSelectedNode(null)}>
        <SheetContent side="right" className="w-[420px] sm:w-[480px] flex flex-col">
          {selectedNode && (() => {
            const DrawerHeaderIcon = !selectedNode.isBoundary && !selectedNode.isInvariant
              ? selectedNode.enabled
                ? ShieldCheck
                : ShieldX
              : selectedNode.icon;
            return (
              <div className="flex flex-col h-full gap-4 pt-2 pb-4 overflow-y-auto">
                <SheetHeader>
                  <div className="flex items-center gap-2">
                    <DrawerHeaderIcon
                      className={cn(
                        "h-5 w-5 flex-shrink-0",
                        selectedNode.isBoundary
                          ? "text-muted-foreground"
                          : selectedNode.isInvariant
                          ? "text-amber-500"
                          : selectedNode.enabled
                          ? "text-emerald-500"
                          : "text-muted-foreground",
                      )}
                    />
                    <SheetTitle className="text-base">{selectedNode.name}</SheetTitle>
                  </div>
                  <SheetDescription className="text-xs text-muted-foreground">
                    {selectedNode.description}
                  </SheetDescription>
                </SheetHeader>

              {/* Card 1: Guardrail State */}
              <div className="space-y-2">
                <h4 className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                  Guardrail state
                </h4>
                <div className="space-y-4 rounded-lg border bg-muted/40 p-4">
                  <div className="flex items-center justify-between">
                    <span className="text-sm font-medium">Guardrail status</span>
                    {selectedNode.isInvariant ? (
                      <Badge
                        variant="outline"
                        className="bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/20 font-semibold"
                      >
                        Always on
                      </Badge>
                    ) : (
                      <div className="flex items-center gap-2">
                        <Label htmlFor="node-toggle" className="text-xs text-muted-foreground">
                          {selectedNode.enabled ? "Enabled" : "Disabled"}
                        </Label>
                        <Switch
                          id="node-toggle"
                          checked={selectedNode.enabled}
                          onCheckedChange={async (checked) => {
                            if (selectedNode.configKey && onToggleConfig) {
                              try {
                                await onToggleConfig(selectedNode.configKey, checked);
                                setSelectedNode({ ...selectedNode, enabled: checked });
                              } catch {
                                // Keep original state, toast already shown in handler
                              }
                            }
                          }}
                        />
                      </div>
                    )}
                  </div>

                  <div className="grid grid-cols-2 gap-2 pt-2 border-t text-xs">
                    <div>
                      <span className="text-muted-foreground">Pipeline Stage:</span>
                      <p className="font-semibold uppercase text-foreground">{selectedNode.stage}</p>
                    </div>
                    <div>
                      <span className="text-muted-foreground">24h Interceptions:</span>
                      <p className="font-semibold text-muted-foreground">
                        {selectedNode.interceptionCount} events
                      </p>
                    </div>
                  </div>
                </div>
              </div>

              {/* Card 2: Configuration (Rendered only when interactive config exists) */}
              {(selectedNode.id === "node-4" || selectedNode.id === "node-11") && (
                <div className="space-y-2">
                  <h4 className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                    Configuration
                  </h4>
                  <div className="text-xs space-y-2 rounded-md border p-3 bg-card shadow-xs">
                    <AiModerationConfigPanel
                      key={selectedNode.id}
                      scope={selectedNode.id === "node-4" ? "input" : "output"}
                      existingPolicy={safetyPolicies.find(
                        (p) =>
                          p.policyType === "model_eval" &&
                          p.scope === (selectedNode.id === "node-4" ? "input" : "output")
                      )}
                      onSavePolicy={onSavePolicy}
                    />
                  </div>
                </div>
              )}

              {/* Live Runtime Status Card for Sandbox & HITL indicator nodes */}
              {selectedNode.id === "node-8" && runtimeStatus && (
                <div className="space-y-2">
                  <h4 className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                    Active Isolation Runtime
                  </h4>
                  <div className="grid grid-cols-2 gap-2 rounded-md border bg-card p-3 text-xs">
                    <div>
                      <span className="text-muted-foreground">Sandbox Mode:</span>
                      <p className="font-mono font-semibold text-foreground mt-0.5">
                        {sandboxLabel}
                      </p>
                    </div>
                    <div>
                      <span className="text-muted-foreground">Local Shell:</span>
                      <p className="font-mono font-semibold text-foreground mt-0.5">
                        {runtimeStatus.localShellEnabled ? "Enabled (Desktop)" : "Disabled"}
                      </p>
                    </div>
                  </div>
                </div>
              )}

              {selectedNode.id === "node-7" && runtimeStatus && (
                <div className="space-y-2">
                  <h4 className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                    Approval Settings
                  </h4>
                  <div className="grid grid-cols-2 gap-2 rounded-md border bg-card p-3 text-xs">
                    <div>
                      <span className="text-muted-foreground">Mode Controlled By:</span>
                      <p className="font-semibold text-foreground mt-0.5">Per-Agent Setting</p>
                    </div>
                    <div>
                      <span className="text-muted-foreground">Approval Timeout:</span>
                      <p className="font-mono font-semibold text-foreground mt-0.5">
                        {runtimeStatus.approvalTimeoutSeconds}s
                      </p>
                    </div>
                  </div>
                </div>
              )}

              {/* Card 3: Description & Specs (Pushed to Drawer Bottom with Gap) */}
              <div className="space-y-2 mt-auto pt-2 pb-2">
                <h4 className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                  Description & Specs
                </h4>
                <div className="text-xs space-y-2 rounded-md border p-3 bg-muted/20">
                  {selectedNode.id === "node-2" && (
                    <ul className="list-disc pl-4 space-y-1.5 text-muted-foreground text-[11px]">
                      <li>
                        <strong className="text-foreground">1. User Role & Privileges:</strong> Queries RBAC role (<code className="text-[10px] bg-muted px-1 rounded">admin</code> vs <code className="text-[10px] bg-muted px-1 rounded">user</code>). Admins bypass visibility limits, while regular users are strictly isolated.
                      </li>
                      <li>
                        <strong className="text-foreground">2. Entity Visibility:</strong> Asserts the target Agent or Workflow is public or owned by caller (<code className="text-[10px] bg-muted px-1 rounded">isAgentVisibleTo</code>), preventing unauthorized execution.
                      </li>
                      <li>
                        <strong className="text-foreground">3. Parent Run Ownership:</strong> Verifies delegated sub-runs attach to a parent run owned by the same principal, preventing cross-tenant hijacking.
                      </li>
                      <li>
                        <strong className="text-foreground">4. Credential Status:</strong> Confirms bound credentials exist, are enabled, and match valid backend types.
                      </li>
                    </ul>
                  )}
                  {selectedNode.id === "node-3" && (
                    <ul className="list-disc pl-4 space-y-2 text-muted-foreground text-[11px]">
                      <li>
                        <strong className="text-foreground">1. input_injection (Prompt Injection Guard):</strong> Detects system control tags (<code className="text-[10px] bg-muted px-1 rounded">&lt;system-reminder&gt;</code>, <code className="text-[10px] bg-muted px-1 rounded">&lt;|im_start|&gt;</code>) and jailbreak prompt templates. <em className="text-foreground font-semibold">Action: Block</em>.
                      </li>
                      <li>
                        <strong className="text-foreground">2. topic_guard (Destructive Command Guard):</strong> Detects dangerous OS commands (<code className="text-[10px] bg-muted px-1 rounded">sudo rm -rf /</code>, <code className="text-[10px] bg-muted px-1 rounded">format c:</code>) and malicious shell scripts. <em className="text-foreground font-semibold">Action: Block</em>.
                      </li>
                      <li>
                        <strong className="text-foreground">3. secret_leak (Input Secret Pre-Scan):</strong> Pre-scans incoming prompts for accidentally pasted LLM API keys (<code className="text-[10px] bg-muted px-1 rounded">sk-...</code>), AWS keys (<code className="text-[10px] bg-muted px-1 rounded">AKIA...</code>), or SSH private keys. <em className="text-foreground font-semibold">Action: Redact / Warn</em>.
                      </li>
                      <li>
                        <strong className="text-foreground">4. Policy Configuration:</strong> Managed in the <em className="text-foreground font-semibold">Safety Policies</em> table on the right using <code className="text-[10px] bg-muted px-1 rounded">Input</code> or <code className="text-[10px] bg-muted px-1 rounded">Both</code> scope (Prompt Injection, Topic Guard, Secret Leak, or PII Redaction).
                      </li>
                    </ul>
                  )}
                  {selectedNode.id === "node-4" && (
                    <div className="space-y-1.5 text-[11px] text-muted-foreground leading-relaxed">
                      <p>
                        Evaluates incoming user prompts using AI moderation engines to intercept harmful, illegal, or hostile input before LLM execution:
                      </p>
                      <ul className="list-disc pl-4 space-y-1">
                        <li>
                          <strong className="text-foreground">1. Content Harm Inspection:</strong> Scans input text for toxic content categories including hate speech, harassment, sexual content, violence, self-harm, and illegal activity guides.
                        </li>
                        <li>
                          <strong className="text-foreground">2. Prompt Attack Protection:</strong> Leverages LLM security agents to intercept complex prompt injections, system tag impersonations, and jailbreak templates.
                        </li>
                      </ul>
                    </div>
                  )}
                  {selectedNode.id === "node-5" && (
                    <ul className="list-disc pl-4 space-y-1.5 text-muted-foreground text-[11px]">
                      <li>
                        <strong className="text-foreground">1. AES-256-GCM Encryption:</strong> Encrypts all API keys, DB passwords, and SSH keys in the database using versioned keyrings (<code className="text-[10px] bg-muted px-1 rounded">CREDENTIAL_ENCRYPTION_KEYRING</code>).
                      </li>
                      <li>
                        <strong className="text-foreground">2. Zero Prompt/Client Exposure:</strong> Plaintext keys are strictly blocked from being sent to client browsers or injected into LLM System Prompts / Message histories. LLMs only reference <code className="text-[10px] bg-muted px-1 rounded">credentialId</code>.
                      </li>
                      <li>
                        <strong className="text-foreground">3. Server-Memory Consumption:</strong> Decrypted plaintext secrets exist solely in Node.js server memory and are directly consumed by trusted adapters (e.g. HTTP API clients / SSH connectors) at execution time.
                      </li>
                    </ul>
                  )}
                  {selectedNode.id === "node-6" && (
                    <ul className="list-disc pl-4 space-y-1.5 text-muted-foreground text-[11px]">
                      <li>
                        <strong className="text-foreground">1. Hard Pre-Check (Fail Fast before Approval):</strong> Enforces SSH host <code className="text-[10px] bg-muted px-1 rounded">commandDeny / commandAllow</code>, Local Shell sensitive secret/CWD guards, Sandbox Python/JS AST static scan, SQL <code className="text-[10px] bg-muted px-1 rounded">SELECT</code>-only parsing, and Host Files path jail (<code className="text-[10px] bg-muted px-1 rounded">ro / rw</code>).
                      </li>
                      <li>
                        <strong className="text-foreground">2. Built-in & MCP Risk Classification:</strong> Evaluates static tool metadata (<code className="text-[10px] bg-muted px-1 rounded">low / medium / high / critical</code>) and MCP standard annotations (<code className="text-[10px] bg-muted px-1 rounded">readOnlyHint</code>, <code className="text-[10px] bg-muted px-1 rounded">destructiveHint</code>). Sandbox code & reviewed skill scripts run at <code className="text-[10px] bg-muted px-1 rounded">medium</code>.
                      </li>
                      <li>
                        <strong className="text-foreground">3. Dynamic Parameter Escalation:</strong> Escalates destructive SSH/local-shell operations (<code className="text-[10px] bg-muted px-1 rounded">rm</code>, <code className="text-[10px] bg-muted px-1 rounded">drop</code>, <code className="text-[10px] bg-muted px-1 rounded">git reset --hard</code>) to <code className="text-[10px] bg-muted px-1 rounded">critical</code>, and honors per-host SSH <code className="text-[10px] bg-muted px-1 rounded">commandApprove</code> patterns when <code className="text-[10px] bg-muted px-1 rounded">commandAllow</code> is configured.
                      </li>
                    </ul>
                  )}
                  {selectedNode.id === "node-7" && (
                    <ul className="list-disc pl-4 space-y-1.5 text-muted-foreground text-[11px]">
                      <li>
                        <strong className="text-foreground">1. Controlled Per Agent (No Global Switch):</strong> Each agent specifies <code className="text-[10px] bg-muted px-1 rounded">always</code> (approve every non-exempt tool), <code className="text-[10px] bg-muted px-1 rounded">auto</code> (approve high/critical risk & SSH <code className="text-[10px] bg-muted px-1 rounded">commandApprove</code>), or <code className="text-[10px] bg-muted px-1 rounded">never</code>.
                      </li>
                      <li>
                        <strong className="text-foreground">2. Critical Command Floor:</strong> Dynamically escalated destructive commands (<code className="text-[10px] bg-muted px-1 rounded">critical</code>) still require approval even under <code className="text-[10px] bg-muted px-1 rounded">never</code> mode.
                      </li>
                      <li>
                        <strong className="text-foreground">3. Headless Automatic Deny (G20):</strong> Scheduled / async / evaluator runs (<code className="text-[10px] bg-muted px-1 rounded">isHeadless = true</code>) immediately deny tools that require manual approval without waiting for timeout.
                      </li>
                    </ul>
                  )}
                  {selectedNode.id === "node-8" && (
                    <ul className="list-disc pl-4 space-y-1.5 text-muted-foreground text-[11px]">
                      <li>
                        <strong className="text-foreground">1. Code & Script Sandbox:</strong> Runs in either <code className="text-[10px] bg-muted px-1 rounded">dify-sandbox</code> container isolation (Docker default) or ephemeral Node 24 <code className="text-[10px] bg-muted px-1 rounded">--permission</code> Pyodide WASM workers (Desktop default, zero host writes).
                      </li>
                      <li>
                        <strong className="text-foreground">2. Read-Only Data & Workspace Jails:</strong> Enforces read-only SQL extraction to Parquet cache and confines host-file I/O strictly inside <code className="text-[10px] bg-muted px-1 rounded">host.file.root</code> and <code className="text-[10px] bg-muted px-1 rounded">host.file.extra_roots</code> (<code className="text-[10px] bg-muted px-1 rounded">ro / rw</code>).
                      </li>
                      <li>
                        <strong className="text-foreground">3. Restricted Shell & SSH Environments:</strong> Local Shell runs with minimal env allowlists and secret redaction (Desktop only); SSH enforces host-key pinning and per-host identity isolation.
                      </li>
                    </ul>
                  )}
                  {selectedNode.id === "node-9" && (
                    <ul className="list-disc pl-4 space-y-1.5 text-muted-foreground text-[11px]">
                      <li>
                        <strong className="text-foreground">1. System Control Tag Stripping:</strong> Decodes encoded angle brackets and neutralizes framework tags (<code className="text-[10px] bg-muted px-1 rounded">&lt;system-reminder&gt;</code>, <code className="text-[10px] bg-muted px-1 rounded">&lt;|im_start|&gt;</code>, <code className="text-[10px] bg-muted px-1 rounded">&lt;assistant&gt;</code>) from external web and MCP tool outputs while preserving original JSON/text structure.
                      </li>
                      <li>
                        <strong className="text-foreground">2. Media Offload & Context Protection:</strong> Caches large MCP tool images in server memory and replaces oversized base64 blobs with lightweight URLs when <code className="text-[10px] bg-muted px-1 rounded">mcp.crop_image_for_llm</code> is enabled.
                      </li>
                    </ul>
                  )}
                  {selectedNode.id === "node-10" && (
                    <ul className="list-disc pl-4 space-y-2 text-muted-foreground text-[11px]">
                      <li>
                        <strong className="text-foreground">1. PII Masking (output_redaction):</strong> Sanitizes 11-digit mobile phone numbers (<code className="text-[10px] bg-muted px-1 rounded">138****5678</code>), 18-digit identity numbers, and email prefixes on both streamed SSE chunks and persisted messages. <em className="text-foreground font-semibold">Action: Redact (Masking)</em>.
                      </li>
                      <li>
                        <strong className="text-foreground">2. Secret Redaction (secret_leak):</strong> Applies <code className="text-[10px] bg-muted px-1 rounded">global</code> and <code className="text-[10px] bg-muted px-1 rounded">output</code> redact policies to prevent LLM outputs from echoing API keys (<code className="text-[10px] bg-muted px-1 rounded">sk-...</code>), cloud credentials (<code className="text-[10px] bg-muted px-1 rounded">AKIA...</code>), SSH private keys, or Bearer tokens.
                      </li>
                      <li>
                        <strong className="text-foreground">3. Policy Configuration:</strong> Controlled by this node toggle (<code className="text-[10px] bg-muted px-1 rounded">guardrail.output_redaction.enabled</code>) and <code className="text-[10px] bg-muted px-1 rounded">Output</code> / <code className="text-[10px] bg-muted px-1 rounded">Both</code> scope rules in the <em className="text-foreground font-semibold">Safety Policies</em> table on the right.
                      </li>
                    </ul>
                  )}
                  {selectedNode.id === "node-11" && (
                    <div className="space-y-1.5 text-[11px] text-muted-foreground leading-relaxed">
                      <p>
                        Audits generated model completions before streaming to users to ensure final outputs strictly adhere to safety and legal compliance:
                      </p>
                      <ul className="list-disc pl-4 space-y-1">
                        <li>
                          <strong className="text-foreground">1. Response Harm Inspection:</strong> Scans generated text for accidental toxic outputs, profanity, violent descriptions, or inappropriate content generated by LLMs.
                        </li>
                        <li>
                          <strong className="text-foreground">2. Egress Compliance Guarantee:</strong> Prevents harmful instruction leaks, hallucinated dangerous advice, or inappropriate system responses from reaching the user interface.
                        </li>
                      </ul>
                    </div>
                  )}
                </div>
              </div>
            </div>
          ); })()}
        </SheetContent>
      </Sheet>
    </div>
  );
}

function NodeCard({ node, onClick }: { node: PipelineNode; onClick: () => void }) {
  const Icon = !node.isBoundary && !node.isInvariant
    ? node.enabled
      ? ShieldCheck
      : ShieldX
    : node.icon;
  return (
    <button
      onClick={node.isBoundary ? undefined : onClick}
      disabled={node.isBoundary}
      className={cn(
        "group relative flex flex-1 flex-col justify-between rounded-lg border p-2 text-left transition-all min-w-0",
        node.isBoundary
          ? "border-border bg-muted/40 text-muted-foreground cursor-default opacity-90"
          : "hover:scale-[1.02] hover:shadow-xs cursor-pointer",
        !node.isBoundary &&
          (node.isInvariant
            ? "border-amber-500/30 bg-amber-500/5 hover:border-amber-500/60"
            : node.enabled
            ? "border-emerald-500/30 bg-emerald-500/5 hover:border-emerald-500/60"
            : "border-muted bg-muted/20 opacity-60 hover:opacity-100"),
      )}
    >
      <div className="flex items-center justify-between gap-1 w-full min-w-0">
        <div className="flex items-center gap-1 min-w-0">
          <Icon
            className={cn(
              "h-3 w-3 flex-shrink-0",
              node.isBoundary
                ? "text-muted-foreground"
                : node.isInvariant
                ? "text-amber-500"
                : node.enabled
                ? "text-emerald-500"
                : "text-muted-foreground",
            )}
          />
          <span className="text-[11px] font-semibold truncate text-foreground">{node.shortName}</span>
        </div>
        <span
          className={cn(
            "h-1.5 w-1.5 rounded-full flex-shrink-0",
            node.isBoundary
              ? "bg-muted-foreground/60"
              : node.isInvariant
              ? "bg-amber-500"
              : node.enabled
              ? "bg-emerald-500"
              : "bg-muted-foreground",
          )}
        />
      </div>

      <div className="mt-1.5 flex items-center justify-between text-[10px] text-muted-foreground min-w-0">
        <span className="truncate max-w-[75px]">{node.stage}</span>
        {node.interceptionCount > 0 && (
          <Badge variant="destructive" className="h-3.5 px-1 text-[9px] font-mono shrink-0">
            {node.interceptionCount}
          </Badge>
        )}
      </div>
    </button>
  );
}
