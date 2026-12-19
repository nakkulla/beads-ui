export interface ReviewSelection {
  version: 1;
  gate: 'spec' | 'plan' | 'implementation';
  anchor: string;
  round: number;
  runtime: string;
  model_token: string;
  model_id: string;
  effort: string;
  sources: { model: string; effort: string; speed: string };
  model_source: string;
  effort_source: string;
  excluded_runtimes: string[];
  exhausted_runtimes: string[];
  quota: 'available' | 'unknown' | 'not_checked';
  risk: string[];
  verdict: 'APPROVE' | 'REVISE' | null;
  reviewer: string | null;
}
