"use client";

/**
 * GuardrailDashboard — 4:6 Split-Screen Control Tower for tab=config.
 *
 * Left Column (40%): Stat Overview Bar + 13-Node Serpentine Pipeline Visualizer
 * Right Column (60%): Full-height ContentSafetyTable
 */

import { useState, useMemo } from "react";
import { ShieldCheck, ShieldAlert, Clock } from "lucide-react";
import {
  GuardrailPipelineVisualizer,
  type GuardrailRuntimeStatus,
} from "./GuardrailPipelineVisualizer";
import { ContentSafetyTable, type SafetyPolicyItem } from "./ContentSafetyTable";

interface GuardrailDashboardProps {
  configs: Record<string, string>;
  safetyPolicies: SafetyPolicyItem[];
  interceptionLogs: Array<{ stage: string; category: string; action: string; createdAt?: string }>;
  runtimeStatus?: GuardrailRuntimeStatus;
  onSavePolicy?: (policy: SafetyPolicyItem) => Promise<void>;
  onDeletePolicy?: (policyId: number) => Promise<void>;
  onToggleConfig?: (key: string, enabled: boolean) => Promise<void>;
}

const PIPELINE_CONFIGURABLE_NODES: ReadonlyArray<{ key: string; defaultEnabled: boolean }> = [
  { key: "guardrail.input_injection.enabled", defaultEnabled: true },
  { key: "guardrail.model_eval.input.enabled", defaultEnabled: false },
  { key: "guardrail.result_sanitization.enabled", defaultEnabled: true },
  { key: "guardrail.output_redaction.enabled", defaultEnabled: true },
  { key: "guardrail.model_eval.output.enabled", defaultEnabled: false },
];

// Invariant nodes (excluding boundary node-1 and node-12):
// Identity Auth, Credential Isolation, Risk Guard, HITL Approval, Sandbox & Isolation.
const PIPELINE_INVARIANT_COUNT = 5;

export function GuardrailDashboard({
  configs,
  safetyPolicies,
  interceptionLogs,
  runtimeStatus,
  onSavePolicy,
  onDeletePolicy,
  onToggleConfig,
}: GuardrailDashboardProps) {
  const pipelineTotal = PIPELINE_INVARIANT_COUNT + PIPELINE_CONFIGURABLE_NODES.length;
  const activeConfigurableCount = PIPELINE_CONFIGURABLE_NODES.filter(({ key, defaultEnabled }) => {
    const val = configs[key];
    return val === undefined ? defaultEnabled : val === "true";
  }).length;
  const pipelineActiveCount = PIPELINE_INVARIANT_COUNT + activeConfigurableCount;

  const [now] = useState(() => Date.now());
  const count24h = useMemo(() => {
    const twentyFourHoursAgo = now - 24 * 60 * 60 * 1000;
    return interceptionLogs.filter((log) => {
      if (!log.createdAt) return false;
      const logTime = new Date(log.createdAt).getTime();
      return !isNaN(logTime) && logTime >= twentyFourHoursAgo;
    }).length;
  }, [interceptionLogs, now]);

  return (
    <div className="flex h-full w-full overflow-hidden">
      {/* LEFT COLUMN (40% width) */}
      <div className="flex w-[40%] flex-col gap-3 overflow-hidden pr-3.5 border-r border-border">
        <div className="flex items-center justify-between rounded-md border bg-card/40 px-2.5 py-1.5 text-xs shadow-xs shrink-0 gap-1 font-sans">
          <div className="flex items-center gap-1">
            <ShieldCheck className="h-3.5 w-3.5 text-primary shrink-0" />
            <span className="text-muted-foreground font-medium text-[11px]">Level:</span>
            <span className="font-bold text-foreground text-[11px]">HIGH</span>
          </div>

          <div className="h-3 w-px bg-border shrink-0" />

          <div className="flex items-center gap-1">
            <ShieldAlert className="h-3.5 w-3.5 text-primary shrink-0" />
            <span className="text-muted-foreground font-medium text-[11px]">Active:</span>
            <span className="font-bold text-foreground text-[11px] font-mono">
              {pipelineActiveCount}/{pipelineTotal}
            </span>
          </div>

          <div className="h-3 w-px bg-border shrink-0" />

          <div className="flex items-center gap-1">
            <Clock className="h-3.5 w-3.5 text-primary shrink-0" />
            <span className="text-muted-foreground font-medium text-[11px]">24h:</span>
            <span className="font-bold text-foreground text-[11px]">{count24h}</span>
          </div>
        </div>

        <div className="flex-1 min-h-0">
          <GuardrailPipelineVisualizer
            configs={configs}
            interceptionLogs={interceptionLogs}
            safetyPolicies={safetyPolicies}
            runtimeStatus={runtimeStatus}
            onSavePolicy={onSavePolicy}
            onToggleConfig={onToggleConfig}
          />
        </div>
      </div>

      {/* RIGHT COLUMN (60% width) — Content Safety Policies */}
      <div className="flex flex-1 flex-col overflow-hidden pl-3.5">
        <ContentSafetyTable
          policies={safetyPolicies}
          onSavePolicy={onSavePolicy}
          onDeletePolicy={onDeletePolicy}
        />
      </div>
    </div>
  );
}
