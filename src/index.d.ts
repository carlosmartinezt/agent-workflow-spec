export type StepStatus = "pass" | "fail" | "needs_input" | "noop";
export type RunTrigger = "manual" | "schedule" | "event";

export interface EscalationTarget {
  channel: string;
  to?: string | string[];
  [key: string]: unknown;
}

export type EscalationConfig =
  | string
  | EscalationTarget
  | {
      manual?: string | EscalationTarget;
      schedule?: string | EscalationTarget;
      /** @deprecated Use `schedule`. */
      scheduled?: string | EscalationTarget;
      event?: string | EscalationTarget;
      default?: string | EscalationTarget;
    };

export interface Envelope<T = Record<string, unknown>> {
  step: string;
  status: StepStatus;
  summary: string;
  data: T;
  evidence: string[];
  nextAction?: string;
  timestamp: string;
}

export interface GateCheck {
  name: string;
  passed: boolean;
  detail: string;
}

export interface GateResult {
  passed: boolean;
  checks: GateCheck[];
}

export interface TraceStoreConfig {
  type?: "sqlite" | "none";
  path?: string;
}

/** Remote trace export target. The bearer token is read from the env var named by tokenEnv, never from config. */
export interface TraceWebhookConfig {
  url: string;
  /** Env var holding the bearer token. Default: AGENT_WORKFLOW_TRACE_WEBHOOK_TOKEN. */
  tokenEnv?: string;
  timeoutMs?: number;
}

export interface PushTraceOptions {
  url?: string;
  project?: string;
  token?: string;
  timeoutMs?: number;
  silent?: boolean;
}

export interface PushTraceResult {
  pushed: boolean;
  skipped?: boolean;
  reason?: string;
  status?: number | null;
  runId?: string;
  error?: string;
}

/** Portable trace document (trace.schema.json). Field names match the trace store. */
export interface TraceDocument {
  trace_version: "0.1";
  project: string | null;
  run: {
    run_id: string;
    workflow: string;
    status: string;
    dry_run: boolean;
    trigger: "manual" | "schedule" | "event" | "scheduled";
    runner: string | null;
    git_sha: string | null;
    started_at: string;
    updated_at: string;
    ended_at: string | null;
    duration_ms: number | null;
    error: string | null;
  };
  step_attempts: Array<{
    step_id: string;
    kind: "code" | "llm";
    attempt: number;
    status: string;
    started_at: string;
    ended_at: string | null;
    duration_ms: number | null;
    summary: string | null;
    artifact_path: string | null;
    model: string | null;
    input_chars: number | null;
    output_chars: number | null;
    estimated_tokens: number | null;
    input_tokens: number | null;
    output_tokens: number | null;
    cost_usd: number | null;
  }>;
  events: Array<{
    step_id: string | null;
    event_type: string;
    timestamp: string;
    detail: unknown;
  }>;
}

export interface TriggerDef {
  type: "manual" | "schedule" | "event";
  cron?: string;
  timezone?: string;
  source?: string;
  mode?: "push" | "poll";
  [key: string]: unknown;
}

export interface StepUsage {
  model?: string | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  costUsd?: number | null;
}

export interface WorkflowConfig {
  project: string;
  defaultWorkflow?: string;
  workflowsDir?: string;
  runsDir?: string;
  trigger?: RunTrigger;
  inputPath?: string;
  runner?: string;
  model?: string;
  usage?: StepUsage;
  escalation?: EscalationConfig;
  traceStore?: TraceStoreConfig | string | false;
  traceWebhook?: TraceWebhookConfig | string | false;
  scope?: {
    allowed?: string[];
    protected?: string[];
  };
  [key: string]: unknown;
}

export interface HumanInput {
  step: string;
  question: string;
  answer: string;
  timestamp: string;
}

export interface StepContext {
  runId: string;
  runDir: string;
  config: WorkflowConfig;
  dryRun: boolean;
  trigger: RunTrigger;
  escalation: EscalationTarget | null;
  humanInput?: HumanInput;
  readArtifact: <T = unknown>(fileName: string) => T;
  writeArtifact: (fileName: string, data: unknown) => string;
}

export interface StepDef {
  id: string;
  description: string;
  /** Code step handler. If omitted and `prompt` is provided, the step runs as an LLM step. */
  run?: (ctx: StepContext) => Promise<Omit<Envelope, "step" | "timestamp">>;
  /** Markdown prompt path for LLM steps (resolved relative to the workflow folder, or repo root). */
  prompt?: string;
  /** Alias for `prompt`. */
  promptFile?: string;
  /** Optional temporary JSON artifact (in runDir) this step reads. */
  inputFile?: string;
  /** Optional list of artifacts (in runDir) this step reads. */
  inputFiles?: string[];
  /** Optional temporary JSON artifact (in runDir) this step writes. */
  outputFile?: string;
  /** Optional top-level JSON keys that must exist in outputFile for the gate to pass. */
  requiredFields?: string[];
  /** Optional declarative gate rules (supported in workflow.yaml and workflow.ts). */
  gates?: Record<string, unknown>[];
  /** Optional custom deterministic gate run after the step finishes. */
  gate?: (ctx: StepContext) => Promise<GateResult>;
  /** Optional escalation channel routing for this step. */
  escalation?: EscalationConfig;
}

export interface WorkflowDef {
  name: string;
  description: string;
  schedule?: string;
  timezone?: string;
  triggers?: TriggerDef[];
  escalation?: EscalationConfig;
  steps: StepDef[];
}

export interface RunManifest {
  runId: string;
  workflow: string;
  status: "running" | "waiting_for_llm" | "needs_input" | "done" | "failed";
  dryRun: boolean;
  trigger?: RunTrigger;
  inputArtifact?: string;
  runner?: string;
  gitSha?: string;
  startedAt: string;
  updatedAt: string;
  currentStepIndex: number;
  completedSteps: string[];
  humanInputs?: HumanInput[];
  envelopes: Record<string, Envelope>;
}

export interface TraceRun {
  runId: string;
  workflow: string;
  status: string;
  dryRun: boolean;
  trigger: RunTrigger;
  runner: string | null;
  gitSha: string | null;
  startedAt: string;
  updatedAt: string;
  endedAt: string | null;
  durationMs: number | null;
  llmAttempts: number;
  estimatedTokens: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  error: string | null;
}

export interface TraceStepAttempt {
  id: number;
  runId: string;
  stepId: string;
  kind: "code" | "llm";
  attempt: number;
  status: string;
  startedAt: string;
  endedAt: string | null;
  durationMs: number | null;
  summary: string | null;
  artifactPath: string | null;
  model: string | null;
  inputChars: number | null;
  outputChars: number | null;
  estimatedTokens: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
}

export interface TraceEvent {
  id: number;
  runId: string;
  stepId: string | null;
  eventType: string;
  timestamp: string;
  detail: unknown;
}

export interface PruneOptions {
  keepDays?: number;
  keep?: number;
  stray?: boolean;
  dryRun?: boolean;
  now?: number;
}

export interface PruneResult {
  dryRun: boolean;
  removed: string[];
  strayRemoved: string[];
  kept: string[];
  activeSkipped: string[];
}

export interface RunTrace {
  run: TraceRun;
  steps: TraceStepAttempt[];
  events: TraceEvent[];
}

export function defineWorkflow(def: WorkflowDef): WorkflowDef;
export function checkJsonFields(filePath: string, requiredFields?: string[]): GateCheck;
export function checkGitScope(allowed?: string[], protectedPaths?: string[], baseRef?: string): GateCheck;
export function checkCommand(name: string, cmd: string, args: string[], expectedExitCodes?: number[]): GateCheck;
export function combineGates(checks: GateCheck[]): GateResult;
export function evaluateDeclarativeGates(gateSpecs: Record<string, unknown>[], ctx: StepContext, step: StepDef): GateResult;
export function parseYaml(input: string): unknown;
export function loadConfig(configPath?: string): WorkflowConfig;
export function runDoctor(workflows: Record<string, WorkflowDef>, config?: WorkflowConfig): boolean;
export function startRun(wf: WorkflowDef, dryRun: boolean, config?: WorkflowConfig): RunManifest;
export function recordHumanInput(wf: WorkflowDef, runId: string, answer: string, config?: WorkflowConfig): RunManifest;
export function resolveEscalation(
  wf: WorkflowDef,
  step: StepDef | undefined,
  trigger?: RunTrigger,
  config?: WorkflowConfig,
): EscalationTarget | null;
export function advanceRun(wf: WorkflowDef, runId: string, config?: WorkflowConfig): Promise<RunManifest>;
export function verifyLlmGate(wf: WorkflowDef, stepId: string, runId: string, config?: WorkflowConfig): Promise<RunManifest>;
export function listRuns(config?: WorkflowConfig): RunManifest[];
export function pruneRuns(config?: WorkflowConfig, options?: PruneOptions): PruneResult;
export function loadWorkflows(dir?: string): Promise<Record<string, WorkflowDef>>;
export interface DueOptions {
  now?: Date | string | number;
  windowMinutes?: number;
}

export interface DueItem {
  workflow: string;
  trigger: "schedule" | "event";
  reason: string;
  cron?: string;
  timezone?: string;
  matchedAt?: string;
  source?: string;
  mode?: "poll";
}

export interface DueResult {
  now: string;
  windowMinutes: number;
  due: DueItem[];
}

export function getTraceStorePath(config?: WorkflowConfig): string | null;
export function listTraceRuns(config?: WorkflowConfig, options?: { workflow?: string; limit?: number }): TraceRun[];
export function getRunTrace(config?: WorkflowConfig, runId?: string): RunTrace | null;
export const TRACE_VERSION: "0.1";
export function exportRunTrace(config?: WorkflowConfig, runId?: string, options?: { project?: string }): TraceDocument | null;
export function resolveTraceWebhook(
  config?: WorkflowConfig,
  overrides?: PushTraceOptions,
): { url: string; tokenEnv: string; token: string | null; timeoutMs: number } | null;
export function checkTraceWebhookUrl(url: string): { ok: boolean; reason?: string };
export function pushRunTrace(config?: WorkflowConfig, runId?: string, options?: PushTraceOptions): Promise<PushTraceResult>;

/** Trace viewer store. Postgres when databaseUrl is set (requires `pg`), otherwise SQLite. */
export interface ViewerStore {
  put(doc: TraceDocument): Promise<void>;
  list(filters?: { project?: string | null; workflow?: string | null; status?: string | null; limit?: number }): Promise<TraceDocument[]>;
  projects(): Promise<string[]>;
  get(runId: string): Promise<TraceDocument | null>;
}
export function openViewerStore(options?: { databaseUrl?: string; sqlitePath?: string }): Promise<ViewerStore>;
export function createViewerServer(options: { store: ViewerStore; token?: string | null }): import("node:http").Server;
export function evaluateDueWorkflows(workflows: Record<string, WorkflowDef>, options?: DueOptions): DueResult;
export function matchesCron(cronOrExpr: string | object, date: Date, timeZone?: string): boolean;
