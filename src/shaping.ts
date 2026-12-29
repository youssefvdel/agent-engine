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
  if (out.includes("://") && out.includes("@")) {
    out = out.replace(
      /([a-z][a-z0-9+.-]{0,31}:\/\/)([^\s/:@]{1,128}):([^\s/@]{1,256})@/gi,
      "$1[REDACTED:URL_AUTH]@",
    );
  }
  // HTTP Authorization tokens
  if (/Bearer|Basic/i.test(out)) {
    out = out.replace(
      /\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi,
      "Bearer [REDACTED:BEARER]",
    );
    out = out.replace(
      /\bBasic\s+[A-Za-z0-9+/=]{8,}/gi,
      "Basic [REDACTED:BASIC]",
    );
  }
  // Provider prefixes
  if (out.includes("sk-")) {
    out = out.replace(
      /\bsk-(?:proj-)?[A-Za-z0-9_-]{12,}\b/g,
      "[REDACTED:SK_KEY]",
    );
  }
  if (
    out.includes("ghp_") ||
    out.includes("gho_") ||
    out.includes("github_pat_")
  ) {
    out = out.replace(
      /\b(?:ghp|gho)_[A-Za-z0-9]{16,}\b/g,
      "[REDACTED:GITHUB_TOKEN]",
    );
    out = out.replace(
      /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
      "[REDACTED:GITHUB_TOKEN]",
    );
  }
  if (out.includes("xoxb-")) {
    out = out.replace(/\bxoxb-[A-Za-z0-9-]{12,}\b/g, "[REDACTED:SLACK_TOKEN]");
  }
  if (out.includes("AKIA")) {
    out = out.replace(/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED:AWS_KEY]");
  }
  if (out.includes("AIza")) {
    out = out.replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, "[REDACTED:GOOGLE_KEY]");
  }
  // Key=Value credentials (PASSWORD=, TOKEN=, API_KEY=, SECRET=)
  if (out.includes("=") && /(?:PASSWORD|TOKEN|API_KEY|SECRET)/i.test(out)) {
    out = out.replace(
      /\b([A-Za-z0-9_]{0,64}(PASSWORD|TOKEN|API_KEY|SECRET))\s*=\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s"'`;]+)/gi,
      (_match, key: string, kind: string) =>
        `${key}=[REDACTED:${kind.toUpperCase()}]`,
    );
  }
  return out;
}

function sliceUtf8Head(buf: Buffer, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  let end = Math.min(buf.byteLength, maxBytes);
  // Back up over UTF-8 continuation bytes (10xxxxxx) if we split a multi-byte char
  while (end > 0 && end < buf.byteLength && (buf[end]! & 0xc0) === 0x80) {
    end--;
  }
  return buf.subarray(0, end).toString("utf8");
}

function sliceUtf8Tail(buf: Buffer, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  let start = Math.max(0, buf.byteLength - maxBytes);
  // Advance past UTF-8 continuation bytes (10xxxxxx) if we split a multi-byte char
  while (start < buf.byteLength && (buf[start]! & 0xc0) === 0x80) {
    start++;
  }
  return buf.subarray(start).toString("utf8");
}

export function truncateHeadTail(input: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const buf = Buffer.from(input, "utf8");
  if (buf.byteLength <= maxBytes) return input;
  const placeholder = "\n...[TRUNCATED 999999999 bytes]...\n";
  const placeholderBytes = Buffer.byteLength(placeholder, "utf8");
  if (maxBytes <= placeholderBytes + 12) {
    return sliceUtf8Tail(buf, maxBytes);
  }
  const budget = maxBytes - placeholderBytes;
  const headBudget = Math.floor(budget / 3);
  const tailBudget = budget - headBudget;
  const head = sliceUtf8Head(buf, headBudget);
  const tail = sliceUtf8Tail(buf, tailBudget);
  const omitted = Math.max(
    1,
    buf.byteLength -
      Buffer.byteLength(head, "utf8") -
      Buffer.byteLength(tail, "utf8"),
  );
  const marker = `\n...[TRUNCATED ${omitted} bytes]...\n`;
  return `${head}${marker}${tail}`;
}

export function prepareEvidenceText(raw: string): string {
  return redactSecrets(collapseCarriageReturns(raw));
}

export function shapeOutput(raw: string, maxBytes = 4096): string {
  return truncateHeadTail(prepareEvidenceText(raw), maxBytes);
}
