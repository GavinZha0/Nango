// Eight first-class extension points. See docs/01-architecture/overview.md.
import type { ArtifactDetailDto, ArtifactKind, ArtifactSummaryDto } from "./artifacts.js";
import type {
  CanvasBlock,
  CanvasBlockKind,
  OutcomeRendererMode,
  OutcomeRendererSurface,
} from "./canvas.js";
import type {
  ApprovalMode,
  ApprovalModeSource,
  DeliveryMode,
  ExternalRunRef,
  InboxSource,
  InteractionKind,
  OutboxRecord,
  RunRecord,
  TaskRecord,
  TaskStrategy,
  ToolRiskLevel,
  WaitForCondition,
} from "./contracts.js";
import type { CanonicalEvent, PlanStep, RunMetrics, TokenUsage } from "./events.js";
import type { SecurityCheckpointId } from "./security-map.js";

export interface ResumedInteraction {
  id: string;
  toolCallId: string | null;
  kind: InteractionKind;
  payload: unknown;
  decision: unknown;
}

export interface RunContext {
  sessionId: string;
  userId: string;
  task: TaskRecord;
  run: RunRecord;
  agentId: string;
  workingDir: string | null;
  unattended: boolean;
  resumeFromSleep?: boolean;
  wakeEvent?: { eventType: string; source: string; payload: unknown } | null;
  resumeInteractions: ResumedInteraction[];
  primitives: KernelPrimitives;
  security: SecurityCheck;
  emit: (event: CanonicalEvent) => void;
  setExternalRef?: (ref: ExternalRunRef | null) => void;
}

export interface ExecutorCapabilities {
  streaming: boolean;
  asyncTasks: boolean;
  hitl: boolean;
  resume: boolean;
  pushNotifications?: boolean;
  extendedAgentCard?: boolean;
}

export type RunOutcome =
  | { status: "completed"; summary?: string; usage?: TokenUsage; metrics?: Partial<RunMetrics> }
  | {
      status: "failed";
      summary?: string;
      error: string;
      errorDetail?: Record<string, unknown>;
      usage?: TokenUsage;
      metrics?: Partial<RunMetrics>;
    }
  | { status: "cancelled"; error?: string; usage?: TokenUsage; metrics?: Partial<RunMetrics> }
  | { status: "suspended" }
  | { status: "interrupted" };

// 1. Executor
export interface Executor {
  readonly kind: string;
  discoverCapabilities?(): Promise<ExecutorCapabilities>;
  start(
    ctx: RunContext,
    signal: AbortSignal,
  ): AsyncIterable<CanonicalEvent> | AsyncGenerator<CanonicalEvent, RunOutcome | void>;
  cancel(runId: string, ref?: ExternalRunRef | null): Promise<void>;
}

export interface SpawnSpec {
  title: string;
  goal: string;
  agentId?: string;
  executorKind?: string;
  input?: unknown;
  strategy?: TaskStrategy;
  joinGroupId?: string;
  deliveryMode?: DeliveryMode;
  workingDir?: string | null;
  unattended?: boolean;
}

export interface AskSpec {
  kind: InteractionKind;
  title: string;
  payload: unknown;
  toolCallId?: string | null;
  expiresAt?: string | null;
}

export interface SpawnBatchOptions {
  waitForJoin?: boolean;
  label?: string;
  timeoutAt?: string;
  plan?: { steps: PlanStep[]; stepIds: string[] };
}

export interface KernelPrimitives {
  spawn(spec: SpawnSpec): Promise<TaskRecord>;
  spawnBatch(specs: SpawnSpec[], opts?: SpawnBatchOptions): Promise<TaskRecord[]>;
  join(groupId: string): Promise<{ completed: boolean; tasks: TaskRecord[] }>;
  send(targetTaskId: string, message: string): Promise<void>;
  handoff(
    targetAgentId: string,
    summary: string,
  ): Promise<{ fromAgentId: string; toAgentId: string }>;
  waitFor(condition: WaitForCondition): Promise<void>;
  updatePlan(steps: PlanStep[]): Promise<void>;
  ask(spec: AskSpec): Promise<{ interactionId: string }>;
}

export interface StrategyResult {
  status: "completed" | "waiting" | "sleeping" | "interrupted" | "failed" | "cancelled";
  summary?: string;
  error?: string;
  errorDetail?: Record<string, unknown>;
  usage?: TokenUsage;
  metrics?: Partial<RunMetrics>;
}

// 2. OrchestrationStrategy
export interface OrchestrationStrategy {
  readonly id: string;
  readonly version?: string;
  execute(ctx: RunContext, signal: AbortSignal): Promise<StrategyResult>;
}

export interface CapabilityGrant {
  agentId: string;
  userId?: string;
  allowedTools?: string[];
  deniedTools?: string[];
  allowedDirs?: string[];
  mcpServers?: string[];
  toolGroups?: string[];
  toolDiscoveryMode?: "direct" | "smart";
  skills?: string[];
  kbs?: string[];
  sshHosts?: string[];
  dataSources?: string[];
  allowWrites: boolean;
  approvalMode?: ApprovalMode;
  a2ui?: boolean;
  html?: boolean;
  slides?: boolean;
  codeflow?: boolean;
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  isWrite?: boolean;
  riskLevel?: ToolRiskLevel;
  untrustedOutput?: boolean;
  taskSupport?: "optional" | "required" | "forbidden";
}

export interface ToolExecContext {
  sessionId: string;
  userId?: string;
  taskId: string;
  runId: string;
  toolCallId?: string;
  agentId: string;
  workingDir: string | null;
  unattended: boolean;
  timeoutMs?: number;
  signal: AbortSignal;
}

export type PromptBlockSlot =
  | "instructions"
  | "memory"
  | "capabilities"
  | "delegation"
  | "user"
  | "handoff"
  | "time"
  | "workspace"
  | "compaction"
  | "outcomes";

export interface PromptBlock {
  id: string;
  slot: PromptBlockSlot;
  placement: "system" | "turn";
  title?: string;
  text: string;
  source?: string;
  requiresTools?: string[];
  requiresAllTools?: string[];
  maxChars?: number;
  overflowHint?: string;
}

// 3. ToolProvider
export interface ToolProvider {
  readonly namespace: string;
  listTools(caps: CapabilityGrant): Promise<ToolDefinition[]>;
  invoke(toolName: string, args: unknown, ctx: ToolExecContext): Promise<unknown>;
  promptBlocks?(caps: CapabilityGrant, mountedTools: ReadonlySet<string>): PromptBlock[];
  guards?(): ToolPolicyGuard[];
}

export type SecurityDecision =
  | { action: "allow" }
  | { action: "deny"; reason: string; checkpoint?: SecurityCheckpointId; guardId?: string }
  | {
      action: "require_approval";
      reason: string;
      checkpoint?: SecurityCheckpointId;
      guardId?: string;
    };

export interface ToolPolicyRequest {
  toolName: string;
  args: unknown;
  agentId: string;
  userId?: string;
  taskId?: string;
  unattended: boolean;
  workingDir: string | null;
  isWrite?: boolean;
  riskLevel?: ToolRiskLevel;
  tainted?: boolean;
  approvalMode?: ApprovalMode;
  approvalModeSource?: ApprovalModeSource;
}

export interface ToolPolicyGuard {
  readonly id: string;
  readonly stage: "hard" | "policy";
  readonly checkpoint: SecurityCheckpointId;
  evaluate(req: ToolPolicyRequest): SecurityDecision | null;
}

export interface SecurityCheck {
  evaluateToolCall(req: ToolPolicyRequest): SecurityDecision;
}

export interface NewInboxEvent {
  sessionId: string;
  source: InboxSource;
  eventType: string;
  dedupeKey: string;
  payload: unknown;
}

// 4. DeliveryChannel
export interface DeliveryChannel {
  readonly id: string;
  send(item: OutboxRecord): Promise<void>;
}

// 5. OutcomeRenderer (shared by Canvas and Artifacts)
export interface OutcomeRendererContext {
  surface: OutcomeRendererSurface;
  mode: OutcomeRendererMode;
  itemId?: string;
  title?: string;
}

export interface OutcomeRenderer<TView = unknown> {
  readonly kind: CanvasBlockKind;
  render(block: CanvasBlock, ctx: OutcomeRendererContext): TView;
}

// 6. ArtifactStorage (local-fs default; S3-compatible later)
export interface ArtifactMeta {
  id: string;
  folder: string;
  slug: string;
  title: string;
  kind: ArtifactKind;
  latestVersion: number;
  createdBy: string;
  updatedAt: string;
}

export interface ArtifactStorage {
  readonly id: string;
  list(filter?: {
    folder?: string;
    query?: string;
    kind?: ArtifactKind;
    sessionId?: string;
  }): ArtifactSummaryDto[];
  get(id: string, version?: number): ArtifactDetailDto | null;
  delete(id: string): boolean;
  reconcileIndex(): number;
}
