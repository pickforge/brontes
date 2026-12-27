import { createHash } from "node:crypto";
import { compactUiTree, limitRawUiTree } from "@pickforge/lab-android";
import { redactSecrets } from "@pickforge/lab-core";
import type { ToolReport } from "../context.js";

export interface UiTreeArgs {
  raw?: boolean;
  maxChars?: number;
  accessibility?: boolean;
  /** Digest of the last tree the caller read. */
  known?: string;
}

type UiTreeObservation = ReturnType<typeof limitRawUiTree> | ReturnType<typeof compactUiTree>;

/** The bounded, redacted view of a UI hierarchy that a tool may return. */
export function observeUiTree(xml: string, density: number | null, args: UiTreeArgs): UiTreeObservation {
  return args.raw
    ? limitRawUiTree(redactSecrets(xml, { preserveXmlPasswordFlags: true }), args.maxChars)
    : compactUiTree(xml, {
        maxChars: args.maxChars,
        redact: redactSecrets,
        density,
        accessibility: args.accessibility ?? true,
      });
}

export function uiTreeText(observation: UiTreeObservation): string {
  return "xml" in observation ? observation.xml : observation.tree;
}

export function uiTreeReport(
  observation: UiTreeObservation,
  target: Record<string, unknown>,
  density: number | null,
  opts: { known?: string; extra?: Record<string, unknown> } = {},
): ToolReport {
  const raw = "xml" in observation;
  const summary = { ...target, format: raw ? "raw" : "compact", density };
  const digest = createHash("sha256").update(JSON.stringify([summary, observation])).digest("hex");
  const data = { ...summary, digest, truncated: observation.truncated, ...opts.extra };
  if (opts.known === digest) return { data: { ...data, unchanged: true } };
  if (raw) return { data: { ...data, ...observation } };
  const { tree, ...compact } = observation;
  return {
    data: { ...data, ...compact },
    extraContent: [{ type: "text", text: tree }],
  };
}
