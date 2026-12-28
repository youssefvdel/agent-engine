import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  mkdirSync,
  openSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";

export const DEFAULT_MAX_CHARS = 12_000;
export const DEFAULT_SPILL_DIR = "/tmp/bitdesk-opencode";

export interface SpillFileResult {
  path: string;
  sha256: string;
  bytes: number;
}

export interface ShapeOptions {
  maxChars?: number;
  spillDir?: string;
}

export interface ShapeResult {
  text: string;
  spilled: boolean;
  spillPath?: string;
  sha256?: string;
}

export interface HostPart {
  type?: string;
  text?: string;
  content?: string;
  mime?: string;
  name?: string;
  [key: string]: unknown;
}

export type MessagePart = string | HostPart;

export interface HostMessage {
  info?: {
    role?: string;
    type?: string;
    id?: string;
    sessionID?: string;
    time?: { created?: number };
    [key: string]: unknown;
  };
  role?: string;
  type?: string;
  id?: string;
  sessionID?: string;
  content?: MessagePart[];
  parts?: MessagePart[];
  [key: string]: unknown;
}

export interface ToolAfterEvent {
  tool?: string;
  id?: string;
  callID?: string;
  sessionID?: string;
  status?: string;
  input?: unknown;
  result?: unknown;
  [key: string]: unknown;
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function collapseCarriageReturns(input: string): string {
  const normalized = input.replace(/\r\n/g, "\n");
  if (!normalized.includes("\r")) return normalized;
  return normalized
    .split("\n")
    .map((line) => {
      if (!line.includes("\r")) return line;
      const parts = line.split("\r");
      for (let i = parts.length - 1; i >= 0; i--) {
        const part = parts[i];
        if (part !== undefined && part.length > 0) return part;
      }
      return "";
    })
    .join("\n");
}

export function redactSecrets(input: string): string {
  let out = input;
  // URL userinfo (user:pass@host)
  out = out.replace(
    /([a-z][a-z0-9+.-]*:\/\/)([^\s/:@]+):([^\s/@]+)@/gi,
    "$1[REDACTED:URL_AUTH]@",
  );
  // HTTP Authorization tokens
  out = out.replace(
    /\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi,
    "Bearer [REDACTED:BEARER]",
  );
  out = out.replace(/\bBasic\s+[A-Za-z0-9+/=]{8,}/gi, "Basic [REDACTED:BASIC]");
  // Provider prefixes
  out = out.replace(
    /\bsk-(?:proj-)?[A-Za-z0-9_-]{12,}\b/g,
    "[REDACTED:SK_KEY]",
  );
  out = out.replace(
    /\b(?:ghp|gho)_[A-Za-z0-9]{16,}\b/g,
    "[REDACTED:GITHUB_TOKEN]",
  );
  out = out.replace(
    /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
    "[REDACTED:GITHUB_TOKEN]",
  );
  out = out.replace(/\bxoxb-[A-Za-z0-9-]{12,}\b/g, "[REDACTED:SLACK_TOKEN]");
  out = out.replace(/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED:AWS_KEY]");
  out = out.replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, "[REDACTED:GOOGLE_KEY]");
  // Key=Value credentials (PASSWORD=, TOKEN=, API_KEY=, SECRET=)
  out = out.replace(
    /\b([A-Za-z0-9_]*(PASSWORD|TOKEN|API_KEY|SECRET))\s*=\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s"'`;]+)/gi,
    (_match, key: string, kind: string) =>
      `${key}=[REDACTED:${kind.toUpperCase()}]`,
  );
  return out;
}

export function defaultSpillDir(): string {
  const bitdeskHome = process.env.BITDESK_HOME?.trim();
  if (bitdeskHome) return join(bitdeskHome, "tmp-spills");
  return DEFAULT_SPILL_DIR;
}

export function writeUniqueSpill(
  redactedText: string,
  spillDir = defaultSpillDir(),
): SpillFileResult {
  mkdirSync(spillDir, { recursive: true, mode: 0o700 });
  chmodSync(spillDir, 0o700);

  const sha256 = createHash("sha256")
    .update(redactedText, "utf8")
    .digest("hex");
  const buf = Buffer.from(redactedText, "utf8");
  const stamp = Date.now();
  const shaPrefix = sha256.slice(0, 12);

  for (let attempt = 0; attempt < 16; attempt++) {
    const rand = randomBytes(4).toString("hex");
    const filePath = join(spillDir, `out-${stamp}-${rand}-${shaPrefix}.log`);
    let fd: number | undefined;
    try {
      fd = openSync(
        filePath,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
        0o600,
      );
      let written = 0;
      while (written < buf.byteLength) {
        written += writeSync(fd, buf, written, buf.byteLength - written);
      }
      return { path: filePath, sha256, bytes: buf.byteLength };
    } catch (err) {
      const code =
        isRecord(err) && typeof err.code === "string" ? err.code : undefined;
      if (code === "EEXIST") continue;
      throw err;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
  throw new Error("Failed to allocate unique spill filename");
}

export function truncateHeadTail(
  input: string,
  maxChars: number,
  markerFactory?: (omitted: number) => string,
): string {
  if (maxChars <= 0) return "";
  if (input.length <= maxChars) return input;
  const sampleMarker = markerFactory
    ? markerFactory(input.length)
    : `\n[${input.length} chars cut]\n`;
  if (maxChars <= sampleMarker.length + 12) {
    return input.slice(input.length - maxChars);
  }
  const budget = maxChars - sampleMarker.length;
  const headBudget = Math.floor(budget / 3);
  const tailBudget = budget - headBudget;
  const head = input.slice(0, headBudget);
  const tail = input.slice(input.length - tailBudget);
  const omitted = Math.max(1, input.length - head.length - tail.length);
  const marker = markerFactory
    ? markerFactory(omitted)
    : `\n[${omitted} chars cut]\n`;
  return `${head}${marker}${tail}`;
}

export function shapeToolText(
  raw: string,
  opts: ShapeOptions = {},
): ShapeResult {
  const maxChars = opts.maxChars ?? DEFAULT_MAX_CHARS;
  const clean = redactSecrets(collapseCarriageReturns(raw));
  if (clean.length <= maxChars) {
    return { text: clean, spilled: false };
  }
  try {
    const spill = writeUniqueSpill(clean, opts.spillDir);
    const text = truncateHeadTail(
      clean,
      maxChars,
      (omitted) =>
        `\n[${omitted} chars cut; sha256=${spill.sha256.slice(0, 12)} bytes=${spill.bytes}; full output: ${spill.path} (grep/sed it)]\n`,
    );
    return {
      text,
      spilled: true,
      spillPath: spill.path,
      sha256: spill.sha256,
    };
  } catch {
    return {
      text: truncateHeadTail(clean, maxChars),
      spilled: false,
    };
  }
}

function imageName(
  event: ToolAfterEvent,
  part: Record<string, unknown>,
  text: string,
): string {
  if (typeof part.name === "string" && part.name.length > 0) return part.name;
  const input = isRecord(event.input) ? event.input : undefined;
  if (input && typeof input.path === "string" && input.path.length > 0) {
    return input.path;
  }
  const match = /Image read successfully: (.+?) \[/.exec(text);
  return match?.[1] ?? "image";
}

function shapePart(
  part: unknown,
  event: ToolAfterEvent,
  opts: ShapeOptions,
): unknown {
  if (typeof part === "string") {
    return shapeToolText(part, opts).text;
  }
  if (!isRecord(part)) return part;
  if (
    part.type === "file" &&
    typeof part.mime === "string" &&
    part.mime.startsWith("image/")
  ) {
    if (typeof part.name !== "string" || part.name.length === 0) {
      part.name = imageName(event, part, "");
    }
    return part;
  }
  if (typeof part.text === "string") {
    part.text = shapeToolText(part.text, opts).text;
  }
  if (typeof part.content === "string") {
    part.content = shapeToolText(part.content, opts).text;
  }
  return part;
}

export function shapeToolEvent(
  event: ToolAfterEvent,
  opts: ShapeOptions = {},
): boolean {
  const result = event.result;
  if (!isRecord(result)) return false;
  let changed = false;

  for (const key of ["output", "content"] as const) {
    const value = result[key];
    if (typeof value === "string") {
      const next = shapeToolText(value, opts).text;
      if (next !== value) {
        result[key] = next;
        changed = true;
      }
    } else if (Array.isArray(value)) {
      const next = value.map((part) => shapePart(part, event, opts));
      if (next.some((item, idx) => item !== value[idx])) {
        result[key] = next;
        changed = true;
      }
    }
  }

  const content = result.content;
  if (Array.isArray(content)) {
    const existingText = content
      .map((part) =>
        typeof part === "string"
          ? part
          : isRecord(part) && typeof part.text === "string"
            ? part.text
            : "",
      )
      .join("\n");
    const labelsToPrepend: Array<{ type: string; text: string }> = [];
    for (const part of content) {
      if (!isRecord(part)) continue;
      if (
        part.type !== "file" ||
        typeof part.mime !== "string" ||
        !part.mime.startsWith("image/")
      ) {
        continue;
      }
      const name = imageName(event, part, existingText);
      if (typeof part.name !== "string" || part.name.length === 0) {
        part.name = name;
        changed = true;
      }
      if (
        !existingText.includes(name) &&
        !labelsToPrepend.some((label) => label.text === `Image: ${name}`)
      ) {
        labelsToPrepend.push({ type: "text", text: `Image: ${name}` });
      }
    }
    if (labelsToPrepend.length > 0) {
      content.unshift(...labelsToPrepend);
      changed = true;
    }
  }

  return changed;
}

export function messageRole(msg: HostMessage): string | undefined {
  const r = msg.info?.role ?? msg.role;
  return typeof r === "string" ? r : undefined;
}

export function isToolRoleMessage(msg: HostMessage): boolean {
  const role = messageRole(msg);
  if (role === "tool") return true;
  const type = msg.info?.type ?? msg.type;
  return type === "tool" || type === "tool-result";
}

export function extractMessageText(msg: HostMessage): string {
  const parts = Array.isArray(msg.content)
    ? msg.content
    : Array.isArray(msg.parts)
      ? msg.parts
      : [];
  return parts
    .map((part) => {
      if (typeof part === "string") return part;
      if (!isRecord(part)) return "";
      if (typeof part.text === "string") return part.text;
      if (typeof part.content === "string") return part.content;
      return "";
    })
    .join("\n");
}

export function containsDynamicTimestampPattern(text: string): boolean {
  return (
    /\[clock:\s*[^\]]*\]/i.test(text) ||
    /\bDate\.now\(\)/i.test(text) ||
    /\bUser message sent at \d{1,2}:\d{2}:\d{2}\s*(?:AM|PM)\b/i.test(text)
  );
}

export function cachedPrefixEndIndex(messages: readonly HostMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg && messageRole(msg) === "user") return i;
  }
  return messages.length;
}

export function snapshotMessages(messages: readonly HostMessage[]): string[] {
  return messages.map((m) => JSON.stringify(m));
}

export function assertToolMessagesUntouched(
  beforeSnapshots: readonly string[],
  afterMessages: readonly HostMessage[],
): void {
  if (beforeSnapshots.length !== afterMessages.length) {
    throw new Error(
      `Context message count changed (${beforeSnapshots.length} -> ${afterMessages.length})`,
    );
  }
  for (let i = 0; i < afterMessages.length; i++) {
    const msg = afterMessages[i]!;
    if (isToolRoleMessage(msg) && beforeSnapshots[i] !== JSON.stringify(msg)) {
      throw new Error(`Tool role message at index ${i} was mutated`);
    }
  }
}

export function assertCachedPrefixStable(
  beforeSnapshots: readonly string[],
  afterMessages: readonly HostMessage[],
): void {
  const prefixEnd = cachedPrefixEndIndex(afterMessages);
  for (let i = 0; i < prefixEnd; i++) {
    const msg = afterMessages[i]!;
    if (beforeSnapshots[i] !== JSON.stringify(msg)) {
      throw new Error(`Cached prefix message at index ${i} was mutated`);
    }
    if (containsDynamicTimestampPattern(extractMessageText(msg))) {
      throw new Error(
        `Cached prefix message at index ${i} contains dynamic timestamp marker`,
      );
    }
  }
  for (let i = 0; i < afterMessages.length; i++) {
    const msg = afterMessages[i]!;
    if (
      messageRole(msg) === "system" &&
      containsDynamicTimestampPattern(extractMessageText(msg))
    ) {
      throw new Error(
        `System prompt message at index ${i} contains dynamic timestamp marker`,
      );
    }
  }
}

export interface ContextAudit {
  totalMessages: number;
  toolMessages: number;
  prefixEndIndex: number;
  prefixHasDynamicTimestamp: boolean;
}

export function inspectContextSafely(event: unknown): ContextAudit | null {
  if (!isRecord(event)) return null;
  const rawMessages = event.messages;
  if (!Array.isArray(rawMessages)) return null;
  const messages = rawMessages.filter((m): m is HostMessage => isRecord(m));
  const prefixEnd = cachedPrefixEndIndex(messages);
  let toolMessages = 0;
  let prefixHasDynamicTimestamp = false;
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    if (isToolRoleMessage(msg)) toolMessages++;
    if (i < prefixEnd || messageRole(msg) === "system") {
      if (containsDynamicTimestampPattern(extractMessageText(msg))) {
        prefixHasDynamicTimestamp = true;
      }
    }
  }
  return {
    totalMessages: messages.length,
    toolMessages,
    prefixEndIndex: prefixEnd,
    prefixHasDynamicTimestamp,
  };
}

/**
 * Append a compact 1-line unread inbox notice strictly to the tail of the
 * last user message. Never modifies system prompts, prior turns, or tool-role
 * messages, preserving KV prompt-prefix cache stability and OpenCode 2 safety.
 */
export function appendUnreadInboxTailNotice(
  event: unknown,
  noticeLine: string,
): boolean {
  const clean = noticeLine.trim();
  if (!clean || !isRecord(event) || !Array.isArray(event.messages)) {
    return false;
  }
  const messages: unknown[] = event.messages;
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!isRecord(m)) continue;
    if (isToolRoleMessage(m)) continue;
    if (messageRole(m) === "user") {
      lastUserIdx = i;
      break;
    }
  }
  if (lastUserIdx < 0) return false;
  const target = messages[lastUserIdx] as HostMessage;
  if (Array.isArray(target.content)) {
    const existing = target.content
      .map((p) => (isRecord(p) && typeof p.text === "string" ? p.text : ""))
      .join("\n");
    if (existing.includes(clean)) return false;
    target.content.push({ type: "text", text: clean });
    return true;
  }
  if (Array.isArray(target.parts)) {
    const existing = target.parts
      .map((p) => (isRecord(p) && typeof p.text === "string" ? p.text : ""))
      .join("\n");
    if (existing.includes(clean)) return false;
    target.parts.push({ type: "text", text: clean });
    return true;
  }
  if (typeof target.text === "string") {
    if (target.text.includes(clean)) return false;
    target.text = target.text ? `${target.text}\n\n${clean}` : clean;
    return true;
  }
  return false;
}
