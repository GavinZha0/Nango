import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { ArrowDown } from "lucide-react";
import { cn } from "../../lib/cn";

interface ConversationContextValue {
  scrollRef: React.RefObject<HTMLDivElement | null>;
  isAtBottom: boolean;
  scrollToBottom: (behavior?: ScrollBehavior) => void;
}

const ConversationContext = createContext<ConversationContextValue | null>(null);

function useConversation() {
  const ctx = useContext(ConversationContext);
  if (!ctx) throw new Error("Conversation sub-components must be used inside <Conversation>");
  return ctx;
}

export function Conversation({ className, children, ...props }: ComponentProps<"div">) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [isAtBottom, setIsAtBottom] = useState(true);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = "smooth") => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior });
  }, []);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    setIsAtBottom(distance < 48);
  }, []);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.addEventListener("scroll", handleScroll, { passive: true });
    return () => el.removeEventListener("scroll", handleScroll);
  }, [handleScroll]);

  return (
    <ConversationContext.Provider value={{ scrollRef, isAtBottom, scrollToBottom }}>
      <div className={cn("relative flex flex-1 flex-col overflow-hidden", className)} {...props}>
        {children}
      </div>
    </ConversationContext.Provider>
  );
}

export function ConversationContent({
  className,
  children,
  autoScrollKey,
  ...props
}: ComponentProps<"div"> & { autoScrollKey?: number }) {
  const { scrollRef, isAtBottom, scrollToBottom } = useConversation();

  useEffect(() => {
    if (isAtBottom && autoScrollKey !== undefined) {
      scrollToBottom("auto");
    }
  }, [autoScrollKey, isAtBottom, scrollToBottom]);

  return (
    <div
      ref={scrollRef}
      className={cn("flex-1 space-y-4 overflow-y-auto px-3.5 py-4", className)}
      {...props}
    >
      {children}
    </div>
  );
}

export function ConversationEmptyState({
  icon,
  title,
  description,
  className,
}: {
  icon?: ReactNode;
  title: string;
  description?: string;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "flex flex-1 flex-col items-center justify-center p-6 text-center text-xs text-muted-foreground",
        className,
      )}
    >
      {icon && <div className="mb-3">{icon}</div>}
      <p className="text-sm font-medium text-foreground">{title}</p>
      {description && <p className="mt-1 max-w-xs text-[11px] leading-relaxed">{description}</p>}
    </div>
  );
}

export function ConversationScrollButton({ className }: { className?: string }) {
  const { isAtBottom, scrollToBottom } = useConversation();
  if (isAtBottom) return null;
  return (
    <button
      type="button"
      onClick={() => scrollToBottom("smooth")}
      aria-label="Scroll to bottom"
      className={cn(
        "absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full border border-border bg-card p-1.5 text-muted-foreground shadow-md transition hover:bg-accent hover:text-foreground",
        className,
      )}
    >
      <ArrowDown className="h-3.5 w-3.5" />
    </button>
  );
}
