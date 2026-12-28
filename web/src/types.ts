export interface ProjectOverview {
  id: string;
  name: string;
  description: string;
  default_branch: string;
  created_at: string;
  updated_at: string;
  repoPath: string | null;
  counts: {
    total: number;
    active: number;
    verified: number;
    delivered: number;
  };
}

export interface AgentRow {
  id: string;
  name: string;
  provider: string;
  model: string | null;
  enabled: number;
  created_at: string;
}

export interface SessionRow {
  id: string;
  agent_id: string;
  adapter: string;
  external_ref: string | null;
  status: string;
  started_at: string;
  ended_at: string | null;
}

export interface EventRow {
  seq: number;
  task_id: string | null;
  entity_type: string;
  entity_id: string;
  event_type: string;
  actor_type: string;
  actor_id: string;
  payload_json: string;
  created_at: string;
}

export interface OverviewResponse {
  projects: ProjectOverview[];
  agents: AgentRow[];
  sessions: SessionRow[];
  recentEvents: EventRow[];
}

export interface TaskRow {
  id: string;
  project_id: string;
  title: string;
  goal: string;
  lane: "patch" | "feature";
  stage: string;
  paused: number;
  version: number;
  created_at: string;
  updated_at: string;
}

export interface ScheduleWaveTask {
  task: TaskRow;
  status: "done" | "ready" | "blocked";
  dependsOn: string[];
  unmet: string[];
}

export interface ScheduleWave {
  wave: number;
  tasks: ScheduleWaveTask[];
}

export interface AssignmentRow {
  id: string;
  task_id: string;
  role: string;
  session_id: string;
  status: string;
  lease_expires_at: string;
  assigned_at: string;
}

export interface ProjectDetailResponse {
  project: {
    id: string;
    name: string;
    description: string;
    default_branch: string;
    created_at: string;
    updated_at: string;
  };
  binding: {
    id: string;
    project_id: string;
    repo_root_path: string;
    remote_url: string | null;
    created_at: string;
  } | null;
  tasks: TaskRow[];
  waves: ScheduleWave[];
  liveAssignments: AssignmentRow[];
}

export interface ContractSummary {
  contract: {
    id: string;
    task_id: string;
    contract_version: number;
    draft_version: number;
    status: string;
    research_waiver_reason: string | null;
    sealed_at: string | null;
    updated_at: string;
  };
  requirements: Array<{
    id: string;
    req_key: string;
    title: string;
    description: string;
    required: number;
  }>;
  checks: Array<{
    id: string;
    check_key: string;
    title: string;
    argv_json: string;
    cwd_rel: string;
    timeout_sec: number;
    requirement_keys_json: string;
  }>;
}

export interface ArtifactRow {
  id: string;
  task_id: string;
  kind: string;
  summary: string;
  body_json: string;
  git_commit: string | null;
  git_tree: string | null;
  created_by_session_id: string;
  created_at: string;
}

export interface CheckRunRow {
  id: string;
  task_id: string;
  artifact_id: string;
  check_key: string;
  status: string;
  exit_code: number | null;
  duration_ms: number | null;
  evidence_sha256: string | null;
  started_at: string;
  finished_at: string | null;
}

export interface ReviewRow {
  id: string;
  task_id: string;
  artifact_id: string;
  reviewer_session_id: string;
  decision: string;
  note: string;
  created_at: string;
}

export interface FindingRow {
  id: string;
  task_id: string;
  severity: string;
  status: string;
  description: string;
  requirement_key: string | null;
  resolution: string | null;
  resolution_note: string | null;
  created_at: string;
  resolved_at: string | null;
}

export interface UnmetDependency {
  taskId: string;
  dependsOnTaskId: string;
  kind: string;
  currentStage: string;
  currentStatus: string;
}

export interface TaskDetailResponse {
  task: TaskRow;
  contract: ContractSummary | null;
  assignments: AssignmentRow[];
  artifacts: ArtifactRow[];
  checkRuns: CheckRunRow[];
  reviews: ReviewRow[];
  findings: FindingRow[];
  events: EventRow[];
  unmet: UnmetDependency[];
}

export interface EvidenceResponse {
  sha256: string;
  byteSize: number;
  truncated: boolean;
  excerpt: string;
}
