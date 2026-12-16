import type { ProjectBrainDO } from "./brain-do.js";

export interface Env {
  PROJECT_BRAIN: DurableObjectNamespace<ProjectBrainDO>;
  AI?: Ai;
  MEMORY_INDEX?: VectorizeIndex;
  ARTIFACTS_BUCKET?: R2Bucket;
  ASSETS?: Fetcher;
  BRAIN_API_KEY?: string;
  DASHBOARD_TOKEN?: string;
  WAKE_WEBHOOK_SECRET?: string;
  /** Comma separated hosts wake webhooks may be sent to (`hooks.example.com`, `*.example.com`). Empty = webhooks off. */
  WAKE_WEBHOOK_ALLOWED_HOSTS?: string;
  CLAUDE_ROUTINE_TOKEN?: string;
  [key: string]: unknown;
}
