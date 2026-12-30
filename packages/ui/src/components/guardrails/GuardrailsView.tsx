import { useCallback, useEffect, useState } from "react";
import { RefreshCw, ShieldCheck } from "lucide-react";
import type { GuardrailsConfig, SecurityCheckpointId } from "@nango/shared";
import {
  api,
  type SecurityAuditEventDto,
  type SecurityGuardrailsDto,
  type SecurityMapDto,
  type SecurityMapNodeDto,
} from "../../lib/api";
import { useWorkbenchStore } from "../../store/workbench";
import { AuditTab } from "./AuditTab";
import { NodeDrawer } from "./NodeDrawer";
import { StageMap } from "./StageMap";

type TabId = "map" | "audit";

function rangeToSinceIso(range: "24h" | "7d" | "all"): string | undefined {
  if (range === "all") return undefined;
  const ms = range === "24h" ? 24 * 60 * 60 * 1000 : 7 * 24 * 60 * 60 * 1000;
  return new Date(Date.now() - ms).toISOString();
}

export function GuardrailsView() {
  const setSection = useWorkbenchStore((s) => s.setSection);

  const [tab, setTab] = useState<TabId>("map");
  const [mapData, setMapData] = useState<SecurityMapDto | null>(null);
  const [guardrailsData, setGuardrailsData] = useState<SecurityGuardrailsDto | null>(null);
  const [savingGuardrails, setSavingGuardrails] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [loadingMap, setLoadingMap] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedNodeId, setSelectedNodeId] = useState<SecurityCheckpointId | null>(null);

  const [auditEvents, setAuditEvents] = useState<SecurityAuditEventDto[]>([]);
  const [loadingAudit, setLoadingAudit] = useState(false);
  const [nodeFilter, setNodeFilter] = useState<SecurityCheckpointId | "">("");
  const [actionFilter, setActionFilter] = useState("");
  const [rangeFilter, setRangeFilter] = useState<"24h" | "7d" | "all">("24h");

  const loadMap = useCallback(async () => {
    setLoadingMap(true);
    setError(null);
    try {
      const [mapRes, cfgRes] = await Promise.all([
        api.getSecurityMap(),
        api.getSecurityGuardrails(),
      ]);
      setMapData(mapRes);
      setGuardrailsData(cfgRes);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingMap(false);
    }
  }, []);

  const handleSaveGuardrails = useCallback(
    async (next: GuardrailsConfig) => {
      setSavingGuardrails(true);
      setSaveError(null);
      try {
        const saved = await api.saveSecurityGuardrails(next, guardrailsData?.version);
        setGuardrailsData((prev) =>
          prev ? { ...prev, guardrails: saved.guardrails, version: saved.version } : prev,
        );
        const mapRes = await api.getSecurityMap();
        setMapData(mapRes);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setSaveError(msg);
        throw err;
      } finally {
        setSavingGuardrails(false);
      }
    },
    [guardrailsData],
  );

  const loadAudit = useCallback(async () => {
    setLoadingAudit(true);
    try {
      const res = await api.listSecurityAudit({
        nodeId: nodeFilter || undefined,
        action: actionFilter || undefined,
        since: rangeToSinceIso(rangeFilter),
        limit: 100,
      });
      setAuditEvents(res.events);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingAudit(false);
    }
  }, [nodeFilter, actionFilter, rangeFilter]);

  useEffect(() => {
    let active = true;
    Promise.all([api.getSecurityMap(), api.getSecurityGuardrails()])
      .then(([mapRes, cfgRes]) => {
        if (active) {
          setMapData(mapRes);
          setGuardrailsData(cfgRes);
          setError(null);
          setLoadingMap(false);
        }
      })
      .catch((err) => {
        if (active) {
          setError(err instanceof Error ? err.message : String(err));
          setLoadingMap(false);
        }
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (tab !== "audit") return;
    let active = true;
    api
      .listSecurityAudit({
        nodeId: nodeFilter || undefined,
        action: actionFilter || undefined,
        since: rangeToSinceIso(rangeFilter),
        limit: 100,
      })
      .then((res) => {
        if (active) {
          setAuditEvents(res.events);
          setLoadingAudit(false);
        }
      })
      .catch((err) => {
        if (active) {
          setError(err instanceof Error ? err.message : String(err));
          setLoadingAudit(false);
        }
      });
    return () => {
      active = false;
    };
  }, [tab, nodeFilter, actionFilter, rangeFilter]);

  const selectedNode: SecurityMapNodeDto | null =
    mapData?.nodes.find((n) => n.id === selectedNodeId) ?? null;

  const openNodeAudit = (nodeId: SecurityCheckpointId) => {
    setNodeFilter(nodeId);
    setSelectedNodeId(null);
    setTab("audit");
  };

  return (
    <main className="flex flex-1 flex-col overflow-hidden bg-background">
      {/* Header */}
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-6 py-3.5">
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-2">
            <ShieldCheck className="h-5 w-5 text-primary" />
            <h1 className="text-base font-semibold text-foreground">Guardrails</h1>
          </div>

          {mapData && (
            <span className="text-xs text-muted-foreground">
              {mapData.totals.total} checkpoints · {mapData.totals.alwaysOn} always-on ·{" "}
              {mapData.totals.configurable} configurable · {mapData.totals.platform} platform
            </span>
          )}

          <div className="flex items-center rounded-md border border-border bg-muted/40 p-0.5 text-xs">
            <button
              type="button"
              onClick={() => setTab("map")}
              className={`rounded px-3 py-1 font-medium transition ${
                tab === "map"
                  ? "bg-background text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              Map
            </button>
            <button
              type="button"
              onClick={() => setTab("audit")}
              className={`rounded px-3 py-1 font-medium transition ${
                tab === "audit"
                  ? "bg-background text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              Audit
            </button>
          </div>
        </div>

        <div className="flex items-center gap-2">
          {mapData?.readOnly && (
            <span className="rounded-md border border-border bg-muted/40 px-2.5 py-1 text-[11px] text-muted-foreground">
              Read-only · Audit shows your own sessions
            </span>
          )}
          <button
            type="button"
            onClick={() => {
              void loadMap();
              if (tab === "audit") void loadAudit();
            }}
            disabled={loadingMap}
            className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border px-2.5 text-xs hover:bg-accent disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loadingMap ? "animate-spin" : ""}`} />
            Refresh
          </button>
        </div>
      </header>

      {error && (
        <div className="mx-6 mt-3 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {error}
        </div>
      )}

      {/* Body */}
      <div className="flex flex-1 overflow-hidden">
        {tab === "map" ? (
          <>
            <div className="flex-1 overflow-y-auto p-6">
              {loadingMap && !mapData ? (
                <p className="text-xs text-muted-foreground">Loading security map...</p>
              ) : mapData ? (
                <StageMap
                  nodes={mapData.nodes}
                  selectedNodeId={selectedNodeId}
                  onSelectNode={(n) => setSelectedNodeId(n.id)}
                  onOpenNodeAudit={openNodeAudit}
                />
              ) : null}
            </div>
            <NodeDrawer
              node={selectedNode}
              guardrailsConfig={guardrailsData?.guardrails ?? null}
              presets={guardrailsData?.presets ?? []}
              readOnly={mapData?.readOnly ?? true}
              savingGuardrails={savingGuardrails}
              saveError={saveError}
              onSaveGuardrails={handleSaveGuardrails}
              onClose={() => {
                setSelectedNodeId(null);
                setSaveError(null);
              }}
              onOpenSettings={() => setSection("settings")}
              onViewAllAudit={openNodeAudit}
            />
          </>
        ) : (
          <div className="flex flex-1 overflow-hidden p-6">
            <AuditTab
              nodes={mapData?.nodes ?? []}
              events={auditEvents}
              loading={loadingAudit}
              nodeFilter={nodeFilter}
              actionFilter={actionFilter}
              rangeFilter={rangeFilter}
              onNodeFilterChange={setNodeFilter}
              onActionFilterChange={setActionFilter}
              onRangeFilterChange={setRangeFilter}
              onRefresh={() => void loadAudit()}
            />
          </div>
        )}
      </div>
    </main>
  );
}
