export interface ProjectOverview {
  id: string;
  name: string;
  slug: string;
  status: string;
  version: number;
  created_at: string;
  updated_at: string;
  repoPath: string | null;
  counts: {
    total: number;
    active: number;
    verified: number;
    delivered: number;
  };
  unreadCount: number;
  assignedSessions: number;
}

export interface AgentRow {
  id: string;
  display_name: string;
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
  created_at: string;
  last_seen_at: string;
}

export interface EventRow {
  seq: number;
  task_id: string | null;
  task_number: number | null;
  project_slug: string | null;
  actor_session_id: string;
  type: string;
  payload_json: string;
  created_at: string;
}

export interface MessageDeliveryRow {
  target_session_id: string;
  status: "pending" | "acked";
  acknowledged_at: string | null;
}

export interface MessageRow {
  id: number;
  sender_session_id: string;
  task_id: string | null;
  task_number: number | null;
  body: string;
  kind: string;
  created_at: string;
  deliveries: MessageDeliveryRow[];
}

export interface OverviewResponse {
  projects: ProjectOverview[];
  unreadTotal: number;
  agents: AgentRow[];
  sessions: SessionRow[];
  recentEvents: EventRow[];
}

export interface TaskRow {
  id: string;
  number: number;
  project_id: string;
  project_slug?: string;
  title: string;
  goal: string;
  lane: "patch" | "feature";
  stage: string;
  paused: number;
  version: number;
  created_by_session_id: string;
  created_at: string;
  updated_at: string;
  current_contract_id: string | null;
  current_plan_id: string | null;
  current_work_id: string | null;
}

export interface ScheduleWaveTask {
  task: TaskRow;
  status: "done" | "ready" | "blocked";
  dependsOn: string[];
  dependsOnNumbers: number[];
  unmet: string[];
  unmetNumbers: number[];
}

export interface ScheduleWave {
  wave: number;
  tasks: ScheduleWaveTask[];
}

export interface AssignmentRow {
  id: string;
  task_id: string;
  session_id: string;
  role: string;
  status: string;
  lease_epoch: number;
  lease_expires_at: string | null;
  created_at: string;
  updated_at: string;
}

export type RoleCategory = "lead" | "explore" | "plan" | "build" | "review";

export interface RoleQueueItem {
  taskId: string;
  taskNumber: number;
  projectId: string;
  title: string;
  stage: string;
  lane: string;
  paused: number;
  version: number;
  updatedAt: string;
  unmetCount: number;
  assignedSessionId: string | null;
  assignmentStatus: string | null;
}

export interface TaskConflictSummary {
  otherTaskId: string;
  otherNumber: number;
  files: string[];
}

export interface TaskConflictDetail extends TaskConflictSummary {
  otherTitle: string;
  otherStage: string;
}

export interface ProjectDetailResponse {
  project: {
    id: string;
    name: string;
    slug: string;
    status: string;
    version: number;
    created_at: string;
    updated_at: string;
  };
  binding: {
    id: string;
    project_id: string;
    machine_id: string;
    absolute_path: string;
    git_dir: string;
    object_format: string;
    verified_at: string;
  } | null;
  tasks: TaskRow[];
  waves: ScheduleWave[];
  conflictsByTask: Record<string, TaskConflictSummary[]>;
  liveAssignments: AssignmentRow[];
  roleQueues: Record<RoleCategory, RoleQueueItem[]>;
  messages: MessageRow[];
  events: EventRow[];
  unreadCount: number;
}

export interface ContractSummary {
  mode: "sealed" | "draft";
  contract: {
    id: string;
    task_id: string;
    revision?: number;
    draft_version?: number;
    goal: string;
    research_waived: number;
    waiver_reason: string | null;
    sealed_at?: string | null;
  };
  reqs: Array<{
    id: string;
    req_key: string;
    title: string;
    detail: string;
    mandatory: number;
  }>;
  checks: Array<{
    id: string;
    check_key: string;
    title: string;
    argv_json: string;
    cwd_rel: string;
    timeout_sec: number;
    mandatory: number;
  }>;
}

export interface ArtifactRow {
  id: string;
  task_id: string;
  kind: string;
  revision: number;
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
  work_artifact_id: string;
  check_key: string;
  status: string;
  attempt: number;
  exit_code: number | null;
  duration_ms: number | null;
  stdout_sha256: string | null;
  stderr_sha256: string | null;
  summary: string | null;
  created_at: string;
  finished_at: string | null;
}

export interface ReviewRow {
  id: string;
  task_id: string;
  artifact_id: string;
  reviewer_session_id: string;
  verdict: "approve" | "reject";
  note: string;
  created_at: string;
}

export interface FindingRow {
  id: string;
  review_id: string;
  severity: string;
  description: string;
  requirement_key: string | null;
  resolution: string | null;
  resolution_note: string | null;
  created_at: string;
  resolved_at: string | null;
}

export interface UnmetDependency {
  dependsOnTaskId: string;
  dependsOnNumber: number;
  requiredKind: string;
  actualStage: string;
  title: string;
}

export interface TaskDetailResponse {
  task: TaskRow;
  contract: ContractSummary | null;
  assignments: AssignmentRow[];
  artifacts: ArtifactRow[];
  checkRuns: CheckRunRow[];
  reviews: ReviewRow[];
  findings: FindingRow[];
  conflicts: TaskConflictDetail[];
  messages: MessageRow[];
  events: EventRow[];
  unmet: UnmetDependency[];
}

export interface EvidenceResponse {
  sha256: string;
  byteSize: number;
  truncated: boolean;
  excerpt: string;
}
