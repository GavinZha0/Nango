import { useEffect, useState } from "react";
import type { SharedArtifactDto } from "@nango/shared";
import { Link2Off, Moon, Sun } from "lucide-react";
import { api } from "../../lib/api";
import { useWorkbenchStore } from "../../store/workbench";
import { BlockList } from "../canvas/BlockList";

export function SharedArtifactView({ token }: { token: string }) {
  const { theme, toggleTheme } = useWorkbenchStore();
  const [data, setData] = useState<SharedArtifactDto | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    void api
      .getSharedArtifact(token)
      .then((res) => {
        if (active) setData(res);
      })
      .catch(() => {
        if (active) setData(null);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [token]);

  if (loading) {
    return (
      <div className="flex h-screen items-center justify-center bg-background text-xs text-muted-foreground">
        Loading shared artifact…
      </div>
    );
  }

  if (!data) {
    return (
      <div className="flex h-screen flex-col items-center justify-center gap-2.5 bg-background p-8 text-center">
        <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-muted text-muted-foreground">
          <Link2Off className="h-5 w-5" />
        </div>
        <h1 className="text-sm font-semibold text-foreground">Share link invalid or expired</h1>
        <p className="max-w-sm text-xs text-muted-foreground">
          This read-only link has expired, been revoked, or does not exist.
        </p>
      </div>
    );
  }

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-background text-foreground">
      <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-border px-4">
        <div className="flex min-w-0 items-center gap-2.5">
          <img src="/logo.png" alt="Nango" className="h-6 w-6 rounded-full ring-1 ring-border" />
          <h1 className="truncate text-sm font-semibold">{data.title}</h1>
          <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
            v{data.version}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <span className="hidden text-[11px] text-muted-foreground sm:inline">
            Expires {new Date(data.expiresAt).toLocaleString()}
          </span>
          <button
            type="button"
            onClick={toggleTheme}
            title="Theme"
            className="rounded-md p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            {theme === "dark" ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
          </button>
        </div>
      </header>

      <main className="min-h-0 flex-1 overflow-auto p-4 md:p-6">
        <div className="mx-auto max-w-5xl">
          <BlockList blocks={data.blocks} surface="viewer" mode="snapshot" title={data.title} />
        </div>
      </main>
    </div>
  );
}
