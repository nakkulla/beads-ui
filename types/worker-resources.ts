export interface ResourceUsage {
  cpu: number | null;
  rss: number | null;
}

export interface VerificationResource {
  state: 'waiting' | 'running';
  kind: 'install' | 'test' | 'build' | 'typecheck';
  reason: 'capacity' | 'repo_limit' | 'reserved' | 'unknown' | null;
  since_ms: number;
  next_check_ms: number | null;
  requested: number;
  granted: number | null;
}

export interface IssueResource extends ResourceUsage {
  valid: boolean;
  history: { at_ms: number; cpu: number | null }[];
  verification?: VerificationResource;
}

export interface MachineResources {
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
  at_ms: number;
  cores: number;
  bytes: number;
  wait?: string;
}
