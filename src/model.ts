import type {
  DeliveryKind,
  FindingResolution,
  FindingSeverity,
  Role,
} from "./validation.ts";

export type AgentRow = {
  id: string;
  display_name: string;
  provider: string;
  model: string | null;
  enabled: number;
  created_at: string;
};

export type SessionRow = {
  id: string;
  agent_id: string;
  adapter: string;
  external_ref: string | null;
  status: string;
  created_at: string;
  last_seen_at: string;
};

export type ProjectRow = {
  id: string;
  name: string;
  status: string;
  version: number;
  created_at: string;
  updated_at: string;
};

export type RepositoryBindingRow = {
  id: string;
  project_id: string;
  machine_id: string;
  absolute_path: string;
  git_dir: string;
  object_format: "sha1" | "sha256";
  verified_at: string;
  check_mode: "worktree" | "in-repo";
};

export type TaskRow = {
  id: string;
  project_id: string;
  title: string;
  goal: string;
  stage: string;
  lane: "patch" | "feature";
  paused: number;
  current_contract_id: string | null;
  current_plan_id: string | null;
  current_work_id: string | null;
  version: number;
  created_by_session_id: string;
  created_at: string;
  updated_at: string;
};

export type ContractDraftRow = {
  id: string;
  task_id: string;
  owner_session_id: string;
  status: "editing" | "sealed" | "abandoned";
  version: number;
  goal: string;
  research_waived: number;
  waiver_reason: string | null;
  created_at: string;
  updated_at: string;
};

export type ContractDraftReqRow = {
  draft_id: string;
  req_key: string;
  title: string;
  detail: string;
  mandatory: number;
};

export type ContractDraftCheckRow = {
  draft_id: string;
  check_key: string;
  title: string;
  argv_json: string;
  cwd_rel: string;
  timeout_sec: number;
  mandatory: number;
  req_keys_json: string;
};

export type ContractRow = {
  id: string;
  task_id: string;
  revision: number;
  goal: string;
  research_waived: number;
  waiver_reason: string | null;
  digest: string;
  sealed_by_session_id: string;
  sealed_at: string;
};

export type RequirementRow = {
  id: string;
  contract_id: string;
  req_key: string;
  title: string;
  detail: string;
  mandatory: number;
};

export type AcceptanceCheckRow = {
  id: string;
  contract_id: string;
  check_key: string;
  title: string;
  argv_json: string;
  cwd_rel: string;
  timeout_sec: number;
  mandatory: number;
  definition_sha256: string;
};

export type AssignmentRow = {
  id: string;
  task_id: string;
  session_id: string;
  role: Role;
  status: string;
  lease_epoch: number;
  lease_expires_at: string;
  created_at: string;
  updated_at: string;
};

export type SnapshotRow = {
  id: string;
  task_id: string;
  repository_binding_id: string;
  commit_oid: string;
  tree_oid: string;
  object_format: "sha1" | "sha256";
  source_ref: string | null;
  git_status_sha256: string;
  captured_at: string;
};

export type ArtifactKind = "research" | "plan" | "work";

export type ArtifactRow = {
  id: string;
  task_id: string;
  kind: ArtifactKind;
  revision: number;
  contract_id: string;
  plan_artifact_id: string | null;
  snapshot_id: string | null;
  created_by_session_id: string;
  summary: string;
  body_json: string;
  body_sha256: string;
  created_at: string;
};

export type ResearchDraftRow = {
  id: string;
  task_id: string;
  owner_session_id: string;
  contract_id: string;
  status: "editing" | "sealed" | "abandoned";
  version: number;
  created_at: string;
  updated_at: string;
};

export type ResearchDraftItemRow = {
  draft_id: string;
  item_key: string;
  source: string;
  summary: string;
  req_key: string | null;
};

export type PlanDraftRow = {
  id: string;
  task_id: string;
  owner_session_id: string;
  contract_id: string;
  status: "editing" | "sealed" | "abandoned";
  version: number;
  created_at: string;
  updated_at: string;
};

export type PlanDraftStepRow = {
  draft_id: string;
  step_key: string;
  sort_order: number;
  title: string;
  detail: string;
  req_keys_json: string;
};

export type ArtifactRequirementRow = {
  artifact_id: string;
  requirement_id: string;
  relation: "addresses" | "implements" | "evidences";
};

export type ObjectRow = {
  sha256: string;
  byte_size: number;
  media_type: string;
  logical_relative_path: string;
  redacted: number;
  created_at: string;
};

export type CheckRunStatus =
  | "queued"
  | "running"
  | "passed"
  | "failed"
  | "timed_out"
  | "infra_error"
  | "canceled";

export type CheckRunRow = {
  id: string;
  task_id: string;
  work_artifact_id: string;
  check_id: string;
  contract_id: string;
  snapshot_id: string;
  initiated_by_session_id: string;
  status: CheckRunStatus;
  attempt: number;
  lease_epoch: number;
  lease_expires_at: string | null;
  command_sha256: string;
  environment_sha256: string;
  exit_code: number | null;
  duration_ms: number | null;
  stdout_sha256: string | null;
  stderr_sha256: string | null;
  error_code: string | null;
  summary: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
};

export type ReviewDraftFindingRow = {
  id: string;
  task_id: string;
  artifact_id: string;
  reviewer_session_id: string;
  severity: FindingSeverity;
  requirement_id: string | null;
  description: string;
  status: "open" | "committed" | "discarded";
  created_at: string;
};

export type ReviewRow = {
  id: string;
  task_id: string;
  artifact_id: string;
  reviewer_session_id: string;
  reviewer_agent_id: string;
  verdict: "approve" | "reject";
  note: string;
  artifact_sha256: string;
  snapshot_id: string | null;
  created_at: string;
};

export type FindingRow = {
  id: string;
  review_id: string;
  severity: FindingSeverity;
  requirement_id: string | null;
  description: string;
  created_at: string;
};

export type FindingResolutionRow = {
  finding_id: string;
  resolving_artifact_id: string;
  resolution: FindingResolution;
  explanation: string;
  resolved_by_session_id: string;
  created_at: string;
};

export type DeliveryRecordRow = {
  id: string;
  task_id: string;
  work_artifact_id: string | null;
  delivered_by_session_id: string;
  kind: DeliveryKind;
  target_ref: string;
  commit_oid: string | null;
  note: string;
  created_at: string;
};

export type IdempotencyRecordRow = {
  session_id: string;
  operation: string;
  idempotency_key: string;
  input_sha256: string;
  output_text: string;
  created_at: string;
};

export type Page<T> = {
  items: T[];
  nextCursor: string | null;
};

export type InboxRow = {
  id: number;
  sender_session_id: string;
  target_session_id: string;
  task_id: string | null;
  kind: string;
  body: string;
  acknowledged_at: string | null;
};

export type EventRow = {
  seq: number;
  task_id: string | null;
  actor_session_id: string | null;
  type: string;
  payload_json: string;
  created_at: string;
};

export type TaskDependencyRow = {
  task_id: string;
  depends_on_task_id: string;
  dependency_kind: "verified" | "delivered";
  created_at: string;
};
