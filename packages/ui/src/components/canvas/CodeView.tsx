import { cn } from "../../lib/cn";

export interface CodeViewProps {
  code: string;
  maxHeightClass?: string;
  className?: string;
}

export function CodeView({ code, maxHeightClass = "max-h-96", className }: CodeViewProps) {
  const lines = code.split("\n");

  return (
    <div
      className={cn(
        "flex flex-col overflow-hidden rounded-lg border border-border bg-background",
        className,
      )}
    >
      <div
        className={cn(
          "min-h-0 flex-1 overflow-auto bg-background/80 p-2.5 font-mono text-xs leading-relaxed",
          maxHeightClass,
        )}
      >
        <table className="w-full border-collapse">
          <tbody>
            {lines.map((line, idx) => (
              <tr key={idx}>
                <td className="w-8 select-none pr-3 text-right align-top text-[11px] text-muted-foreground/50">
                  {idx + 1}
                </td>
                <td className="whitespace-pre text-foreground">{line || " "}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
