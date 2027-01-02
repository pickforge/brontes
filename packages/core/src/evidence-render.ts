import type { RunCatalog, RunCatalogEntry } from "./run-catalog.js";
import { createHash } from "node:crypto";
import {
  isOutcomeRecord,
  type EvidenceOutcomeRecord,
} from "./evidence-outcome.js";
import path from "node:path";
import { assertSafeEntryName, RunStorageAccessError, type DirHandle } from "./dir-handle.js";
import { redactSecrets } from "./redact.js";
import {
  MAX_SHARE_IMAGE_BYTES,
  completePngSize,
  formatShareBytes,
  headerSize,
  openScreenshotsDir,
  PNG_SIGNATURE,
  readShareScreenshot,
  type PngSize,
} from "./evidence-png.js";
import { isSafeScreenshotPath as safeScreenshotPath } from "./evidence-sanitize.js";
import {
  GALLERY_STAGE_HEIGHT,
  GALLERY_STAGE_PADDING,
  GLYPH_COLOR,
  GLYPH_DASH,
  GLYPH_HALO_COLOR,
  GLYPH_HALO_WIDTH,
  GLYPH_STROKE_WIDTH,
} from "./evidence-glyph-style.js";
import {
  runPointerGlyphs,
  type GlyphPart,
  type GlyphPoint,
  type PointerGlyph,
} from "./evidence-glyphs.js";
import {
  EVIDENCE_ACTION_LOG,
  RunHandle,
  type EvidenceDevice,
  type RunArtifact,
  type RunManifest,
} from "./run.js";
import { withBoundRunDir } from "./run-root.js";
import {
  isEvidenceRun,
  isTruncationRecord,
  readActionsIn,
  readEvidenceManifestIn,
  withJournalLock,
  type EvidenceAction,
  type EvidenceRecord,
} from "./evidence.js";
import type { RecoveredEvidenceRun } from "./evidence-recovery.js";
import { renderTestimonyBust, type TestimonyBustMood } from "./evidence-bust.js";

export const EVIDENCE_REPORT = "report.html";
export const EVIDENCE_SHARE_REPORT = "report-share.html";
export { MAX_SHARE_IMAGE_BYTES, MAX_SHARE_INFLATED_IMAGE_BYTES } from "./evidence-png.js";
export const MAX_SHARE_TOTAL_BYTES = 256 * 1024 * 1024;

interface ShareImages {
  hashes: Map<string, string>;
  payloads: Record<string, string>;
  bytes: number;
  omitted: Map<string, string>;
}

/** Inspect metadata only; the large share report never travels through MCP. */
export async function evidenceShareReportInfo(
  catalog: RunCatalog, entry: RunCatalogEntry,
): Promise<{ shareReportPath: string | null; shareReportBytes: number | null }> {
  const bytes = await catalog.withRunDir(entry, async (dir) => {
    const stat = await dir.lstatChild(EVIDENCE_SHARE_REPORT);
    return stat?.isFile() === true && !stat.isSymbolicLink() && stat.nlink === 1 ? stat.size : null;
  });
  return {
    shareReportPath: bytes == null ? null : path.join(entry.dir, EVIDENCE_SHARE_REPORT),
    shareReportBytes: bytes ?? null,
  };
}

/** One stable entry point for a session's process-scoped evidence runs. */
export function renderEvidenceSessionIndex(
  sessionId: string,
  runs: readonly RecoveredEvidenceRun[],
): string {
  const rows = runs
    .map((run) =>
      `<li><a href="${escapeHtml(run.runId)}/${EVIDENCE_REPORT}">${escapeHtml(run.runId)}</a>: ${escapeHtml(run.status)}, ${run.actions} records, journal ${escapeHtml(run.journal)}${run.warning === undefined ? "" : `, ${escapeHtml(run.warning)}`}</li>`,
    )
    .join("\n");
  // The session index CSP is meta-delivered, so it must not carry
  // frame-ancestors: browsers ignore that directive in <meta> policies.
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Pickforge Brontes session ${escapeHtml(sessionId)}</title></head>
<body><h1>Pickforge Brontes session ${escapeHtml(sessionId)}</h1>
<p>Recovery snapshot. Runs remain in place, ordered by run id. Orphaned means the owner was unavailable, not successful completion. Journals are unchanged.</p>
<ul>${rows}</ul></body></html>\n`;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function recordTimestamp(record: EvidenceRecord): string {
  return (isTruncationRecord(record) || isOutcomeRecord(record)) ? record.recordedAt : record.startedAt;
}

export function sortEvidenceRecords(
  records: readonly EvidenceRecord[],
): EvidenceRecord[] {
  return records
    .map((record, index) => ({ record, index }))
    .sort((left, right) => {
      const byTime = compareText(
        recordTimestamp(left.record),
        recordTimestamp(right.record),
      );
      if (byTime !== 0) return byTime;
      const byId = compareText(isOutcomeRecord(left.record) ? "" : left.record.actionId, isOutcomeRecord(right.record) ? "" : right.record.actionId);
      return byId !== 0 ? byId : left.index - right.index;
    })
    .map(({ record }) => record);
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (typeof value !== "object" || value === null) return value;
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort(compareText)) {
    result[key] = stableValue((value as Record<string, unknown>)[key]);
  }
  return result;
}

function safeText(value: unknown): string {
  return redactSecrets(String(value));
}

function stableJson(value: unknown): string {
  return redactSecrets(JSON.stringify(stableValue(value)));
}

function actionTitle(action: EvidenceAction): string {
  return `${safeText(action.source)} / ${safeText(action.tool)}`;
}

function markdownCodeSpan(value: unknown): string {
  const text = safeText(value).replace(/[\r\n]+/g, " ");
  let maxTicks = 0;
  for (const match of text.matchAll(/`+/g)) {
    if (match[0].length > maxTicks) maxTicks = match[0].length;
  }
  const fence = "`".repeat(maxTicks + 1);
  const edgeTick = text.startsWith("`") || text.endsWith("`");
  const edgeSpace = text.startsWith(" ") && text.endsWith(" ") && text.trim().length > 0;
  return edgeTick || edgeSpace ? `${fence} ${text} ${fence}` : `${fence}${text}${fence}`;
}

function formatTextArtifactLines(
  textArtifacts: EvidenceAction["textArtifacts"],
): string[] {
  if (textArtifacts === undefined || textArtifacts.length === 0) return [];
  return textArtifacts.map((item) => {
    const detail =
      item.status === "captured"
        ? `${safeText(item.path ?? "")} (${safeText(item.format ?? "text")}, ${item.bytes ?? 0} bytes)`
        : `unavailable: ${markdownCodeSpan(item.reason ?? "unavailable")}`;
    return `- ${safeText(item.kind)} (${safeText(item.origin)}): ${detail}`;
  });
}

export function renderRunReport(
  manifest: RunManifest,
  dir: string,
  records: readonly EvidenceRecord[] = [],
): string[] {
  const lines = [
    `# Pickforge Brontes run ${safeText(manifest.runId)}`,
    "",
    `- Slug: ${safeText(manifest.slug)}`,
    `- Status: ${safeText(manifest.status)}`,
    `- Created: ${safeText(manifest.createdAt)}`,
  ];
  if (manifest.sessionId !== undefined) {
    lines.push(`- Session: ${safeText(manifest.sessionId)}`);
  }
  if (manifest.device !== undefined) lines.push(`- Device: ${stableJson(manifest.device)}`);
  const outcome = records.filter(isOutcomeRecord).at(-1);
  if (outcome !== undefined) lines.push(`- Outcome: ${safeText(outcome.status)}; ${safeText(outcome.scenario)}; ${outcome.inspectedScreenshots.length} inspected screenshot(s)`);
  lines.push(
    `- Directory: ${safeText(dir)}`,
    "",
    `## Artifacts (${manifest.artifacts.length})`,
    "",
  );
  if (manifest.artifacts.length === 0) {
    lines.push("(none)");
  }
  for (const artifact of manifest.artifacts) {
    lines.push(
      `- [${safeText(artifact.type)}] ${safeText(artifact.name)}: ` +
        `${safeText(artifact.path)} (${safeText(artifact.createdAt)})`,
    );
  }

  if (!isEvidenceRun(manifest)) return lines;

  const warning = recoveryWarning(manifest, records);
  if (warning !== "") lines.push("", warning);
  const ordered = timelineRecords(records);
  lines.push("", `## Actions (${ordered.length})`, "");
  if (ordered.length === 0) {
    lines.push("(none)");
    return lines;
  }
  ordered.forEach((record, index) => {
    const step = index + 1;
    if (isTruncationRecord(record)) {
      lines.push(
        `### Step ${step}: Evidence truncated`,
        "",
        `- Recorded: ${safeText(record.recordedAt)}`,
        `- Bytes: ${record.bytes} / ${record.maxBytes}`,
        "",
      );
      return;
    }
    lines.push(
      `### Step ${step}: ${actionTitle(record)}`,
      "",
      `- Started: ${safeText(record.startedAt)}`,
      `- Status: ${safeText(record.status)}`,
    );
    if (record.sessionId !== undefined) {
      lines.push(`- Session: ${safeText(record.sessionId)}`);
    }
    if (record.durationMs !== undefined) {
      lines.push(`- Duration: ${record.durationMs} ms`);
    }
    if (record.target !== undefined) {
      lines.push(`- Target: ${stableJson(record.target)}`);
    }
    if (record.artifacts !== undefined && record.artifacts.length > 0) {
      lines.push(
        `- Artifacts: ${record.artifacts.map(safeText).join(", ")}`,
      );
    }
    const video = actionVideo(record);
    if (video !== undefined) lines.push(`- Video: ${safeText(video.path)} (${video.ending})`);
    lines.push(...formatTextArtifactLines(record.textArtifacts));
    if (record.error !== undefined) {
      lines.push(`- Error: ${safeText(record.error)}`);
    }
    lines.push("");
  });
  return lines;
}

function recoveryWarning(
  manifest: RunManifest,
  records: readonly EvidenceRecord[] = [],
): string {
  if (manifest.evidenceRecovery === "missing") {
    return "Journal is corrupt or missing. Timeline unavailable; original evidence was not changed.";
  }
  if (manifest.evidenceRecovery === "corrupt") {
    if (records.length === 0) {
      return "Journal is corrupt or missing. Timeline unavailable; original evidence was not changed.";
    }
    return `journal corrupt after record ${records.length}`;
  }
  if (manifest.evidenceRecovery === "torn-tail") {
    return "Interrupted final journal line omitted from this report, preserved in actions.jsonl.";
  }
  return manifest.status === "orphaned"
    ? "Owner unavailable. Recovered evidence is not a successful completion."
    : "";
}

function escapeHtml(value: unknown): string {
  return safeText(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * Records that carry a step in the timeline. Outcome records are acceptance
 * metadata, not steps, so they are partitioned out before step numbering.
 */
type TimelineRecord = Exclude<EvidenceRecord, EvidenceOutcomeRecord>;

function videoEnding(video: NonNullable<EvidenceAction["video"]>): string {
  switch (video.endedBy) {
    case "duration-cap": return `the duration cap (${Number(video.maxSeconds)} s) ended it`;
    case "size-cap": return `the size cap (${Math.round(Number(video.maxBytes) / (1024 * 1024))} MiB) ended it`;
    case "takeover": return "stopped before human control";
    case "session-ended": return "the session ended";
    case "exited": return "ffmpeg exited early";
    default: return "stopped on request";
  }
}

/** A recorded video, only when its path is a safe run video the action lists (#365). */
function actionVideo(record: TimelineRecord): { path: string; ending: string } | undefined {
  const video = isTruncationRecord(record) ? undefined : record.video;
  if (typeof video !== "object" || video === null) return undefined;
  const safe = typeof video.path === "string" && /^videos\/[A-Za-z0-9._-]+\.mp4$/.test(video.path) && !video.path.includes("..");
  return safe && (record as EvidenceAction).artifacts?.includes(video.path) === true
    ? { path: video.path, ending: videoEnding(video) }
    : undefined;
}

function timelineRecords(records: readonly EvidenceRecord[]): TimelineRecord[] {
  const timeline = records.filter(
    (record): record is TimelineRecord => !isOutcomeRecord(record),
  );
  // Sorting preserves membership, and `timeline` holds no outcome records.
  return sortEvidenceRecords(timeline) as TimelineRecord[];
}

type Lens = "desktop" | "mobile" | "android";

const LENS_LABELS: ReadonlyArray<readonly [Lens, string]> = [
  ["desktop", "Desktop"],
  ["mobile", "Mobile"],
  ["android", "Android emulator"],
];

const OUTCOME_LABELS: Record<string, string> = {
  pass: "Pass",
  fail: "Fail",
  partial: "Partial",
  blocked: "Blocked",
  unknown: "Unknown",
};

const OUTCOME_NOTE: Record<string, string> = {
  pass: "Accepted after inspecting the captures below.",
  fail: "Rejected. The captures below show the failure.",
  partial: "Partly accepted. Unverified parts are listed as limitations.",
  blocked: "Could not be verified. Nothing here establishes a pass.",
  unknown: "Outcome status not recognised. Treat this run as unverified.",
};

const NO_OUTCOME =
  "No acceptance outcome recorded. Recording alone does not establish a pass.";

const EMPTY_RUN =
  "No actions were recorded in this run. An empty run is evidence of nothing.";

const TRUNCATED_RUN =
  "Recording stopped at the evidence cap. Actions after the truncation marker are missing from this report.";

/**
 * The one pinned script. Kept literal so its sha256 is stable, and limited to
 * text search plus arrow-key browsing. Filters, capture inspection, and the
 * navigation links keep working without it; only search and the arrow keys
 * need it, and the live "shown" count is hidden while it is blocked.
 */
const REPORT_SCRIPT = `(() => {
const doc = document;
doc.body.classList.add("js");
const box = doc.getElementById("search");
const cards = Array.prototype.slice.call(doc.querySelectorAll("[data-search]"));
const shown = doc.getElementById("match-count");
const none = doc.getElementById("no-match");
const radios = Array.prototype.slice.call(doc.querySelectorAll(".lens-input, .scn-input"));
const chosen = (selector, cut) => {
  const on = doc.querySelector(selector);
  return on ? on.id.slice(cut) : "all";
};
const passes = (card, attribute, value) => {
  const own = card.getAttribute(attribute);
  if (value === "all" || own === null) return true;
  return own.split(" ").indexOf(value) >= 0;
};
const apply = () => {
  const query = box.value.toLowerCase().trim();
  const lens = chosen(".lens-input:checked", 5);
  const scenario = chosen(".scn-input:checked", 4);
  let captures = 0;
  let steps = 0;
  cards.forEach((card) => {
    const hit = query === "" || card.getAttribute("data-search").indexOf(query) >= 0;
    card.hidden = !hit;
    if (!hit) return;
    if (!passes(card, "data-lens", lens)) return;
    if (!passes(card, "data-scenario", scenario)) return;
    if (card.classList.contains("cap")) captures += 1;
    else steps += 1;
  });
  shown.textContent = String(captures);
  const narrowed = query !== "" || lens !== "all" || scenario !== "all";
  none.hidden = captures > 0 || !narrowed;
  none.textContent =
    steps === 0
      ? "Nothing matches the current search and filters."
      : "No captures match. " + String(steps) + " timeline step(s) still match.";
};
box.addEventListener("input", apply);
radios.forEach((radio) => radio.addEventListener("change", apply));
apply();
doc.addEventListener("keydown", (event) => {
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
  const active = doc.activeElement;
  if (active && (active.tagName === "INPUT" || active.tagName === "TEXTAREA")) return;
  const open = doc.querySelector(".inspect:target");
  if (!open) return;
  const step = open.querySelector(event.key === "ArrowRight" ? ".go-next" : ".go-prev");
  if (!step || !step.getAttribute("href")) return;
  event.preventDefault();
  location.hash = step.getAttribute("href");
});
})();`;

// Hashes and base64 contain no markup or secret-bearing text.
const SHARE_REPORT_SCRIPT = `(() => {
const payloads = JSON.parse(document.getElementById("image-data").textContent);
document.querySelectorAll("img[data-img]").forEach((img) => {
  img.src = "data:image/png;base64," + payloads[img.getAttribute("data-img")];
});
})();
` + REPORT_SCRIPT;

const REPORT_MARK_SVG =
  `<svg class="mark" viewBox="0 0 16 16" aria-hidden="true">` +
  `<rect width="16" height="16" fill="#0A0A0B"/>` +
  `<path fill="#E9E6DF" fill-rule="evenodd" d="M3 7Q1 5 3.5 4Q3 2 5.5 2Q7 0 9.5 2Q12 1 12.5 4Q15 5 13 7Q8 1 3 7Z M4 7.5Q8 3 12 7.5Q8 12 4 7.5Z M6 7.5Q8 9.5 10 7.5Q8 5.5 6 7.5Z M3 8Q6 12 11.5 10L8 15L7 12.5L6 14Q3 13 3 8Z"/>` +
  `<circle cx="12.5" cy="12.5" r="3.95" fill="#0A0A0B"/>` +
  `<path fill="#FF7A1A" fill-rule="evenodd" d="M10 10h5v5h-5Z M12 11h1v1h1v1h-1v1h-1Z"/>` +
  `</svg>`;

const REPORT_STYLE = `/* pickforge tokens: start. Written by design-check --write. */
:root {
  color-scheme: dark;
  --color-brand-black: #0a0a0b;
  --color-ground: #222225;
  --color-surface: var(--color-ground);
  --color-surface-1: #352c29;
  --color-surface-2: #353538;
  --color-group: #47403e;
  --color-field: #47423f;
  --color-selection: #51423b;
  --color-ink: #f2f2f3;
  --color-text: var(--color-ink);
  --color-body: color-mix(in srgb, var(--color-ink) 65%, var(--color-muted));
  --color-muted: #bdb6b1;
  --color-hairline: rgba(255, 255, 255, 0.10);
  --color-marble: #e9e6df;
  --color-on-marble: #0a0a0b;
  --color-ember: #ff7a1a;
  --color-on-ember: #0a0a0b;
  --color-error: #f3787b;
  --color-done: #5db8a6;
  --color-link: #6aa8ff;
  --color-model: #a78cfa;
  --color-scrim: color-mix(in srgb, var(--color-brand-black) 64%, transparent);
  --font-display: "GFS Didot", "Bodoni Moda", Georgia, "Times New Roman", serif;
  --font-sans: "Geist Variable", "Geist", "Inter", ui-sans-serif, system-ui, -apple-system, sans-serif;
  --font-mono: "IBM Plex Mono", ui-monospace, "SF Mono", Menlo, monospace;
  --tracking-display: -0.012em;
  --tracking-section: 0.08em;
  --tracking-widest: var(--tracking-section);
  --radius-pill: 999px;
  --radius-composer: 28px;
  --radius-tile: 24px;
  --radius-card: 22px;
  --radius-bubble: 20px;
  --radius-bubble-tail: 6px;
  --radius-command: 14px;
  --radius-media: 14px;
  --radius-app-icon: 12px;
  --radius-focus: 6px;
  --space-xs: 4px;
  --space-sm: 8px;
  --space-md: 12px;
  --space-lg: 16px;
  --space-inset: 18px;
  --space-xl: 24px;
  --space-xxl: 32px;
  --space-xxxl: 48px;
  --edge: clamp(22px, 5.4vw, 100px);
  --mast: clamp(84px, 7.4vw, 114px);
  --touch-min: 48px;
  --focus-width: 2px;
  --focus-offset: 3px;
  --shadow-float: 0 12px 32px rgba(0, 0, 0, 0.45);
  --shadow-bust-floor: radial-gradient(closest-side, rgba(0, 0, 0, 0.9), transparent);
  --ease-forge: cubic-bezier(0.28, 0.76, 0.24, 1);
  --ease-exit: cubic-bezier(0.4, 0, 1, 1);
  --duration-press: 190ms;
  --dur-press: var(--duration-press);
  --duration-exit: 140ms;
  --duration-state: 360ms;
  --dur-state: var(--duration-state);
  --duration-panel: 560ms;
  --dur-glide: var(--duration-panel);
  --duration-compact: 220ms;
  --duration-media: 460ms;
  --duration-reveal: 720ms;
  --dur-reveal: var(--duration-reveal);
  --duration-hero: 820ms;
  --dur-hero: var(--duration-hero);
  --stagger-step: 90ms;
  --duration-copy-feedback: 1400ms;
  --bust-fps: 8;
  --bust-body-tau: 110ms;
}
@media (prefers-reduced-motion: reduce) {
  :root {
    --duration-press: 0ms;
    --duration-exit: 0ms;
    --duration-state: 0ms;
    --duration-panel: 0ms;
    --duration-compact: 0ms;
    --duration-media: 0ms;
    --duration-reveal: 0ms;
    --duration-hero: 0ms;
    --stagger-step: 0ms;
  }
}
/* pickforge tokens: end */
*{box-sizing:border-box}
[hidden]{display:none!important}
body{margin:0;background:var(--color-ground);color:var(--color-ink);font:15px/1.55 var(--font-sans)}
a{color:inherit}
.mono,.eyebrow,.brand,.count,.pill{font-family:var(--font-sans);font-variant-numeric:tabular-nums}
:focus-visible{outline:2px solid var(--color-ember);outline-offset:3px}
.lens-input,.scn-input,.zoom{position:absolute;width:1px;height:1px;opacity:0;pointer-events:none}
.topbar{display:flex;align-items:center;gap:12px;height:60px;padding:0 24px;border-bottom:1px solid var(--color-hairline);background:var(--color-ground)}
.mark{width:26px;height:26px;flex:none}
.brand{font-size:11px;font-weight:500;letter-spacing:.12em}
.brand span{color:var(--color-muted)}
.cols{display:grid;grid-template-columns:236px minmax(0,1fr);max-width:1560px;margin:0 auto}
.sidebar{border-right:1px solid var(--color-hairline);padding:28px 16px;min-height:calc(100vh - 60px)}
.eyebrow{display:block;color:var(--color-muted);font-size:10px;font-weight:500;letter-spacing:.12em;text-transform:uppercase;margin:0 0 10px}
.sidebar label{display:flex;align-items:center;gap:8px;min-height:40px;padding:7px 14px;margin:3px 0;border:1px solid transparent;border-radius:999px;cursor:pointer;color:var(--color-body);transition:background-color var(--duration-state) var(--ease-forge),border-color var(--duration-state) var(--ease-forge),color var(--duration-state) var(--ease-forge)}
.sidebar label:hover{background:var(--color-surface-2);border-color:var(--color-hairline);color:var(--color-ink)}
.count{margin-left:auto;font-size:11px;color:var(--color-muted)}
.sidebar hr{border:0;height:14px;margin:8px 0}
main{padding:32px 36px 64px;min-width:0}
h1{font-family:var(--font-display);font-size:clamp(30px,3.6vw,44px);letter-spacing:-.014em;line-height:1.06;font-weight:400;margin:4px 0 16px}
h2{font-size:16px;font-weight:600;margin:0}
.panel{border:1px solid var(--color-hairline);border-radius:22px;background:var(--color-surface-1);padding:22px 24px;margin:0 0 20px}
.testimony-hero{display:grid;grid-template-columns:136px minmax(0,1fr);gap:26px;align-items:center;padding:26px 28px}
.bust{width:136px;height:162px;display:block;flex:none}
.hero-body{min-width:0}
dl{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:6px 20px;margin:0}
dt{color:var(--color-muted);font-size:11px;letter-spacing:.06em;text-transform:uppercase}
dd{margin:0;overflow-wrap:anywhere;font-size:13px;color:var(--color-ink)}
.meta-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(168px,1fr));gap:10px 20px}
.meta-pair{display:flex;flex-direction:column;gap:2px;min-width:0}
.meta-pair.is-unknown{opacity:.42}
.pill{display:inline-flex;align-items:center;gap:7px;font-size:10px;font-weight:500;letter-spacing:.12em;text-transform:uppercase;padding:5px 12px;border-radius:999px;border:1px solid var(--color-hairline);background:var(--color-surface-2);color:var(--color-body);vertical-align:middle}
.pill::before{content:"";width:5px;height:5px;border-radius:50%;background:currentColor}
.outcome h2{font-family:var(--font-display);font-size:26px;font-weight:400;letter-spacing:-.012em;line-height:1.15;display:flex;align-items:center;gap:12px;flex-wrap:wrap;color:var(--color-ink)}
.outcome p{margin:10px 0 12px;color:var(--color-body);font-size:14px}
.outcome ul{margin:8px 0 0;padding-left:18px;color:var(--color-body);font-size:13px}
.outcome dl{margin-top:10px}
.s-pass .pill,.s-fail .pill,.s-blocked .pill{padding:0;border:0;background:none}
.s-pass .pill::before,.s-fail .pill::before,.s-blocked .pill::before{width:auto;height:auto;border-radius:0;background:none;letter-spacing:0}
.s-pass .pill::before{content:"\\2713"}
.s-fail .pill::before,.s-blocked .pill::before{content:"\\2715"}
.s-pass .pill{color:var(--color-done)}
.s-fail .pill,.s-blocked .pill{color:var(--color-error)}
.s-partial .pill,.s-unknown .pill,.s-none .pill{background:var(--color-surface-2);border-color:var(--color-hairline);color:var(--color-body)}
.warn{border:1px solid var(--color-hairline);border-radius:16px;padding:14px 18px;margin:0 0 16px;color:var(--color-ink);font-size:13px;background:var(--color-surface-2)}
.toolbar{display:flex;align-items:center;justify-content:space-between;gap:14px;margin:28px 0 14px}
.search-wrap{display:flex;align-items:center;gap:8px}
body:not(.js) .search-wrap,body:not(.js) .js-only{display:none}
#search{background:var(--color-field);border:1px solid var(--color-hairline);border-radius:999px;padding:9px 14px;color:var(--color-ink);font:inherit;font-size:13px;width:236px;max-width:100%}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:16px}
.cap{margin:0;border:1px solid var(--color-hairline);border-radius:16px;background:var(--color-surface-1);overflow:hidden;transition:border-color var(--duration-state) var(--ease-forge)}
.cap:hover{border-color:var(--color-hairline)}
.cap a{display:block;text-decoration:none}
.stage{height:${GALLERY_STAGE_HEIGHT}px;background:var(--color-surface-2);display:flex;align-items:center;justify-content:center;padding:${GALLERY_STAGE_PADDING}px;overflow:hidden}
.stage img{max-width:100%;max-height:100%;object-fit:contain;object-position:top;border-radius:10px}
figcaption{padding:14px;font-size:12px;line-height:1.5;color:var(--color-body)}
figcaption b{display:block;color:var(--color-ink);font-weight:550;overflow-wrap:anywhere}
figcaption .mono{display:block;margin-top:4px;font-size:10px;color:var(--color-muted);overflow-wrap:anywhere}
.cap[data-lens="mobile"] .stage,.cap[data-lens="android"] .stage{height:220px}
.step{border:1px solid var(--color-hairline);border-radius:20px 20px 20px 6px;background:var(--color-surface-2);padding:16px 20px;margin:0 0 12px}
.step header{display:flex;align-items:baseline;gap:10px;margin-bottom:10px}
.step-number{font-variant-numeric:tabular-nums;font-size:11px;color:var(--color-muted);white-space:nowrap}
.step h2{font-size:14px;font-weight:550}
.shots{margin-top:10px;display:flex;flex-wrap:wrap;gap:8px;font-size:12px}
.shots a{color:var(--color-body)}
.status-error .step-number,.status-timeout .step-number,.status-truncated .step-number{color:var(--color-error)}
.empty{padding:28px;text-align:center;color:var(--color-body);border:1px dashed var(--color-hairline);border-radius:20px}
footer{margin-top:36px;padding-top:16px;border-top:1px solid var(--color-hairline);color:var(--color-muted);font-size:11px}
.inspect{display:none}
.inspect:target{display:flex;flex-direction:column;position:fixed;inset:0;z-index:20;background:var(--color-surface-1)}
.inspect-bar,.inspect-foot{display:flex;align-items:center;gap:10px;padding:12px 18px;font-size:12px;color:var(--color-body)}
.inspect-bar{border-bottom:1px solid var(--color-hairline)}
.inspect-foot{border-top:1px solid var(--color-hairline);justify-content:space-between}
.btn{display:inline-flex;align-items:center;min-height:36px;padding:6px 14px;border:1px solid var(--color-hairline);border-radius:999px;background:var(--color-surface-2);color:var(--color-ink);text-decoration:none;font-size:12px;font-weight:500;cursor:pointer;transition:border-color var(--duration-state) var(--ease-forge),color var(--duration-state) var(--ease-forge)}
.btn:hover{border-color:var(--color-hairline);color:var(--color-marble)}
.btn[aria-disabled="true"]{color:var(--color-muted);border-color:var(--color-hairline);cursor:default}
.inspect-bar .grow{margin-left:auto}
.zoom:focus-visible~.inspect-bar label{outline:2px solid var(--color-ember);outline-offset:2px}
.zoom:checked~.inspect-bar label{border-color:var(--color-marble);background:var(--color-marble);color:var(--color-on-marble)}
.inspect-stage{flex:1;min-height:0;overflow:auto;padding:16px;display:flex;justify-content:center;align-items:flex-start;background:var(--color-ground)}
.inspect-stage img{max-width:100%;max-height:100%;object-fit:contain}
.zoom:checked~.inspect-stage{display:block}
.zoom:checked~.inspect-stage img{max-width:none;max-height:none;width:auto}
@media (max-width:900px){.cols{display:block}.sidebar{min-height:0;border-right:0;border-bottom:1px solid var(--color-hairline);display:flex;flex-wrap:wrap;gap:6px;padding:10px 14px}.sidebar .eyebrow,.sidebar hr{display:none}.sidebar label{width:auto;min-height:44px}main{padding:24px 16px 48px}.testimony-hero{grid-template-columns:1fr;gap:16px;padding:20px}.bust{width:96px;height:114px}.toolbar{flex-direction:column;align-items:stretch}#search{width:100%}}
@media (prefers-reduced-motion:reduce){*{transition:none!important}}`;

/** Emitted only when a pointer marker renders, so unmarked reports keep their bytes. */
const MARKER_STYLE = `.marker-input{position:absolute;width:1px;height:1px;opacity:0;pointer-events:none}
.marker-label{margin-right:auto}
.pointer-note{display:block}
.framed{container-type:size}
.image-frame{position:relative;display:block;flex:none;overflow:hidden;width:min(100cqw,calc(100cqh * var(--w) / var(--h)),calc(var(--w) * 1px));aspect-ratio:var(--w) / var(--h)}
.image-frame img{display:block;width:100%;height:100%;max-width:none;max-height:none}
.zoom:checked~.inspect-stage .image-frame{width:calc(var(--w) * 1px)}
.zoom:checked~.inspect-stage .image-frame img{width:100%;height:100%}
.glyph{position:absolute;overflow:visible;pointer-events:none}
.glyph-area{inset:0;width:100%;height:100%}
.glyph-area *{vector-effect:non-scaling-stroke}
.glyph-at{left:var(--x);top:var(--y);transform:translate(-50%,-50%)}
.glyph .h,.glyph .s{fill:none;stroke-linecap:round;stroke-linejoin:round}
.glyph-area .h,.glyph-area .s{stroke-linejoin:miter}
.glyph .h{stroke:${GLYPH_HALO_COLOR};stroke-width:${GLYPH_HALO_WIDTH}px}
.glyph .s{stroke:${GLYPH_COLOR};stroke-width:${GLYPH_STROKE_WIDTH}px}
.glyph .d{stroke-dasharray:${GLYPH_DASH.join(" ")};stroke-linecap:butt}
.glyph .hf{fill:${GLYPH_HALO_COLOR};stroke:${GLYPH_HALO_COLOR};stroke-width:${GLYPH_HALO_WIDTH - GLYPH_STROKE_WIDTH}px;stroke-linejoin:round}
.glyph .f{fill:${GLYPH_COLOR}}
#markers:not(:checked)~.shell .pointer,#markers:not(:checked)~.inspect .pointer{display:none}
`;

function renderMetadata(label: string, value: unknown): string {
  return `<dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd>`;
}

function outcomeStatus(value: unknown): string {
  return value === "pass" || value === "fail" || value === "partial" || value === "blocked"
    ? value
    : "unknown";
}

function textList(value: unknown): string[] {
  return Array.isArray(value) ? value.map((entry) => String(entry)) : [];
}

function sortOutcomes(outcomes: readonly EvidenceOutcomeRecord[]): EvidenceOutcomeRecord[] {
  return outcomes
    .map((outcome, index) => ({ outcome, index }))
    .sort((left, right) => {
      const byTime = compareText(
        String(left.outcome.recordedAt),
        String(right.outcome.recordedAt),
      );
      if (byTime !== 0) return byTime;
      const byName = compareText(
        String(left.outcome.scenario),
        String(right.outcome.scenario),
      );
      return byName !== 0 ? byName : left.index - right.index;
    })
    .map(({ outcome }) => outcome);
}

function deviceLens(device: EvidenceDevice | undefined): Lens {
  const kind = deviceKind(device?.kind);
  if (kind === "emulator") return "android";
  return kind === "mobile-emulation" || kind === "physical" ? "mobile" : "desktop";
}

function actionLens(action: EvidenceAction, fallback: Lens): Lens {
  const tool = String(action.tool);
  if (tool.startsWith("android_")) return "android";
  if (tool.startsWith("desktop_")) return "desktop";
  return fallback;
}

function shortText(value: string, limit = 120): string {
  return value.length <= limit ? value : `${value.slice(0, limit)}…`;
}

/**
 * The search index is matched case-insensitively, so it must be redacted
 * before it is lowercased: several credential patterns are case-sensitive and
 * would survive a lowercase-first pass.
 */
function searchAttribute(parts: readonly string[]): string {
  return escapeHtml(parts.map(safeText).join(" ").toLowerCase());
}

const DEVICE_KINDS: ReadonlySet<string> = new Set([
  "desktop",
  "mobile-emulation",
  "physical",
  "emulator",
  "unknown",
]);

/**
 * Device metadata arrives from a journal on disk, so every field is validated
 * at runtime. Anything malformed renders as "unknown" rather than crashing the
 * finalizer or printing a half-value.
 */
function deviceKind(value: unknown): string {
  return typeof value === "string" && DEVICE_KINDS.has(value) ? value : "unknown";
}

function positiveInteger(value: unknown): boolean {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function viewportText(value: unknown): string {
  if (typeof value !== "object" || value === null) return "unknown";
  const { width, height } = value as { width?: unknown; height?: unknown };
  return positiveInteger(width) && positiveInteger(height)
    ? `${String(width)}x${String(height)}`
    : "unknown";
}

function numberText(value: unknown): string {
  return typeof value === "number" && Number.isFinite(value)
    ? String(value)
    : "unknown";
}

function booleanText(value: unknown): string {
  if (value === true) return "yes";
  return value === false ? "no" : "unknown";
}

function stringText(value: unknown): string {
  return typeof value === "string" && value.trim() !== "" ? value : "unknown";
}

function renderSummaryPair(label: string, value: unknown): string {
  const unknown = value === "unknown";
  return `<div class="meta-pair${unknown ? " is-unknown" : ""}">${renderMetadata(label, value)}</div>`;
}

function deviceRows(device: EvidenceDevice | undefined): string {
  const fields = (device ?? {}) as Record<string, unknown>;
  return [
    renderSummaryPair("Device", deviceKind(fields.kind)),
    renderSummaryPair("Viewport", viewportText(fields.viewport)),
    renderSummaryPair("Image", viewportText(fields.image)),
    renderSummaryPair("Scale", numberText(fields.scale)),
    renderSummaryPair("Coordinates", stringText(fields.coordinateSpace)),
    renderSummaryPair("Touch", booleanText(fields.touch)),
    renderSummaryPair("Browser", stringText(fields.browser)),
    renderSummaryPair("Platform", stringText(fields.platform)),
  ].join("");
}

function summaryBustMood(
  manifest: RunManifest,
  latest: EvidenceOutcomeRecord | undefined,
): TestimonyBustMood {
  const status = latest === undefined ? "none" : outcomeStatus(latest.status);
  if (status === "fail" || status === "blocked") return "needs-you";
  if (manifest.status === "orphaned" || manifest.evidenceRecovery !== undefined) return "needs-you";
  return "idle";
}

function renderSummary(
  manifest: RunManifest,
  latest: EvidenceOutcomeRecord | undefined,
): string {
  const bust = renderTestimonyBust(summaryBustMood(manifest, latest));
  const pairs = [
    renderSummaryPair("Project", manifest.slug),
    renderSummaryPair("Status", manifest.status),
    renderSummaryPair("Created", manifest.createdAt),
    renderSummaryPair("Session", manifest.sessionId ?? "unknown"),
    deviceRows(manifest.device),
    renderSummaryPair("Revision", stringText(latest?.revision)),
    renderSummaryPair("Scenario", stringText(latest?.scenario)),
  ].join("");
  return `<section class="panel testimony-hero" aria-label="Run summary">
${bust}
<div class="hero-body"><span class="eyebrow">Evidence testimony</span>
<h1>Run ${escapeHtml(manifest.runId)}</h1>
<dl class="meta-grid">${pairs}</dl></div>
</section>`;
}

function renderOutcome(outcome: EvidenceOutcomeRecord, index: number): string {
  const status = outcomeStatus(outcome.status);
  const limitations = textList(outcome.limitations);
  const steps = textList(outcome.steps);
  const inspected = textList(outcome.inspectedScreenshots).length;
  const detail = [
    renderMetadata("Recorded", outcome.recordedAt),
    renderMetadata("Revision", stringText(outcome.revision)),
    renderMetadata("Inspected captures", inspected),
  ].join("");
  const notes =
    outcome.notes === undefined
      ? ""
      : `<p>${escapeHtml(outcome.notes)}</p>`;
  const stepList =
    steps.length === 0
      ? ""
      : `<ul>${steps.map((step) => `<li>${escapeHtml(step)}</li>`).join("")}</ul>`;
  const limitationList =
    limitations.length === 0
      ? `<p>Limitations: none recorded.</p>`
      : `<p>Limitations</p><ul>${limitations.map((entry) => `<li>${escapeHtml(entry)}</li>`).join("")}</ul>`;
  return `<section class="panel outcome s-${status}" data-scenario="${index}">
<h2><span class="pill">${escapeHtml(OUTCOME_LABELS[status] ?? "Unknown")}</span> ${escapeHtml(outcome.scenario)}</h2>
<p>${escapeHtml(OUTCOME_NOTE[status] ?? OUTCOME_NOTE.unknown)}</p>
<dl>${detail}</dl>${notes}${stepList}${limitationList}
</section>`;
}

function renderOutcomes(outcomes: readonly EvidenceOutcomeRecord[]): string {
  if (outcomes.length === 0) {
    return `<section class="panel outcome s-none" aria-label="Acceptance outcome">
<h2><span class="pill">Not recorded</span> Acceptance outcome</h2>
<p>${NO_OUTCOME}</p>
</section>`;
  }
  return outcomes.map(renderOutcome).join("\n");
}

function renderWarnings(
  manifest: RunManifest,
  records: readonly EvidenceRecord[],
): string {
  const warnings: string[] = [];
  const recovery = recoveryWarning(manifest, records);
  if (recovery !== "") warnings.push(recovery);
  if (records.some(isTruncationRecord)) warnings.push(TRUNCATED_RUN);
  if (records.length === 0) warnings.push(EMPTY_RUN);
  return warnings
    .map((warning) => `<p class="warn">${escapeHtml(warning)}</p>`)
    .join("\n");
}

interface Capture {
  id: string;
  step: number;
  title: string;
  path: string;
  status: string;
  target: string;
  lens: Lens;
  scenarios: number[];
  search: string;
  marker?: PointerGlyph;
}

/** Actual PNG sizes by capture path; a capture without one is never marked. */
type ImageSizes = ReadonlyMap<string, Readonly<PngSize>>;

function captureScenarios(
  relative: string,
  outcomes: readonly EvidenceOutcomeRecord[],
): number[] {
  const matched: number[] = [];
  outcomes.forEach((outcome, index) => {
    if (textList(outcome.inspectedScreenshots).includes(relative)) {
      matched.push(index);
    }
  });
  return matched;
}

function collectCaptures(
  ordered: readonly TimelineRecord[],
  safeScreenshots: ReadonlySet<string>,
  outcomes: readonly EvidenceOutcomeRecord[],
  fallback: Lens,
  imageSizes: ImageSizes = new Map(),
): Capture[] {
  const glyphs = runPointerGlyphs(ordered, imageSizes);
  const captures: Capture[] = [];
  ordered.forEach((record, index) => {
    if (isTruncationRecord(record)) return;
    const step = index + 1;
    const lens = actionLens(record, fallback);
    const title = actionTitle(record);
    const target =
      record.target === undefined ? "" : shortText(stableJson(record.target));
    (record.artifacts ?? [])
      .filter((artifact) => safeScreenshots.has(artifact))
      .forEach((artifact, position) => {
        const marker = glyphs.get(artifact);
        captures.push({
          ...(marker === undefined ? {} : { marker }),
          id: `cap-${step}-${position + 1}`,
          step,
          title,
          path: artifact,
          status: safeText(record.status),
          target,
          lens,
          scenarios: captureScenarios(artifact, outcomes),
          search: searchAttribute([
            `step ${step}`,
            title,
            artifact,
            safeText(record.status),
            target,
          ]),
        });
      });
  });
  return captures;
}

/**
 * `data-scenario` is always emitted, empty included: the scenario rules hide
 * everything carrying the attribute without the selected index, so an omitted
 * attribute would leave unassigned captures visible under every scenario.
 */
function filterAttributes(lens: Lens, scenarios: readonly number[]): string {
  return ` data-lens="${lens}" data-scenario="${escapeHtml(scenarios.join(" "))}"`;
}

function imageSource(capture: Capture, share?: ShareImages): string {
  return share === undefined
    ? `src="${escapeHtml(capture.path)}"`
    : `data-img="${share.hashes.get(capture.path)!}"`;
}

function captureDescription(capture: Capture): string {
  return capture.step === 0 ? "Recorded screenshot" : `Capture for step ${capture.step}`;
}

function captureHeading(capture: Capture): string {
  const title = escapeHtml(capture.title);
  return capture.step === 0 ? title : `Step ${capture.step} · ${title}`;
}

function captureAlt(capture: Capture): string {
  const description = captureDescription(capture);
  return description === capture.title ? escapeHtml(description) : `${description}, ${escapeHtml(capture.title)}`;
}

/** Fixed precision keeps output stable. */
function decimal(value: number): string {
  return String(Number(value.toFixed(4)));
}

function percent(value: number, size: number): string {
  return `${decimal(value / size * 100)}%`;
}

/** Each part draws its halo, then its stroke, in the glyph's order. */
function stroked(tag: string, attributes: string, dashed: boolean): string {
  const dash = dashed ? " d" : "";
  return `<${tag} class="h${dash}" ${attributes}/><${tag} class="s${dash}" ${attributes}/>`;
}

function filled(tag: string, attributes: string): string {
  return `<${tag} class="hf" ${attributes}/><${tag} class="f" ${attributes}/>`;
}

/** Capture-pixel parts scale with the image; strokes keep their display width. */
function areaPart(glyph: PointerGlyph, body: string): string {
  return `<svg class="pointer glyph glyph-area" viewBox="0 0 ${glyph.width} ${glyph.height}" preserveAspectRatio="none" aria-hidden="true" focusable="false">${body}</svg>`;
}

/** Display-pixel parts keep their size on screen, centred on a capture point. */
function anchoredPart(glyph: PointerGlyph, at: GlyphPoint, reach: number, body: string): string {
  const extent = Math.ceil(reach + GLYPH_HALO_WIDTH / 2);
  const side = 2 * extent;
  return `<svg class="pointer glyph glyph-at" style="--x:${percent(at.x, glyph.width)};--y:${percent(at.y, glyph.height)}" width="${side}" height="${side}" viewBox="${-extent} ${-extent} ${side} ${side}" aria-hidden="true" focusable="false">${body}</svg>`;
}

/** Tip `offset` along the direction; base `size` behind it and `size` wide. */
function arrowPoints(dx: number, dy: number, offset: number, size: number): string {
  const length = Math.hypot(dx, dy);
  const [ux, uy] = [dx / length, dy / length];
  const base = offset - size;
  const corners: Array<[number, number]> = [
    [ux * offset, uy * offset],
    [ux * base - uy * size / 2, uy * base + ux * size / 2],
    [ux * base + uy * size / 2, uy * base - ux * size / 2],
  ];
  return corners.map(([x, y]) => `${decimal(x)},${decimal(y)}`).join(" ");
}

/** An I-beam: a stem `size` tall with serifs half as wide. */
function caretPath(size: number): string {
  const [half, serif] = [decimal(size / 2), decimal(size / 4)];
  return `M-${serif} -${half}H${serif}M0 -${half}V${half}M-${serif} ${half}H${serif}`;
}

function partHtml(glyph: PointerGlyph, part: GlyphPart): string {
  switch (part.shape) {
    case "line":
      return areaPart(glyph, stroked("line", `x1="${decimal(part.from.x)}" y1="${decimal(part.from.y)}" x2="${decimal(part.to.x)}" y2="${decimal(part.to.y)}"`, part.dashed));
    case "box":
      return areaPart(glyph, stroked("rect", `x="${part.x}" y="${part.y}" width="${part.width}" height="${part.height}"`, part.dashed));
    case "ring":
      return anchoredPart(glyph, part.at, part.radius, stroked("circle", `r="${decimal(part.radius)}"`, part.dashed));
    case "dot":
      return anchoredPart(glyph, part.at, part.radius, filled("circle", `r="${decimal(part.radius)}"`));
    case "arrow":
      return anchoredPart(glyph, part.at, Math.abs(part.offset) + part.size, filled("polygon", `points="${arrowPoints(part.dx, part.dy, part.offset, part.size)}"`));
    case "caret":
      return anchoredPart(glyph, part.at, part.size / 2, stroked("path", `d="${caretPath(part.size)}"`, false));
  }
}

/** The word that goes with the red of a step that did not finish. */
function failedStep(status: string): string {
  return status === "error" || status === "timeout" ? ` · ${status}` : "";
}

/** Image plus overlay; an unmarked capture keeps its original bare markup. */
function framedImage(capture: Capture, image: string): string {
  const marker = capture.marker;
  if (marker === undefined) return image;
  const parts = marker.parts.map((part) => partHtml(marker, part)).join("");
  return `<span class="image-frame${marker.state === "attempted" ? " attempted" : ""}" style="--w:${marker.width};--h:${marker.height}">${image}${parts}</span>`;
}

function stageClass(base: string, capture: Capture): string {
  return capture.marker === undefined ? base : `${base} framed`;
}

function markerNote(capture: Capture, className: string): string {
  return capture.marker === undefined ? "" : `<span class="${className}">${escapeHtml(capture.marker.label)}</span>`;
}

function renderCapture(capture: Capture, share?: ShareImages): string {
  return `<figure class="cap"${filterAttributes(capture.lens, capture.scenarios)} data-search="${capture.search}">
<a href="#${capture.id}" aria-label="${capture.step === 0 ? "Inspect capture" : `Inspect step ${capture.step} capture`} ${escapeHtml(capture.path)}">
<span class="${stageClass("stage", capture)}">${framedImage(capture, `<img ${imageSource(capture, share)} alt="${captureAlt(capture)}" loading="lazy">`)}</span>
<figcaption><b>${captureHeading(capture)}</b><span class="mono">${escapeHtml(capture.status)} · ${escapeHtml(capture.path)}</span>${capture.target === "" ? "" : `<span class="mono">${escapeHtml(capture.target)}</span>`}${markerNote(capture, "mono")}</figcaption>
</a></figure>`;
}

function browseLink(target: Capture | undefined, next: boolean): string {
  const label = next ? "Next" : "Previous";
  const className = next ? "go-next" : "go-prev";
  if (target === undefined) {
    return `<span class="btn ${className}" aria-disabled="true">${label}</span>`;
  }
  return `<a class="btn ${className}" href="#${target.id}">${label}</a>`;
}

function renderInspect(captures: readonly Capture[], index: number, share?: ShareImages): string {
  const capture = captures[index]!;
  return `<section class="inspect" id="${capture.id}" aria-label="${captureDescription(capture)}">
<input type="checkbox" class="zoom" id="zoom-${capture.id}">
<div class="inspect-bar"><span class="mono">${captureHeading(capture)} · ${escapeHtml(capture.path)}${markerNote(capture, "pointer-note")}</span>
<label class="btn grow" for="zoom-${capture.id}">Actual size</label>
${share === undefined ? `<a class="btn" href="${escapeHtml(capture.path)}">Open original</a>` : ""}
<a class="btn" href="#captures">Close</a></div>
<div class="${stageClass("inspect-stage", capture)}">${framedImage(capture, `<img ${imageSource(capture, share)} alt="${captureAlt(capture)}">`)}</div>
<div class="inspect-foot">${browseLink(captures[index - 1], false)}<span class="mono">${index + 1} / ${captures.length}</span>${browseLink(captures[index + 1], true)}</div>
</section>`;
}

function renderStep(
  record: TimelineRecord,
  step: number,
  captures: readonly Capture[],
  fallback: Lens,
  share = false,
): string {
  if (isTruncationRecord(record)) {
    return `<article class="step status-truncated" data-search="${searchAttribute([`step ${step}`, "evidence truncated"])}">
<header><span class="step-number">Step ${step}</span><h2>Evidence truncated</h2></header>
<dl>${renderMetadata("Recorded", record.recordedAt)}${renderMetadata("Bytes", `${record.bytes} / ${record.maxBytes}`)}</dl>
</article>`;
  }
  const metadata = [
    renderMetadata("Started", record.startedAt),
    renderMetadata("Status", record.status),
  ];
  if (record.sessionId !== undefined) {
    metadata.push(renderMetadata("Session", record.sessionId));
  }
  if (record.durationMs !== undefined) {
    metadata.push(renderMetadata("Duration", `${record.durationMs} ms`));
  }
  if (record.target !== undefined) {
    metadata.push(renderMetadata("Target", stableJson(record.target)));
  }
  if (record.error !== undefined) {
    metadata.push(renderMetadata("Error", record.error));
  }
  const textSummaries = (record.textArtifacts ?? []).map((item) =>
    item.status === "captured"
      ? `${item.origin} (${item.kind}, ${item.format ?? "text"}): ${item.path ?? ""}`
      : `${item.origin} (${item.kind}): unavailable (${item.reason ?? "unavailable"})`,
  );
  if (textSummaries.length > 0) {
    metadata.push(renderMetadata("Text artifacts", textSummaries.join("; ")));
  }
  const video = actionVideo(record);
  if (video !== undefined) metadata.push(renderMetadata("Video", video.ending));
  const mine = captures.filter((capture) => capture.step === step);
  const shots =
    mine.length === 0
      ? ""
      : `<p class="shots">${mine.map((capture) => `<a href="#${capture.id}">${escapeHtml(capture.path)}</a>`).join("")}</p>`;
  const videoLink =
    video === undefined
      ? ""
      : share
        ? `<p class="shots"><span>${escapeHtml(video.path)} (not included in standalone share report)</span></p>`
        : `<p class="shots"><a href="${escapeHtml(video.path)}">${escapeHtml(video.path)}</a></p>`;
  const scenarios = [...new Set(mine.flatMap((capture) => capture.scenarios))].sort(
    (left, right) => left - right,
  );
  const search = searchAttribute([
    `step ${step}`,
    actionTitle(record),
    safeText(record.status),
    record.target === undefined ? "" : stableJson(record.target),
    record.error === undefined ? "" : safeText(record.error),
    ...mine.map((capture) => capture.path),
  ]);
  return `<article class="step status-${escapeHtml(record.status)}"${filterAttributes(actionLens(record, fallback), scenarios)} data-search="${search}">
<header><span class="step-number">Step ${step}${failedStep(record.status)}</span><h2>${escapeHtml(actionTitle(record))}</h2></header>
<dl>${metadata.join("")}</dl>${shots}${videoLink}
</article>`;
}

function lensRadios(): string {
  const rows = [
    `<input type="radio" class="lens-input" name="lens" id="lens-all" checked>`,
  ];
  for (const [lens] of LENS_LABELS) {
    rows.push(`<input type="radio" class="lens-input" name="lens" id="lens-${lens}">`);
  }
  return rows.join("");
}

function activeRules(id: string): string {
  return (
    `#${id}:checked~.shell label[for="${id}"]{background:var(--color-marble);` +
    `border-color:var(--color-marble);color:var(--color-on-marble)}` +
    `#${id}:checked~.shell label[for="${id}"] .count{color:rgba(10,10,11,.68)}` +
    `#${id}:focus-visible~.shell label[for="${id}"]{outline:2px solid var(--color-ember);outline-offset:2px}`
  );
}

function lensRules(): string {
  return [
    activeRules("lens-all"),
    ...LENS_LABELS.map(
      ([lens]) =>
        `#lens-${lens}:checked~.shell [data-lens]:not([data-lens="${lens}"]){display:none}` +
        activeRules(`lens-${lens}`),
    ),
  ].join("");
}

function scenarioRules(count: number): string {
  if (count === 0) return "";
  const rules: string[] = [activeRules("scn-all")];
  for (let index = 0; index < count; index += 1) {
    rules.push(
      `#scn-${index}:checked~.shell [data-scenario]:not([data-scenario~="${index}"]){display:none}` +
        activeRules(`scn-${index}`),
    );
  }
  return rules.join("");
}

function lensButtons(captures: readonly Capture[]): string {
  const buttons = [
    `<label for="lens-all" data-for-lens>All<span class="count">${captures.length}</span></label>`,
  ];
  for (const [lens, label] of LENS_LABELS) {
    const count = captures.filter((capture) => capture.lens === lens).length;
    buttons.push(
      `<label for="lens-${lens}" data-for-lens>${label}<span class="count">${count}</span></label>`,
    );
  }
  return buttons.join("");
}

function scenarioButtons(
  outcomes: readonly EvidenceOutcomeRecord[],
  captures: readonly Capture[],
): string {
  if (outcomes.length < 2) return "";
  const buttons = [`<label for="scn-all">All scenarios<span class="count">${captures.length}</span></label>`];
  outcomes.forEach((outcome, index) => {
    const count = captures.filter((capture) =>
      capture.scenarios.includes(index),
    ).length;
    buttons.push(
      `<label for="scn-${index}">${escapeHtml(outcome.scenario)}<span class="count">${count}</span></label>`,
    );
  });
  return `<hr><span class="eyebrow">Scenario</span>${buttons.join("")}`;
}

function scenarioRadios(outcomes: readonly EvidenceOutcomeRecord[]): string {
  if (outcomes.length < 2) return "";
  const rows = [`<input type="radio" class="scn-input" name="scn" id="scn-all" checked>`];
  outcomes.forEach((_outcome, index) => {
    rows.push(`<input type="radio" class="scn-input" name="scn" id="scn-${index}">`);
  });
  return rows.join("");
}

/** The exact CSP the report carries, with the pinned script hash. */
export function reportContentSecurityPolicy(script: string = REPORT_SCRIPT, share = false): string {
  const digest = createHash("sha256").update(script, "utf8").digest("base64");
  // frame-ancestors is ignored in <meta>-delivered CSP, so it is deliberately absent.
  return `default-src 'none'; img-src ${share ? "data:" : "'self' data:"}; style-src 'unsafe-inline'; script-src 'sha256-${digest}'; base-uri 'none'; form-action 'none'`;
}

function appendShareCaptures(
  captures: Capture[], share: ShareImages, outcomes: readonly EvidenceOutcomeRecord[], fallback: Lens,
): void {
  for (const relative of share.hashes.keys()) {
    if (captures.some((capture) => capture.path === relative)) continue;
    captures.push({
      id: `cap-artifact-${captures.length + 1}`, step: 0, title: "Recorded screenshot",
      path: relative, status: "recorded", target: "", lens: fallback,
      scenarios: captureScenarios(relative, outcomes), search: searchAttribute([relative]),
    });
  }
}

export function renderEvidenceHtml(
  manifest: RunManifest,
  records: readonly EvidenceRecord[],
  safeScreenshots: ReadonlySet<string> = new Set(),
  share?: ShareImages,
  imageSizes?: ImageSizes,
): string {
  const outcomes = sortOutcomes(records.filter(isOutcomeRecord));
  const ordered = timelineRecords(records);
  const fallback = deviceLens(manifest.device);
  const captures = collectCaptures(ordered, safeScreenshots, outcomes, fallback, imageSizes);
  if (share !== undefined) appendShareCaptures(captures, share, outcomes, fallback);
  const script = share === undefined ? REPORT_SCRIPT : SHARE_REPORT_SCRIPT;
  const steps = ordered
    .map((record, index) => renderStep(record, index + 1, captures, fallback, share !== undefined))
    .join("\n");
  const gallery =
    captures.length === 0
      ? `<p class="empty">${share === undefined ? "No screenshots were captured in this run." : "No screenshots are included in this file. See Not included below."}</p>`
      : `<div class="grid">${captures.map((capture) => renderCapture(capture, share)).join("\n")}</div>`;
  const inspects = captures
    .map((_capture, index) => renderInspect(captures, index, share))
    .join("\n");
  const marked = captures.some((capture) => capture.marker !== undefined);

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${reportContentSecurityPolicy(script, share !== undefined)}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Pickforge Brontes run ${escapeHtml(manifest.runId)}</title>
<style>
${REPORT_STYLE}
${share === undefined ? "" : "body.js .no-js{display:none}\n"}${marked ? MARKER_STYLE + activeRules("markers") : ""}${lensRules()}${scenarioRules(outcomes.length < 2 ? 0 : outcomes.length)}
</style>
</head>
<body>
${lensRadios()}${scenarioRadios(outcomes)}${marked ? `<input type="checkbox" class="marker-input" id="markers" checked>` : ""}
<div class="shell">
<header class="topbar">${REPORT_MARK_SVG}<span class="brand">PICKFORGE BRONTES <span>/ EVIDENCE</span></span></header>
<div class="cols">
<nav class="sidebar" aria-label="Capture filters">
<span class="eyebrow">Device</span>
${lensButtons(captures)}${scenarioButtons(outcomes, captures)}
</nav>
<main>
${renderSummary(manifest, outcomes.at(-1))}
${renderOutcomes(outcomes)}
${renderWarnings(manifest, ordered)}
<div class="toolbar"><h2 id="captures">Captures <span class="count js-only"><span id="match-count">${captures.length}</span> shown</span></h2>${marked ? `<label class="btn marker-label" for="markers">Pointer markers</label>` : ""}
<span class="search-wrap"><label class="eyebrow" for="search">Search</label><input id="search" type="search" placeholder="Filter captures and steps"></span></div>
${share === undefined ? "" : `<p class="warn no-js">JavaScript is required to display embedded captures. Report text remains readable.</p>\n`}${gallery}
<p class="empty js-only" id="no-match" role="status" hidden>Nothing matches the current search and filters.</p>
<div class="toolbar"><h2 id="timeline">Timeline</h2></div>
<section aria-label="Action timeline">
${steps === "" ? `<p class="empty">No actions recorded.</p>` : steps}
</section>
${share === undefined ? `<footer>Saved evidence for run ${escapeHtml(manifest.runId)}. Captures are files in this directory; the journal in actions.jsonl stays authoritative.</footer>` : renderShareFooter(share)}
</main>
</div>
</div>
${inspects}
${share === undefined ? "" : `<script type="application/json" id="image-data">${JSON.stringify(share.payloads)}</script>\n`}<script>${script}</script>
</body>
</html>
`;
}

function renderShareFooter(share: ShareImages): string {
  const omissions = [...share.omitted].map(([relative, reason]) =>
    `<li>${escapeHtml(relative)}: ${escapeHtml(reason)}</li>`,
  ).join("");
  return `<footer>This file is self-contained. ${share.hashes.size} capture file(s) embedded as ${Object.keys(share.payloads).length} unique image(s), ${formatShareBytes(share.bytes)} before base64 encoding. Full resolution is preserved. Limits: ${MAX_SHARE_IMAGE_BYTES / (1024 * 1024)} MiB per image and ${MAX_SHARE_TOTAL_BYTES / (1024 * 1024)} MiB total. ${omissions === "" ? "Not included: none." : `Not included:<ul>${omissions}</ul>`} report.html, manifest.json and actions.jsonl are not included as attachments. Original screenshots, manifest.json and actions.jsonl remain the authoritative evidence.</footer>`;
}

/** Embed one image or record why not; returns the size of any fully valid PNG, embedded or not. */
function includeShareImage(
  share: ShareImages, relative: string, bytes: Buffer,
): PngSize | undefined {
  const omitted = share.omitted;
  const hash = createHash("sha256").update(bytes).digest("hex");
  if (share.payloads[hash] !== undefined) {
    // Identical bytes already passed full validation.
    share.hashes.set(relative, hash);
    return headerSize(bytes);
  }
  if (!bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    omitted.set(relative, "Unsupported image; PNG signature missing");
    return undefined;
  }
  const size = completePngSize(bytes);
  if (size === undefined) {
    omitted.set(relative, "Incomplete or corrupt PNG");
    return undefined;
  }
  if (share.bytes + bytes.length > MAX_SHARE_TOTAL_BYTES) {
    omitted.set(relative, `Over total image cap (${formatShareBytes(MAX_SHARE_TOTAL_BYTES)})`);
    return size;
  }
  // Base64 bypasses text redaction: altering it would corrupt evidence.
  share.payloads[hash] = bytes.toString("base64");
  share.bytes += bytes.length;
  share.hashes.set(relative, hash);
  return size;
}

/** Embed one candidate or record why not; any fully valid PNG also records its actual size. */
async function addShareCandidate(
  share: ShareImages, screenshots: DirHandle | undefined, relative: string, sizes: Map<string, PngSize>,
): Promise<void> {
  try {
    const candidate = await readShareScreenshot(screenshots, relative);
    if (typeof candidate === "string") {
      share.omitted.set(relative, candidate);
      return;
    }
    const size = includeShareImage(share, relative, candidate);
    if (size !== undefined) sizes.set(relative, size);
  } catch {
    share.omitted.set(relative, "File unreadable, changed, or unsafe during bounded read");
  }
}

/** Read original bytes through the held screenshot directory, never a caller path. */
async function collectShareImages(
  runDir: DirHandle, manifest: RunManifest, records: readonly EvidenceRecord[], sizes: Map<string, PngSize>,
): Promise<ShareImages> {
  const share: ShareImages = { hashes: new Map(), payloads: {}, bytes: 0, omitted: new Map() };
  const candidates = new Set([
    ...manifest.artifacts.map((artifact) => artifact.path),
    ...records.flatMap((record) => isTruncationRecord(record) ? []
      : isOutcomeRecord(record) ? textList(record.inspectedScreenshots) : record.artifacts ?? []),
  ]);
  const screenshots = await openScreenshotsDir(runDir).catch(() => undefined);
  try {
    for (const relative of candidates) {
      // Generated context is already rendered as text, not an external attachment.
      if ([EVIDENCE_REPORT, EVIDENCE_SHARE_REPORT, EVIDENCE_ACTION_LOG, "manifest.json"].includes(relative)) continue;
      await addShareCandidate(share, screenshots, relative, sizes);
    }
  } finally {
    await screenshots?.close().catch(() => {});
  }
  return share;
}

async function collectSafeScreenshots(
  runDir: DirHandle,
  records: readonly EvidenceRecord[],
): Promise<Set<string>> {
  const safe = new Set<string>();
  const screenshots = await openScreenshotsDir(runDir);
  if (screenshots === undefined) return safe;
  const candidates = new Set(
    records.flatMap((record) =>
      isTruncationRecord(record) || isOutcomeRecord(record) ? [] : (record.artifacts ?? []),
    ),
  );
  try {
    for (const relative of candidates) {
      if (!safeScreenshotPath(relative)) continue;
      const name = relative.slice("screenshots/".length);
      const stat = await screenshots.lstatChild(name);
      if (stat?.isFile() === true && !stat.isSymbolicLink() && stat.nlink === 1) safe.add(relative);
    }
  } finally {
    await screenshots.close().catch(() => {});
  }
  return safe;
}

function artifactPathParts(relative: string): string[] | undefined {
  const parts = relative.split("/");
  if (parts.length === 0 || parts.length > 2) return undefined;
  try {
    for (const part of parts) assertSafeEntryName(part, "artifact name");
  } catch {
    return undefined;
  }
  return parts;
}

async function regularArtifact(
  runDir: DirHandle,
  relative: string,
): Promise<boolean> {
  const parts = artifactPathParts(relative);
  if (parts === undefined) return false;
  let dir = runDir;
  try {
    if (parts.length === 2) {
      const stat = await runDir.lstatChild(parts[0]!);
      if (stat?.isDirectory() !== true || stat.isSymbolicLink()) return false;
      dir = await runDir.openChild(parts[0]!);
    }
    const stat = await dir.lstatChild(parts.at(-1)!);
    return stat?.isFile() === true && !stat.isSymbolicLink() && stat.nlink === 1;
  } finally {
    if (dir !== runDir) await dir.close();
  }
}

async function evidenceInventory(
  dir: DirHandle,
  manifest: RunManifest,
  records: readonly EvidenceRecord[],
): Promise<RunArtifact[]> {
  const candidates = new Map(
    manifest.artifacts.map((artifact) => [artifact.path, artifact]),
  );
  for (const record of records) {
    if (isTruncationRecord(record) || isOutcomeRecord(record)) continue;
    for (const relative of record.artifacts ?? []) {
      candidates.set(relative, {
        type: safeScreenshotPath(relative) ? "screenshot" : "other",
        name: path.basename(relative),
        path: relative,
        createdAt: record.startedAt,
      });
    }
  }
  candidates.set(EVIDENCE_ACTION_LOG, {
    type: "log",
    name: EVIDENCE_ACTION_LOG,
    path: EVIDENCE_ACTION_LOG,
    createdAt: manifest.createdAt,
  });
  candidates.set(EVIDENCE_REPORT, {
    type: "report",
    name: EVIDENCE_REPORT,
    path: EVIDENCE_REPORT,
    createdAt: manifest.createdAt,
  });
  candidates.set(EVIDENCE_SHARE_REPORT, {
    type: "report", name: EVIDENCE_SHARE_REPORT, path: EVIDENCE_SHARE_REPORT,
    createdAt: manifest.createdAt,
  });
  const artifacts: RunArtifact[] = [];
  for (const artifact of candidates.values()) {
    if (
      artifact.path === EVIDENCE_REPORT || artifact.path === EVIDENCE_SHARE_REPORT ||
      await regularArtifact(dir, artifact.path)
    ) {
      artifacts.push(artifact);
    }
  }
  return artifacts;
}

/** @internal Caller holds the journal lock and the verified run descriptor. */
export async function writeEvidenceReportIn(
  runDir: DirHandle,
  manifest: RunManifest,
  records: readonly EvidenceRecord[],
): Promise<void> {
  const safeScreenshots = await collectSafeScreenshots(runDir, records);
  // One full PNG validation pass gives marker sizes to both reports.
  const sizes = new Map<string, PngSize>();
  const share = await collectShareImages(runDir, manifest, records, sizes);
  manifest.artifacts = await evidenceInventory(runDir, manifest, records);
  if (manifest.evidenceRecovery === "corrupt" || manifest.evidenceRecovery === "missing") {
    delete manifest.evidenceTruncated;
  } else {
    manifest.evidenceTruncated = records.some(isTruncationRecord);
  }
  const html = renderEvidenceHtml(manifest, records, safeScreenshots, undefined, sizes);
  await runDir.writeFileAtomic(EVIDENCE_SHARE_REPORT, renderEvidenceHtml(manifest, records, new Set(share.hashes.keys()), share, sizes));
  await runDir.writeFileAtomic(EVIDENCE_REPORT, html);
  await runDir.writeFileAtomic(
    "manifest.json", `${JSON.stringify(manifest, null, 2)}\n`,
  );
}

export async function writeEvidenceReport(
  run: RunHandle,
  manifest: RunManifest = run.manifest,
): Promise<string> {
  if (!(run instanceof RunHandle)) {
    throw new RunStorageAccessError(
      "writeEvidenceReport requires a verified RunHandle; run directory paths are refused",
    );
  }
  if (!isEvidenceRun(manifest)) {
    throw new Error(`Run ${manifest.runId} is not an evidence run`);
  }
  if (manifest.runId !== run.runId) {
    throw new RunStorageAccessError(
      `Refusing report manifest ${manifest.runId} for run ${run.runId}`,
    );
  }
  await withBoundRunDir(run.binding, (runDir) =>
    withJournalLock(runDir, async () => {
      const fresh = await readEvidenceManifestIn(runDir);
      const records = await readActionsIn(runDir);
      await writeEvidenceReportIn(runDir, fresh, records);
      Object.assign(manifest, fresh);
    }),
  );
  return path.join(run.dir, EVIDENCE_REPORT);
}
