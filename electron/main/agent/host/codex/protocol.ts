/**
 * The subset of `codex app-server` protocol types this adapter uses, trimmed by
 * hand from `codex app-server generate-ts` of {@link CODEX_MIN_VERSION}
 * (only the fields read here). Regenerate when the minimum version moves.
 */
export const CODEX_MIN_VERSION = '0.173.0';

export type RequestId = string | number;

export interface RpcMessage {
  id?: RequestId;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string };
}

export type ThreadItem = { id: string } & (
  | { type: 'hookPrompt' | 'functionCallOutput' | 'plan' | 'contextCompaction' }
  | { type: 'userMessage'; content?: Array<{ type: string; text?: string; url?: string }> }
  | { type: 'agentMessage'; text: string }
  | { type: 'reasoning'; summary?: string[]; content?: string[] }
  | {
      type: 'commandExecution';
      command: string;
      cwd: string;
      status: string;
      aggregatedOutput: string | null;
      exitCode: number | null;
      durationMs: number | null;
      /** `userShell`: the user's own command (`thread/shellCommand`); `agent` and the unified-exec kinds: the model's. */
      source?: string;
      /** The command as given, before codex wrapped it in the shell (`/bin/zsh -lc "..."`). */
      commandActions?: Array<{ type: string; command?: string }>;
    }
  | { type: 'fileChange'; changes: FileUpdateChange[]; status: string }
  | {
      type: 'mcpToolCall';
      server: string;
      tool: string;
      status: string;
      arguments: unknown;
      result: { content?: unknown } | null;
      error: { message?: string } | null;
    }
  | { type: 'dynamicToolCall'; tool: string; arguments: unknown; status: string; success: boolean | null }
  | {
      type: 'collabAgentToolCall';
      tool: string;
      status: string;
      receiverThreadIds: string[];
      prompt: string | null;
      model: string | null;
      /** Last known state of the agents the call names, by thread id. */
      agentsStates?: Record<string, { status: string } | undefined>;
    }
  | { type: 'subAgentActivity'; kind: unknown; agentThreadId: string; agentPath: string; model?: string | null }
  | { type: 'webSearch'; query?: string }
  /** A review (`review/start`) began: `review` names what is reviewed (codex's own words, e.g. "current changes"). */
  | { type: 'enteredReviewMode'; review: string }
  /** A review ended: `review` is codex's rendered findings. */
  | { type: 'exitedReviewMode'; review: string }
);

export interface FileUpdateChange {
  path: string;
  diff: string;
  kind?: { type: string };
}

export interface SandboxPolicy {
  type?: string;
  writableRoots?: string[];
  /** A boolean, or `restricted`/`enabled` for an external sandbox. */
  networkAccess?: boolean | string;
  excludeTmpdirEnvVar?: boolean;
  excludeSlashTmp?: boolean;
}

/** A stored thread as `thread/list` and `thread/read` return it. */
export interface StoredThread {
  id: string;
  preview?: string;
  name?: string | null;
  /** Seconds since epoch. */
  updatedAt?: number;
  gitInfo?: { branch?: string | null } | null;
  turns?: Array<{ id?: string; items?: ThreadItem[] }>;
}

export interface ThreadListResponse {
  data: StoredThread[];
}

/** One page of `thread/items/list`. */
export interface ThreadItemsResponse {
  data: Array<{ item: ThreadItem; turnId: string }>;
  nextCursor?: string | null;
}

export interface ThreadReadResponse {
  thread: StoredThread;
}

export interface ThreadSessionResponse {
  thread: { id: string };
  model?: string;
  instructionSources?: string[];
  approvalPolicy?: unknown;
  approvalsReviewer?: string;
  cwd?: string;
  sandbox?: SandboxPolicy;
  disabledPluginIds?: string[];
  /** What the thread uses for reasoning effort and service tier; null or absent when it does not say. */
  reasoningEffort?: string | null;
  serviceTier?: string | null;
}

export interface ConfigReadResponse {
  config?: {
    projects?: Record<string, { trust_level?: string } | undefined> | null;
    mcp_servers?: Record<string, { enabled?: boolean } | undefined> | null;
    model_reasoning_effort?: string | null;
    model_reasoning_summary?: string | null;
    service_tier?: string | null;
  };
  layers?: Array<{
    name: { type: string };
    disabledReason: string | null;
    config?: { projects?: Record<string, unknown> | null } | null;
  }> | null;
}

export interface McpServerStatus {
  name: string;
  runtimeStatus: unknown;
  pluginId: string | null;
  authStatus?: string;
  toolsError?: string | null;
}

export interface SkillMetadata {
  name: string;
  description: string;
  shortDescription?: string;
  path: string;
  scope: string;
  enabled: boolean;
  pluginId: string | null;
}

export interface UserInputQuestion {
  id: string;
  header: string;
  question: string;
  isOther: boolean;
  isSecret: boolean;
  options: Array<{ label: string; description: string }> | null;
}
