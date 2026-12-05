"use client";

/**
 * GuardrailsClientShell — Main single-page interactive client workspace.
 *
 * Manages URL query param `?tab=config` (default) vs `?tab=logs`,
 * direct data fetching from /api/admin/guardrails API, and PATCH updates.
 */

import { useState, useEffect, useCallback } from "react";
import { useSearchParams, useRouter, usePathname } from "next/navigation";
import { ShieldAlert, RefreshCw } from "lucide-react";
import { cn } from "@/lib/utils";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { GuardrailDashboard } from "./GuardrailDashboard";
import { InterceptionLogsTable, type InterceptionLogItem } from "./InterceptionLogsTable";
import type { SafetyPolicyItem } from "./ContentSafetyTable";
import type { GuardrailRuntimeStatus } from "./GuardrailPipelineVisualizer";

export function GuardrailsClientShell() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();

  const currentTab = searchParams.get("tab") === "logs" ? "logs" : "config";

  const [loading, setLoading] = useState(false);
  const [data, setData] = useState<{
    configs: Record<string, string>;
    safetyPolicies: SafetyPolicyItem[];
    interceptionLogs: InterceptionLogItem[];
    interceptions24h?: number | null;
    runtimeStatus?: GuardrailRuntimeStatus;
  }>({
    configs: {},
    safetyPolicies: [],
    interceptionLogs: [],
  });

  const fetchData = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/admin/guardrails");
      if (!res.ok) {
        throw new Error(`Failed to load guardrails state (${res.status})`);
      }
      const json = await res.json();
      setData({
        configs: json.configs ?? {},
        safetyPolicies: json.safetyPolicies ?? [],
        interceptionLogs: json.interceptionLogs ?? [],
        interceptions24h:
          typeof json.interceptions24h === "number" ? json.interceptions24h : null,
        runtimeStatus: json.runtimeStatus,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      toast.error(msg);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let ignore = false;
    async function load() {
      setLoading(true);
      try {
        const res = await fetch("/api/admin/guardrails");
        if (!res.ok) {
          throw new Error(`Failed to load guardrails state (${res.status})`);
        }
        const json = await res.json();
        if (!ignore) {
          setData({
            configs: json.configs ?? {},
            safetyPolicies: json.safetyPolicies ?? [],
            interceptionLogs: json.interceptionLogs ?? [],
            interceptions24h:
              typeof json.interceptions24h === "number" ? json.interceptions24h : null,
            runtimeStatus: json.runtimeStatus,
          });
        }
      } catch (err) {
        if (!ignore) {
          const msg = err instanceof Error ? err.message : String(err);
          toast.error(msg);
        }
      } finally {
        if (!ignore) {
          setLoading(false);
        }
      }
    }
    void load();
    return () => {
      ignore = true;
    };
  }, []);

  const handleTabChange = (val: string) => {
    const params = new URLSearchParams(searchParams.toString());
    if (val === "logs") {
      params.set("tab", "logs");
    } else {
      params.delete("tab");
    }
    router.push(`${pathname}?${params.toString()}`);
  };

  const handleSavePolicy = async (policy: SafetyPolicyItem) => {
    try {
      const res = await fetch("/api/admin/guardrails", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          safetyPolicy: policy,
        }),
      });
      if (!res.ok) {
        const errBody = await res.json().catch(() => null);
        const msg =
          errBody?.error?.message ??
          errBody?.message ??
          `Failed to save policy (${res.status})`;
        throw new Error(msg);
      }
      toast.success(`Saved safety policy: ${policy.displayName}`);
      await fetchData();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
      throw err;
    }
  };

  const handleDeletePolicy = async (policyId: number) => {
    try {
      const res = await fetch("/api/admin/guardrails", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          deletePolicyId: policyId,
        }),
      });
      if (!res.ok) {
        throw new Error(`Failed to delete policy (${res.status})`);
      }
      toast.success("Deleted safety policy");
      await fetchData();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const handleToggleConfig = async (key: string, enabled: boolean) => {
    try {
      const res = await fetch("/api/admin/guardrails", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          configs: [{ key, value: String(enabled) }],
        }),
      });
      if (!res.ok) {
        throw new Error(`Failed to update config (${res.status})`);
      }
      toast.success("Updated node configuration");
      await fetchData();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="flex h-[calc(100vh-3.5rem)] w-full flex-col overflow-hidden bg-background p-4 gap-3">
      {/* Integrated Top Header Bar */}
      <div
        data-testid="guardrails-header"
        className="flex items-center justify-between gap-4 border-b pb-2.5"
      >
        <div className="flex items-center gap-4">
          <div className="flex items-center gap-2">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-primary/10 text-primary">
              <ShieldAlert className="h-4.5 w-4.5" />
            </div>
            <h1 className="text-base font-bold tracking-tight text-foreground">
              Guardrails
            </h1>
          </div>

          <div className="flex items-center rounded-full border border-border bg-muted p-0.5 shadow-sm">
            <button
              onClick={() => handleTabChange("config")}
              className={cn(
                "rounded-full px-4 py-1 text-sm font-medium transition-colors",
                currentTab === "config"
                  ? "bg-background text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              Config
            </button>
            <button
              onClick={() => handleTabChange("logs")}
              className={cn(
                "rounded-full px-4 py-1 text-sm font-medium transition-colors",
                currentTab === "logs"
                  ? "bg-background text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              Audit
            </button>
          </div>
        </div>

        <div className="flex items-center gap-3">
          <Button
            variant="outline"
            size="sm"
            className="h-7.5 text-xs gap-1.5"
            onClick={() => void fetchData()}
            disabled={loading}
          >
            <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} />
            Refresh
          </Button>
        </div>
      </div>

      {/* Main Body View */}
      <div className="flex-1 overflow-hidden">
        {currentTab === "config" ? (
          <GuardrailDashboard
            configs={data.configs}
            safetyPolicies={data.safetyPolicies}
            interceptionLogs={data.interceptionLogs}
            interceptions24h={data.interceptions24h}
            runtimeStatus={data.runtimeStatus}
            onSavePolicy={handleSavePolicy}
            onDeletePolicy={handleDeletePolicy}
            onToggleConfig={handleToggleConfig}
          />
        ) : (
          <InterceptionLogsTable
            logs={data.interceptionLogs}
            onRefresh={() => void fetchData()}
          />
        )}
      </div>
    </div>
  );
}
