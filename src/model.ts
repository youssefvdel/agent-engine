import type { Role } from "./validation.ts";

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

export type TaskRow = {
  id: string;
  project_id: string;
  title: string;
  goal: string;
  stage: string;
  version: number;
  created_by_session_id: string;
  created_at: string;
  updated_at: string;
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
