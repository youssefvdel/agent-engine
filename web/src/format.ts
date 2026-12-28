export function shortId(id: string): string {
  const dash = id.indexOf("-");
  if (dash === -1) return id.slice(0, 7);
  const rest = id.slice(dash + 1);
  return `#${rest.slice(0, 6)}`;
}

export function relativeTime(iso: string | null): string {
  if (!iso) return "—";
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "just now";
  const min = Math.floor(diffSec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.floor(hr / 24);
  if (day < 30) return `${day}d ago`;
  return iso.slice(0, 10);
}

export function exactTime(iso: string | null): string {
  if (!iso) return "—";
  return iso.replace("T", " ").replace(/\.\d+Z$/, " UTC");
}

export function parseArgv(json: string): string {
  try {
    const arr = JSON.parse(json) as string[];
    return Array.isArray(arr) ? arr.join(" ") : json;
  } catch {
    return json;
  }
}

export function isClosedStage(stage: string): boolean {
  return stage === "delivered" || stage === "verified" || stage === "cancelled";
}

export function labelStyle(stage: string): string {
  switch (stage) {
    case "delivered":
    case "verified":
      return "border-[#8957e5]/50 bg-[#8957e5]/15 text-[#d2a8ff]";
    case "verifying":
    case "reviewing":
    case "plan_review":
      return "border-[#388bfd]/50 bg-[#388bfd]/15 text-[#79c0ff]";
    case "building":
      return "border-[#2ea043]/50 bg-[#2ea043]/15 text-[#56d364]";
    case "researching":
    case "planning":
    case "contracting":
      return "border-[#d29922]/50 bg-[#d29922]/15 text-[#e3b341]";
    case "cancelled":
      return "border-[#f85149]/50 bg-[#f85149]/15 text-[#ff7b72]";
    default:
      return "border-[#30363d] bg-[#21262d] text-[#c9d1d9]";
  }
}

export function humanStage(stage: string): string {
  return stage.replace(/_/g, " ");
}

export function humanEvent(eventType: string): string {
  return eventType.replace(/[._]/g, " ");
}
