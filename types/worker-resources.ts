export interface ResourceUsage {
  cpu: number | null;
  rss: number | null;
}

export interface ResourceWait {
  wait_started_ms: number;
  wait_deadline_ms: number;
  next_check_ms: number;
  wait_reason: 'cpu_delay' | 'critical_memory' | 'sampling';
}

export interface HistoryDay {
  day: string;
  wait_count: number;
  pressure_wait_ms: number;
  capacity_wait_ms: number;
  repeat_ms: number;
  failure_then_success: number;
  unknown_pressure: number;
  outcomes: Record<string, number>;
  misses: Record<string, number>;
}

export interface HistorySummary {
  warnings: number;
  days: HistoryDay[];
}

export interface VerificationResource {
  at_ms?: number;
  state: 'waiting' | 'running';
  kind: 'install' | 'test' | 'build' | 'typecheck';
  reason:
    | 'capacity'
    | 'repo_limit'
    | 'repo_operation'
    | 'reserved'
    | 'unknown'
    | null;
  effective_scope?: 'full' | 'short';
  origin?: 'repo-ops' | 'issue' | 'direct';
  pending?: number;
  running?: number;
  initial_granted?: number;
  current_granted?: number;
  peak_granted?: number;
  issue_granted?: number;
  diagnostic_gap?: boolean;
  parallelism_known?: boolean;
  since_ms: number;
  next_check_ms: number | null;
  wait_kind?: 'resource_wait';
  wait_started_ms?: number;
  wait_deadline_ms?: number;
  wait_reason?: ResourceWait['wait_reason'];
  /** When the wait for a seat ends without one. Each field is absent if unknown. */
  seat_deadline_ms?: number;
  /** The runner's own resubmissions after that end, and when the last one was. */
  seat_resubmits_used?: number;
  seat_resubmitted_ms?: number;
  /** When a long wait first raised this ordinary check to the rank of Worker checks. */
  promoted_ms?: number;
  requested: number;
  granted: number | null;
}

export interface IssueResource extends ResourceUsage {
  valid: boolean;
  history: { at_ms: number; cpu: number | null }[];
  verification?: VerificationResource;
  run_indexes?: number[];
  queue_check?: QueueCheck;
}

export interface QueueCheck {
  kind: VerificationResource['kind'];
  phase: 'turn' | 'waiting' | 'running' | 'return' | 'push' | 'checking';
  since_ms: number;
  at_ms: number;
  ahead?: number | null;
  granted?: number | null;
  reused?: boolean;
  handed_off?: boolean;
  run_index?: number;
  base_changed?: boolean;
}

export interface RunIssue {
  id: string;
  source: 'record' | 'folder';
}

export interface MachineResources {
  verification_runs?: (VerificationResource & {
    workspace: string;
    at_ms: number;
    /** Display only. Null is a direct run without an issue, absent is unknown. */
    issue?: RunIssue | null;
  })[];
  limits?: Record<string, number>;
  history_summary?: HistorySummary;
  idle?: boolean;
  memory_used: number | null;
  memory_pressure: 'normal' | 'warning' | 'critical' | null;
  at_ms: number;
  cores: number;
  bytes: number;
  idle_pct: number | null;
  issues: ResourceUsage;
  shared: ResourceUsage;
  granted: number | null;
  target: number | null;
  recommended: number | null;
  reason: string | null;
  mode: 'observe' | 'fixed' | 'auto';
}

export interface WorkerResources extends MachineResources {
  rows: Record<string, IssueResource>;
}

export interface CardResource extends IssueResource {
  other_runs?: VerificationResource[];
  history_summary?: HistorySummary;
  deploy_pressure?: ResourceWait;
  at_ms: number;
  cores: number;
  bytes: number;
  wait?: string;
}
