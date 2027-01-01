// Interactive 16:9 slide deck viewer shared by Canvas and Artifact snapshot mode.
import { useEffect, useState } from "react";
import type { OutcomeRendererSurface, SlideItem, SlidesBlockPayload } from "@nango/shared";
import { ChevronLeft, ChevronRight, Maximize2, MessageSquareText, X } from "lucide-react";
import { cn } from "../../lib/cn";
import { MessageResponse } from "../ai-elements/message";
import { CodeView } from "./CodeView";

export interface SlidesViewProps {
  payload: SlidesBlockPayload;
  surface: OutcomeRendererSurface;
}

function SlideStage({ slide, fullscreen }: { slide: SlideItem; fullscreen: boolean }) {
  const isTitle = slide.layout === "title";
  return (
    <div
      className={cn(
        "flex aspect-video w-full flex-col justify-between overflow-hidden rounded-lg border border-border bg-gradient-to-br from-card to-muted/40 p-6 shadow-sm",
        fullscreen && "max-h-[82vh] max-w-6xl p-10",
      )}
    >
      <div
        className={cn(
          "min-h-0 flex-1 overflow-auto",
          isTitle && "flex flex-col items-center justify-center text-center",
        )}
      >
        {slide.title && (
          <h3
            className={cn(
              "font-semibold tracking-tight text-foreground",
              isTitle
                ? fullscreen
                  ? "text-4xl"
                  : "text-2xl"
                : fullscreen
                  ? "text-2xl"
                  : "text-base",
            )}
          >
            {slide.title}
          </h3>
        )}
        {slide.subtitle && (
          <p className={cn("mt-1 text-muted-foreground", isTitle ? "text-sm" : "text-xs")}>
            {slide.subtitle}
          </p>
        )}

        {slide.metrics && slide.metrics.length > 0 && (
          <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3">
            {slide.metrics.map((m, idx) => (
              <div key={idx} className="rounded-lg border border-border bg-background/80 p-3">
                <div className="text-[11px] text-muted-foreground">{m.label}</div>
                <div className="mt-1 font-mono text-lg font-semibold text-foreground">
                  {m.value}
                </div>
                {m.delta && <div className="mt-0.5 text-[11px] text-indigo-500">{m.delta}</div>}
              </div>
            ))}
          </div>
        )}

        {slide.columns && slide.columns.length > 0 && (
          <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2">
            {slide.columns.map((col, idx) => (
              <div key={idx} className="rounded-lg border border-border/70 bg-background/60 p-3">
                {col.title && (
                  <div className="mb-1.5 text-xs font-semibold text-foreground">{col.title}</div>
                )}
                {col.body && <MessageResponse className="text-xs">{col.body}</MessageResponse>}
                {col.bullets && col.bullets.length > 0 && (
                  <ul className="mt-1.5 list-disc space-y-1 pl-4 text-xs text-foreground/90">
                    {col.bullets.map((b, bIdx) => (
                      <li key={bIdx}>{b}</li>
                    ))}
                  </ul>
                )}
              </div>
            ))}
          </div>
        )}

        {slide.body && (
          <div className="mt-3">
            <MessageResponse className={fullscreen ? "text-base" : "text-xs"}>
              {slide.body}
            </MessageResponse>
          </div>
        )}

        {slide.bullets && slide.bullets.length > 0 && (
          <ul
            className={cn(
              "mt-3 list-disc space-y-1.5 pl-5 text-foreground/90",
              fullscreen ? "text-base" : "text-xs",
            )}
          >
            {slide.bullets.map((b, idx) => (
              <li key={idx}>{b}</li>
            ))}
          </ul>
        )}

        {slide.code && (
          <div className="mt-3">
            <CodeView
              code={slide.code.code}
              language={slide.code.language ?? "text"}
              maxHeightClass={fullscreen ? "max-h-96" : "max-h-40"}
            />
          </div>
        )}
      </div>
    </div>
  );
}

export function SlidesView({ payload, surface }: SlidesViewProps) {
  const slides = Array.isArray(payload.doc?.slides) ? payload.doc.slides : [];
  const [index, setIndex] = useState(0);
  const [showNotes, setShowNotes] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);

  const safeIndex = Math.min(index, Math.max(0, slides.length - 1));
  const current = slides[safeIndex];

  useEffect(() => {
    if (!fullscreen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setFullscreen(false);
      else if (e.key === "ArrowLeft") setIndex((i) => Math.max(0, i - 1));
      else if (e.key === "ArrowRight") setIndex((i) => Math.min(slides.length - 1, i + 1));
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [fullscreen, slides.length]);

  if (!current) {
    return <div className="text-xs text-muted-foreground">Empty slide deck.</div>;
  }

  const controls = (
    <div className="flex items-center justify-between gap-2 text-xs">
      <div className="flex items-center gap-1">
        <button
          type="button"
          onClick={() => setIndex((i) => Math.max(0, i - 1))}
          disabled={safeIndex <= 0}
          aria-label="Previous slide"
          className="inline-flex h-6 w-6 items-center justify-center rounded border border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-35"
        >
          <ChevronLeft className="h-3.5 w-3.5" />
        </button>
        <span className="px-1.5 font-mono text-[11px] text-muted-foreground">
          {safeIndex + 1} / {slides.length}
        </span>
        <button
          type="button"
          onClick={() => setIndex((i) => Math.min(slides.length - 1, i + 1))}
          disabled={safeIndex >= slides.length - 1}
          aria-label="Next slide"
          className="inline-flex h-6 w-6 items-center justify-center rounded border border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-35"
        >
          <ChevronRight className="h-3.5 w-3.5" />
        </button>
      </div>

      <div className="flex items-center gap-1">
        {current.notes && (
          <button
            type="button"
            onClick={() => setShowNotes((v) => !v)}
            title="Speaker notes"
            className={cn(
              "inline-flex h-6 items-center gap-1 rounded border border-border px-2 text-[11px] transition",
              showNotes ? "bg-accent text-foreground" : "text-muted-foreground hover:bg-accent",
            )}
          >
            <MessageSquareText className="h-3 w-3" />
            <span>Notes</span>
          </button>
        )}
        {surface !== "maximized" && (
          <button
            type="button"
            onClick={() => setFullscreen((v) => !v)}
            title={fullscreen ? "Exit fullscreen" : "Present fullscreen"}
            aria-label={fullscreen ? "Exit fullscreen" : "Present fullscreen"}
            className="inline-flex h-6 w-6 items-center justify-center rounded border border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            {fullscreen ? <X className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
          </button>
        )}
      </div>
    </div>
  );

  return (
    <>
      <div className="space-y-2.5">
        <SlideStage slide={current} fullscreen={false} />
        {controls}
        {showNotes && current.notes && (
          <div className="rounded-md border border-border/70 bg-muted/30 p-2.5 text-xs text-muted-foreground">
            {current.notes}
          </div>
        )}
      </div>

      {fullscreen && (
        <div
          onClick={() => setFullscreen(false)}
          className="fixed inset-0 z-50 flex flex-col items-center justify-center gap-4 bg-black/85 p-6"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="flex w-full max-w-6xl flex-col gap-3"
          >
            <SlideStage slide={current} fullscreen />
            <div className="rounded-lg bg-background/95 px-3 py-2">{controls}</div>
          </div>
        </div>
      )}
    </>
  );
}
