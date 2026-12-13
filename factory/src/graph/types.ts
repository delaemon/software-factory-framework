// Flow (graph) contract — docs/CONTRACT.md "Flow (graph) contract".
// Extension: node kind `action` names a side effect the shell provides
// (open_pr, ask, post_verdict, file_issues, run_evals, eval_proposals).

export type Outcome = 'pass' | 'fail' | 'ask' | 'budget' | 'error';
export const OUTCOMES: readonly Outcome[] = ['pass', 'fail', 'ask', 'budget', 'error'];
export type NodeKind = 'agent' | 'gates' | 'route' | 'action' | 'end';
export type Tier = 'fast' | 'quick' | 'full';

export interface FlowNode {
  kind?: NodeKind;
  role?: string;
  tier?: Tier;
  action?: string;
  /** Named inputs the shell resolves into the prompt (e.g. analysisReport). */
  inputs?: string[];
  skill?: string;
  /** Include the working-tree diff in the prompt. */
  diff?: boolean;
}

export interface FlowEdge {
  from: string; to: string;
  /** Outcome of `from` that takes this edge. Absent = `pass` only; `*` = any. */
  when?: Outcome | '*';
  /** Route instead once `to` has already run this many times. */
  maxAttempts?: number;
  /** Reason handed to the route node when maxAttempts runs out (default `attempts_exhausted:<to>`). */
  exhaustedReason?: string;
  /** Reason handed to the next node (the router's reason_in) when this edge is taken. */
  reason?: string;
}

export interface Flow {
  name: string; start: string; description?: string;
  nodes: Record<string, FlowNode>;
  edges: FlowEdge[];
}

export interface Task { id: string; title: string; body: string; issue?: number; pr?: number }

export interface GateRun {
  tier: Tier; exit: number;
  failed: string[]; didNotRun: string[];
  /** Short evidence per failed gate, fed back to the implementer on retry. */
  evidence: Record<string, string>;
  weakensGuard: boolean;
}

export interface NodeResult {
  outcome: Outcome;
  output?: unknown;
  reason?: string;
  costUsd?: number;
  /** Engine session id of an agent node, kept so a retry can resume it. */
  sessionId?: string;
}

export type RunEvent =
  | { type: 'run_start'; run_id: string; ts: string; flow: string; task: Task; engine: string; params: Record<string, string> }
  | { type: 'node_start'; run_id: string; ts: string; node: string; role: string; attempt: number; config_hash?: string }
  | { type: 'node_end'; run_id: string; ts: string; node: string; outcome: Outcome; output?: unknown; reason?: string;
      cost_usd: number; next: string | null; next_reason?: string; session_id?: string }
  | { type: 'run_end'; run_id: string; ts: string; outcome: Outcome; reason?: string; cost_usd: number };
