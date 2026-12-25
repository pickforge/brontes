import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DirHandle, withDirHandle } from "../src/dir-handle.js";
import { openRunCatalog, RunCatalog } from "../src/run-catalog.js";
import { listArtifactRuns, listRustEvidenceRuns, readRustEvidenceRun, renderRustEvidenceReport } from "../src/rust-evidence.js";
import { mixedRuns, plantedSecret, rustDocument, rustId } from "./rust-evidence-fixture.js";

let project: string;
beforeEach(() => { project = fs.mkdtempSync(path.join(os.tmpdir(), "rust-evidence-")); });
afterEach(() => { fs.rmSync(project, { recursive: true, force: true }); });
const env = { PICKFORGE_STORAGE_MODE: "project-local" };

it.each([2])("accepts schema %s, unknown fields and root screenshots", async schemaVersion => {
  const { rustDir } = await mixedRuns(project);
  const doc = rustDocument();
  fs.writeFileSync(path.join(rustDir, "root.png"), "picture");
  doc.before.artifacts.push({ ...doc.before.artifacts[0]!, path: "root.png" });
  fs.writeFileSync(path.join(rustDir, "evidence.json"), JSON.stringify({ ...doc, schemaVersion, extra: true }));
  const run = await readRustEvidenceRun(rustDir);
  expect(run).toMatchObject({ state: "valid", stepCount: 1, screenshots: ["artifacts/before-home-abcd.png", "root.png"] });
});

it.each(["null", '{"schemaVersion":4}', "x".repeat(1024 * 1024 + 1)])("classifies invalid documents as corrupt", async raw => {
  const { rustDir } = await mixedRuns(project);
  fs.writeFileSync(path.join(rustDir, "evidence.json"), raw);
  expect(await withDirHandle(DirHandle.open(rustDir), readRustEvidenceRun)).toMatchObject({ state: "corrupt" });
});

it("confines screenshots and ignores absent evidence, unsafe roots and run links", async () => {
  const { rustDir } = await mixedRuns(project);
  const doc = rustDocument();
  fs.symlinkSync(path.join(rustDir, "report.md"), path.join(rustDir, "link.png"));
  for (const name of ["../outside.png", "artifacts/../report.md", "link.png", "missing.png", "screenshots/x.png", "artifacts/nested/x.png"]) {
    doc.before.artifacts.push({ ...doc.before.artifacts[0]!, path: name });
  }
  fs.writeFileSync(path.join(rustDir, "evidence.json"), JSON.stringify(doc));
  const root = path.dirname(rustDir);
  fs.symlinkSync(rustDir, path.join(root, "run-link"));
  fs.mkdirSync(path.join(root, "empty"));
  expect(await readRustEvidenceRun(path.join(root, "run-link"))).toBeUndefined();
  const catalog = await openRunCatalog(project, env);
  const rust = await listRustEvidenceRuns(catalog);
  expect(rust).toHaveLength(3);
  expect(rust[0]!.screenshots).toEqual(["artifacts/before-home-abcd.png"]);
  expect(rust[0]!.missingScreenshots).toEqual([
    "(invalid screenshot path)", "link.png", "missing.png",
  ]);
  const badRoot = new RunCatalog([{ dir: root, expectedRealDir: project }]);
  expect(await listRustEvidenceRuns(badRoot)).toEqual([]);
  const duplicated = new RunCatalog([...catalog.roots, ...catalog.roots]);
  expect(await listRustEvidenceRuns(duplicated)).toHaveLength(3);
});

it("rejects linked artifact directories and invalid identity fields", async () => {
  const { rustDir } = await mixedRuns(project);
  const other = path.join(path.dirname(rustDir), "other-rust");
  fs.mkdirSync(other);
  fs.symlinkSync(path.join(rustDir, "artifacts"), path.join(other, "artifacts"));
  fs.writeFileSync(path.join(other, "evidence.json"), JSON.stringify(rustDocument("other-rust")));
  const read = () => withDirHandle(DirHandle.open(other), readRustEvidenceRun);
  expect(await read()).toMatchObject({
    state: "valid", screenshots: [], missingScreenshots: ["artifacts/before-home-abcd.png"],
  });
  for (const patch of [{ runId: "wrong" }, { outcome: ["passed"] }, { createdAt: "bad" }, { projectId: 4 }]) {
    fs.writeFileSync(path.join(other, "evidence.json"), JSON.stringify({ ...rustDocument("other-rust"), ...patch }));
    expect(await read()).toMatchObject({ state: "corrupt" });
  }
});

it("skips dot-prefixed staging directories left by the Rust writer", async () => {
  const { rustDir } = await mixedRuns(project);
  const staging = path.join(path.dirname(rustDir), `.pickforge-evidence-${rustId}-4242`);
  fs.mkdirSync(staging);
  fs.writeFileSync(path.join(staging, "evidence.json"), JSON.stringify(rustDocument()));
  const runs = await listRustEvidenceRuns(await openRunCatalog(project, env));
  expect(runs.map(run => run.runId)).not.toContain(path.basename(staging));
});

const fixtures = fileURLToPath(new URL("../../../crates/pickforge-cli/tests/fixtures/", import.meta.url));
function copyRustFixture(root: string, version: "v3" | "v4"): string {
  const source = path.join(fixtures, `evidence-${version}`);
  const runId = fs.readdirSync(source).find(name => /^\d{8}-\d{6}-flutter$/.test(name))!;
  fs.cpSync(path.join(source, runId), path.join(root, runId), { recursive: true });
  return path.join(root, runId);
}

it("reads a real schema v3 run recorded by the Rust CLI", async () => {
  const { rustDir } = await mixedRuns(project);
  const dir = copyRustFixture(path.dirname(rustDir), "v3");
  const run = await readRustEvidenceRun(dir);
  expect(run).toMatchObject({
    state: "valid", outcome: "passed", stepCount: 1, captures: [], artifacts: [], missingScreenshots: [],
    screenshots: ["artifacts/before-initial-frame-a874ead9968c.png", "artifacts/after-reloaded-frame-fdb14ef3ce60.png"],
  });
  const report = renderRustEvidenceReport(run!).join("\n");
  expect(report).not.toContain("Captures:");
  expect(report).not.toContain("Artifacts:");
});

it("shows captures and text artifacts from a real schema v4 run without reading their content", async () => {
  const { rustDir } = await mixedRuns(project);
  const dir = copyRustFixture(path.dirname(rustDir), "v4");
  const run = await readRustEvidenceRun(dir);
  expect(run?.state).toBe("valid");
  expect(run!.screenshots).toEqual(["artifacts/after-unfolded-fdb14ef3ce60.png"]);
  expect(run!.captures).toEqual([
    {
      phase: "before", capturedAt: "2026-10-28T15:59:00Z", appBuild: "1.4.0+42", emulatorVersion: "35.2.10",
      systemImage: "system-images;android-35;google_apis;x86_64",
      requested: { foldState: "folded", darkMode: true },
      observed: { displayMode: "unknown", foldState: "folded", posture: "unknown", rotation: 0, density: 420,
        fontScale: 1, darkMode: true, locale: "en-US" },
    },
    expect.objectContaining({ phase: "after", emulatorVersion: "unknown", requested: { foldState: "flat", posture: "open" } }),
  ]);
  expect(run!.artifacts.map(item => [item.phase, item.kind, item.origin, item.status, item.format])).toEqual([
    ["before", "tree", "android-ui-tree", "captured", "xml"],
    ["before", "log", "android-logcat", "captured", "text"],
    ["after", "report", "lighthouse", "captured", "html"],
    ["after", "tree", "atspi-tree", "unavailable", undefined],
  ]);
  expect(run!.artifacts[3]).toMatchObject({ reason: "AT-SPI capture lands with #359", capturedAt: "unknown" });
  const report = renderRustEvidenceReport(run!).join("\n");
  expect(report).toContain("- before: captured at 2026-10-28T15:59:00Z; app build 1.4.0+42; emulator 35.2.10;");
  expect(report).toContain("  requested: foldState folded, darkMode true");
  expect(report).toContain("- after: Lighthouse (report from lighthouse): artifacts/after-lighthouse-2dc745debb1a.txt, html, 124 bytes");
  expect(report).toContain("- after: Desktop tree (tree from atspi-tree): unavailable at unknown, AT-SPI capture lands with #359");
  // The imported HTML stays in its file; neither the summary nor the report carries it.
  expect(JSON.stringify(run)).not.toContain("<script");
  expect(report).not.toContain("<script");
  const listed = (await listArtifactRuns(await openRunCatalog(project, env))).find(item => item.runId === run!.runId);
  expect(listed?.artifacts).toBe(4);
});

it("marks listed text artifacts missing when a partial run lacks their files and redacts tampered fields", async () => {
  const { rustDir } = await mixedRuns(project);
  const dir = copyRustFixture(path.dirname(rustDir), "v4");
  fs.rmSync(path.join(dir, "artifacts/before-logcat-921da56f023f.txt"));
  const doc = JSON.parse(fs.readFileSync(path.join(dir, "evidence.json"), "utf8"));
  doc.before.artifacts[0].path = "../evidence.json";
  doc.after.artifacts[2].reason = `token=${plantedSecret}\nCookie: sid=secret-cookie-1\nCookie: sid=secret-cookie-2`;
  doc.after.artifacts[2].label = "Desk\u001b]0;pwned\u0007top";
  doc.after.capture.appBuild = `password=demo\u001bTAIL password=${plantedSecret}`;
  doc.after.capture.observed = { rotation: 90, nested: { a: 1 }, "bad key": 1, fontScale: Number.MAX_VALUE };
  fs.writeFileSync(path.join(dir, "evidence.json"), JSON.stringify(doc));
  const run = await readRustEvidenceRun(dir);
  expect(run?.state).toBe("valid");
  expect(run!.artifacts.slice(0, 2).map(item => item.status)).toEqual(["missing", "missing"]);
  expect(run!.captures[1]!.observed).toEqual({ rotation: 90, fontScale: Number.MAX_VALUE });
  expect(JSON.stringify(run)).not.toContain(plantedSecret);
  expect(JSON.stringify(run)).not.toContain("secret-cookie-1");
  expect(JSON.stringify(run)).not.toContain("secret-cookie-2");
  expect(JSON.stringify(run)).not.toContain("TAIL");
  const report = renderRustEvidenceReport(run!).join("\n");
  expect(report).toContain("- before: UI tree (tree from android-ui-tree): missing ../evidence.json");
  expect(report).toContain("Desk ]0;pwned top");
  expect(report).not.toContain("secret-cookie-1");
  expect(report).not.toContain("secret-cookie-2");
  expect(report).not.toMatch(/[\u0000-\u0009\u000b-\u001f]/);
});

it("shows a deleted screenshot as missing in the run object and the report (#390)", async () => {
  const { rustDir } = await mixedRuns(project);
  const dir = copyRustFixture(path.dirname(rustDir), "v4");
  const shot = "artifacts/after-unfolded-fdb14ef3ce60.png";
  fs.rmSync(path.join(dir, shot));
  const doc = JSON.parse(fs.readFileSync(path.join(dir, "evidence.json"), "utf8"));
  const otherSecret = `ghp_${"y".repeat(36)}`;
  fs.writeFileSync(path.join(dir, `artifacts/${otherSecret}.png`), "png");
  doc.before.artifacts.push({ kind: "screenshot", label: "PresentSecret", path: `artifacts/${otherSecret}.png` });
  doc.before.artifacts.push({ kind: "screenshot", label: "Leak", path: `artifacts/token\u0000=${plantedSecret}\u001b]0;x\u0007.png` });
  doc.before.artifacts.push({ kind: "screenshot", label: "SafeSecret", path: `artifacts/${plantedSecret}.png` });
  fs.writeFileSync(path.join(dir, "evidence.json"), JSON.stringify(doc));
  const run = await readRustEvidenceRun(dir);
  expect(run?.state).toBe("valid");
  expect(run!.screenshots).toEqual(["artifacts/[REDACTED].png"]);
  expect(run!.missingScreenshots).toEqual([
    "(invalid screenshot path)",
    "artifacts/[REDACTED].png",
    shot,
  ]);
  expect(JSON.stringify(run)).not.toContain(plantedSecret);
  expect(JSON.stringify(run)).not.toContain(otherSecret);
  const report = renderRustEvidenceReport(run!).join("\n");
  expect(report).toContain("- artifacts/[REDACTED].png");
  expect(report).toContain("- missing (invalid screenshot path)");
  expect(report).toContain("- missing artifacts/[REDACTED].png");
  expect(report).toContain(`- missing ${shot}`);
  expect(report).not.toContain(plantedSecret);
  expect(report).not.toContain(otherSecret);
  expect(report).not.toMatch(/[\u0000-\u0009\u000b-\u001f]/);
  const listed = (await listArtifactRuns(await openRunCatalog(project, env))).find(item => item.runId === run!.runId);
  expect(listed?.artifacts).toBe(4);
});

it("reads and renders schema v4 ruleResults with missing-artifact checks and log-search qualifiers (#353)", async () => {
  const { rustDir } = await mixedRuns(project);
  const dir = copyRustFixture(path.dirname(rustDir), "v4");
  const doc = JSON.parse(fs.readFileSync(path.join(dir, "evidence.json"), "utf8"));
  const treeArt = doc.before.artifacts[0] as { label: string; path: string };
  const logArt = doc.before.artifacts[1] as { label: string; path: string };
  // Add a declared text artifact whose backing file is absent (testing "missing" status)
  // and a Rust-shaped screenshot artifact (`mediaType`, no `format`) to verify screenshot-review round-trip.
  doc.before.artifacts.push(
    { kind: "log", origin: "android-logcat", label: "Deleted log", path: "artifacts/gone.txt", status: "captured", format: "text" },
    { kind: "screenshot", label: "Before screen", path: "artifacts/before-screen.png", mediaType: "image/png", sha256: "abc", bytes: 4 },
  );
  fs.mkdirSync(path.join(dir, "artifacts"), { recursive: true });
  fs.writeFileSync(path.join(dir, "artifacts/before-screen.png"), "png!");
  doc.ruleResults = [
    {
      id: "R-A11Y-LABEL",
      title: "Every tappable control has a label",
      source: "examples/local-rules-verdicts/rules.md",
      version: "1.0",
      method: "tree-check",
      status: "failed",
      scope: "PatientIntakeActivity intake form",
      phase: "before",
      deviceState: "density=420, fontScale=1.0",
      evidence: [
        { label: treeArt.label, path: treeArt.path, status: "captured" },
        { label: "Deleted log", path: "artifacts/gone.txt", status: "captured" },
      ],
      summary: `btn_quick_note lacks label (${plantedSecret})`,
      findingNote: "Missing content-desc on btn_quick_note",
    },
    {
      id: "R-PRIV-LOGCAT-CANARY",
      title: "Synthetic patient identifiers never reach logcat",
      source: "examples/local-rules-verdicts/rules.md",
      version: "1.0",
      method: "log-search",
      status: "passed",
      scope: "PatientIntakeActivity save flow",
      phase: "before",
      deviceState: "density=420",
      evidence: [
        { label: logArt.label, path: logArt.path, status: "captured" },
      ],
      summary: "Synthetic canary SYNTH-MRN-9001 was not found in this run.",
    },
    {
      id: "R-A11Y-CONTRAST",
      title: "Body text contrast ratio is at least 4.5:1",
      source: "examples/local-rules-verdicts/rules.md",
      version: "1.0",
      method: "uncheckable",
      status: "unverified",
      scope: "PatientIntakeActivity intake form",
      deviceState: "density=420",
      evidence: [],
      summary: "Cannot measure contrast ratio from UI tree alone.",
    },
    {
      id: "R-VISUAL-LAYOUT",
      title: "No clipped header text on intake screen",
      source: "examples/local-rules-verdicts/rules.md",
      version: "1.0",
      method: "screenshot-review",
      status: "passed",
      scope: "PatientIntakeActivity intake form",
      phase: "before",
      deviceState: "density=420",
      evidence: [
        { label: "Before screen", path: "artifacts/before-screen.png", status: "captured" },
      ],
      summary: "Header renders cleanly in screenshot.",
    },
  ];
  fs.writeFileSync(path.join(dir, "evidence.json"), JSON.stringify(doc));
  const run = await readRustEvidenceRun(dir);
  expect(run?.state).toBe("valid");
  expect(run!.ruleResults).toHaveLength(4);
  expect(run!.ruleResults[0]!.evidence[0]!.status).toBe("captured");
  expect(run!.ruleResults[0]!.evidence[1]!.status).toBe("missing");
  expect(run!.ruleResults[3]!.evidence[0]!.status).toBe("captured");
  expect(JSON.stringify(run)).not.toContain(plantedSecret);
  const report = renderRustEvidenceReport(run!).join("\n");
  expect(report).toContain("Rules:");
  expect(report).toContain("- R-A11Y-LABEL: failed [tree-check; phase: before]");
  expect(report).toContain("  title: Every tappable control has a label");
  expect(report).toContain("Deleted log (missing)");
  expect(report).toContain("passed (not found in this run; log search is not proof of absence) [log-search; phase: before]");
  expect(report).toContain("- R-A11Y-CONTRAST: unverified [uncheckable]");
  expect(report).toContain("  title: Body text contrast ratio is at least 4.5:1");

  const assertCorrupt = async (mutate: (copy: typeof doc) => void) => {
    const copy = structuredClone(doc);
    mutate(copy);
    fs.writeFileSync(path.join(dir, "evidence.json"), JSON.stringify(copy));
    expect((await readRustEvidenceRun(dir))?.state).toBe("corrupt");
  };

  // Tampered ruleResults violating epistemic invariants, phase/label matching, or referencing undeclared files must be corrupt.
  await assertCorrupt((c) => { c.ruleResults[2].status = "passed"; });
  await assertCorrupt((c) => { c.ruleResults[1].evidence = [{ label: "Report", path: "report.md", status: "captured" }]; });
  await assertCorrupt((c) => { c.ruleResults[1].evidence = [{ label: "Mismatched label", path: logArt.path, status: "captured" }]; });
  await assertCorrupt((c) => { c.ruleResults[1].phase = "after"; });
  await assertCorrupt((c) => {
    c.before.artifacts.push({
      kind: "log", origin: "android-logcat", label: "Fake log", path: "report.md", status: "unavailable", reason: "missing",
    });
    c.ruleResults[1].evidence = [{ label: "Fake log", path: "report.md", status: "captured" }];
  });
  await assertCorrupt((c) => { c.ruleResults[1].phase = "   "; });
  await assertCorrupt((c) => { c.ruleResults[2].evidence = [{ label: "Never declared", status: "unavailable" }]; });
  await assertCorrupt((c) => {
    c.before.artifacts[1].label = "Log token=synthetic-stored-alpha";
    c.ruleResults[1].evidence = [{ label: "Log token=synthetic-linked-beta", path: logArt.path, status: "captured" }];
  });
  await assertCorrupt((c) => { c.ruleResults[3].evidence = [{ label: treeArt.label, path: treeArt.path, status: "captured" }]; });
  await assertCorrupt((c) => { c.ruleResults.push({ ...c.ruleResults[0], status: "passed" }); });
  await assertCorrupt((c) => {
    c.steps = [{ summary: "Unlabeled step", artifacts: [doc.before.artifacts[1]] }];
    c.ruleResults[1].phase = "step:";
  });
  await assertCorrupt((c) => {
    c.steps = [
      { label: "save", summary: "First save", artifacts: [doc.before.artifacts[1]] },
      { label: "save", summary: "Second save", artifacts: [doc.before.artifacts[0]] },
    ];
    c.ruleResults[1].phase = "step:save";
  });

  // Distinct raw step labels whose TS display redaction collides (including a step already
  // shaped like a generated suffix) must get globally unique labels across rules, captures,
  // and artifacts, and passing log-search summaries redacted by TS must stay valid.
  const collidingDisplay = structuredClone(doc);
  const stepCapture = { capturedAt: "2026-04-14T10:00:00Z", appBuild: "1.0", emulatorVersion: "35", systemImage: "api35", requested: {}, observed: {} };
  collidingDisplay.steps = [
    { label: "csrf=enabled", summary: "Step 1", capture: stepCapture, artifacts: [doc.before.artifacts[0]] },
    { label: "csrf=disabled", summary: "Step 2", capture: stepCapture, artifacts: [doc.before.artifacts[0]] },
    { label: "csrf=[REDACTED] (#1)", summary: "Step 3", capture: stepCapture, artifacts: [doc.before.artifacts[0]] },
  ];
  collidingDisplay.ruleResults = [
    { ...doc.ruleResults[0], phase: "step:csrf=enabled", evidence: [{ label: treeArt.label, path: treeArt.path, status: "captured" }] },
    { ...doc.ruleResults[0], phase: "step:csrf=disabled", evidence: [{ label: treeArt.label, path: treeArt.path, status: "captured" }] },
    { ...doc.ruleResults[0], phase: "step:csrf=[REDACTED] (#1)", evidence: [{ label: treeArt.label, path: treeArt.path, status: "captured" }] },
    { ...doc.ruleResults[1], summary: "CSRF: not found in this run." },
    { ...doc.ruleResults[0], id: "csrf=enabled", status: "passed", phase: "before", evidence: [{ label: treeArt.label, path: treeArt.path, status: "captured" }] },
    { ...doc.ruleResults[0], id: "csrf=disabled", status: "failed", phase: "before", evidence: [{ label: treeArt.label, path: treeArt.path, status: "captured" }] },
    { ...doc.ruleResults[0], id: "csrf=[REDACTED] (#1)", status: "unverified", phase: "before", evidence: [] },
  ];
  fs.writeFileSync(path.join(dir, "evidence.json"), JSON.stringify(collidingDisplay));
  const disambiguatedRun = await readRustEvidenceRun(dir);
  expect(disambiguatedRun?.state).toBe("valid");
  const rulePhases = disambiguatedRun!.ruleResults.slice(0, 3).map((r) => r.phase);
  expect(new Set(rulePhases).size).toBe(3);
  expect(rulePhases).toEqual(["step:csrf=[REDACTED] (#2)", "step:csrf=[REDACTED] (#3)", "step:csrf=[REDACTED] (#1)"]);
  const stepCaptureLabels = disambiguatedRun!.captures.filter((c) => c.phase === "step").map((c) => `step:${c.step}`);
  const stepArtifactLabels = disambiguatedRun!.artifacts.filter((a) => a.phase === "step").map((a) => `step:${a.step}`);
  expect(stepCaptureLabels).toEqual(rulePhases);
  expect(stepArtifactLabels).toEqual(rulePhases);
  expect(disambiguatedRun!.ruleResults[3]!.summary).toContain("[REDACTED]");
  const collidingIds = disambiguatedRun!.ruleResults.slice(4, 7).map((r) => r.id);
  expect(new Set(collidingIds).size).toBe(3);
  expect(collidingIds).toEqual(["csrf=[REDACTED] (#2)", "csrf=[REDACTED] (#3)", "csrf=[REDACTED] (#1)"]);
  expect(renderRustEvidenceReport(disambiguatedRun!).join("\n")).toContain(
    "passed (not found in this run; log search is not proof of absence)",
  );

  // Indexed links (phase + artifactIndex) preserve exact artifact identity even with an
  // earlier screenshot shifting text-artifact positions; omitting slot fields on ambiguous
  // same-label captures or tampering slot fields marks the run corrupt.
  const indexedDoc = structuredClone(doc);
  indexedDoc.before.artifacts = [
    doc.before.artifacts.at(-1),
    { kind: "tree", origin: "android-ui-tree", label: "Tree token=[REDACTED]", status: "unavailable", reason: "first", capturedAt: "2026-04-14T10:00:00Z" },
    { kind: "tree", origin: "android-ui-tree", label: "Tree token=[REDACTED]", status: "unavailable", reason: "second", capturedAt: "2026-04-14T10:00:01Z" },
  ];
  indexedDoc.ruleResults = [
    {
      ...doc.ruleResults[2],
      phase: "before",
      evidence: [{ phase: "before", artifactIndex: 2, label: "Tree token=[REDACTED]", status: "unavailable" }],
    },
  ];
  fs.writeFileSync(path.join(dir, "evidence.json"), JSON.stringify(indexedDoc));
  const indexedRun = await readRustEvidenceRun(dir);
  expect(indexedRun?.state).toBe("valid");
  expect(indexedRun!.artifacts.filter((a) => a.phase === "before").map((a) => a.artifactIndex)).toEqual([1, 2]);
  expect(indexedRun!.ruleResults[0]!.evidence[0]).toEqual({
    phase: "before",
    artifactIndex: 2,
    label: "Tree token=[REDACTED]",
    status: "unavailable",
  });
  const indexedReport = renderRustEvidenceReport(indexedRun!).join("\n");
  expect(indexedReport).toContain("- before #2: Tree token=[REDACTED]");
  expect(indexedReport).toContain("before #2: Tree token=[REDACTED] (unavailable)");
  // Omitting both phase and artifactIndex when two captures share the same label is corrupt.
  const ambiguousUnindexed = structuredClone(indexedDoc);
  ambiguousUnindexed.ruleResults[0].evidence = [{ label: "Tree token=[REDACTED]", status: "unavailable" }];
  fs.writeFileSync(path.join(dir, "evidence.json"), JSON.stringify(ambiguousUnindexed));
  expect((await readRustEvidenceRun(dir))?.state).toBe("corrupt");

  // Whitespace-colliding step labels (`save intake` vs `save  intake`) stay visibly distinct.
  const wsDoc = structuredClone(doc);
  wsDoc.steps = [
    { label: "save intake", summary: "first", artifacts: [{ kind: "tree", origin: "android-ui-tree", label: "Intake tree", status: "unavailable", reason: "r1", capturedAt: "2026-04-14T10:00:00Z" }] },
    { label: "save  intake", summary: "second", artifacts: [{ kind: "tree", origin: "android-ui-tree", label: "Intake tree", status: "unavailable", reason: "r2", capturedAt: "2026-04-14T10:00:01Z" }] },
  ];
  wsDoc.ruleResults = [
    { ...doc.ruleResults[2], phase: "step:save  intake", evidence: [{ phase: "step:save  intake", artifactIndex: 0, label: "Intake tree", status: "unavailable" }] },
  ];
  fs.writeFileSync(path.join(dir, "evidence.json"), JSON.stringify(wsDoc));
  const wsRun = await readRustEvidenceRun(dir);
  expect(wsRun?.state).toBe("valid");
  const wsReport = renderRustEvidenceReport(wsRun!).join("\n");
  expect(wsReport).toContain("- step save intake (#1) #0: Intake tree");
  expect(wsReport).toContain("- step save intake (#2) #0: Intake tree");
  expect(wsReport).toContain("step:save intake (#2) #0: Intake tree (unavailable)");
  // Variation selectors, invisible-only labels, and ID/title pairs with embedded parens stay distinct.
  const vsDoc = structuredClone(doc);
  vsDoc.steps = [
    { label: "save", summary: "s1", artifacts: [{ kind: "tree", origin: "android-ui-tree", label: "T", status: "unavailable", reason: "r1", capturedAt: "2026-04-14T10:00:00Z" }] },
    { label: "save\uFE0F", summary: "s2", artifacts: [{ kind: "tree", origin: "android-ui-tree", label: "T", status: "unavailable", reason: "r2", capturedAt: "2026-04-14T10:00:01Z" }] },
    { label: "\u200B", summary: "s3", artifacts: [{ kind: "tree", origin: "android-ui-tree", label: "T", status: "unavailable", reason: "r3", capturedAt: "2026-04-14T10:00:02Z" }] },
    { label: "\u180F", summary: "s4", artifacts: [{ kind: "tree", origin: "android-ui-tree", label: "T", status: "unavailable", reason: "r4", capturedAt: "2026-04-14T10:00:03Z" }] },
  ];
  vsDoc.ruleResults = [
    { ...doc.ruleResults[2], id: "A (B", title: "C", phase: "before", evidence: [] },
    { ...doc.ruleResults[2], id: "A", title: "B (C", phase: "before", evidence: [] },
    { ...doc.ruleResults[2], id: "T", title: "plain", phase: "step:save", evidence: [] },
    { ...doc.ruleResults[2], id: "T\uFE0F", title: "vs16", phase: "step:save", evidence: [] },
  ];
  fs.writeFileSync(path.join(dir, "evidence.json"), JSON.stringify(vsDoc));
  const vsRun = await readRustEvidenceRun(dir);
  expect(vsRun?.state).toBe("valid");
  const vsReport = renderRustEvidenceReport(vsRun!).join("\n");
  expect(vsReport).toContain("- step save (#1) #0: T");
  expect(vsReport).toContain("- step save (#2) #0: T");
  expect(vsReport).toContain("- step (label) (#3) #0: T");
  expect(vsReport).toContain("- step (label) (#4) #0: T");
  expect(vsReport).toContain("- A (B: unverified [uncheckable; phase: before]\n  title: C");
  expect(vsReport).toContain("- A: unverified [uncheckable; phase: before]\n  title: B (C");
  expect(vsReport).toContain("- T (#1): unverified [uncheckable; phase: step:save (#1)]");
  expect(vsReport).toContain("- T (#2): unverified [uncheckable; phase: step:save (#1)]");
  await assertCorrupt((c) => {
    c.ruleResults[0].evidence = [{ phase: "after", artifactIndex: 0, label: treeArt.label, path: treeArt.path, status: "captured" }];
  });
  await assertCorrupt((c) => {
    c.ruleResults[0].evidence = [{ phase: "before", label: treeArt.label, path: treeArt.path, status: "captured" }];
  });
  await assertCorrupt((c) => {
    c.ruleResults[0].evidence = [{ phase: "before", artifactIndex: 99, label: treeArt.label, path: treeArt.path, status: "captured" }];
  });
});

it("never drops a rule from a rules file it cannot read with certainty", async () => {
  const example = fileURLToPath(new URL("../../../examples/local-rules-verdicts/", import.meta.url));
  // Import a copy that loads package sources, because CI tests run without a build.
  const script = path.join(project, "verify-rules.mjs");
  fs.writeFileSync(script, fs.readFileSync(path.join(example, "verify-rules.mjs"), "utf8")
    .replace(/"\.\.\/\.\.\/packages\/(\w+)\/dist\/index\.js"/g, '"@pickforge/lab-$1"'));
  const { parseMarkdownRules } = await import(script);
  const shipped = fs.readFileSync(path.join(example, "rules.md"), "utf8");
  const parse = (extra: string) => {
    const file = path.join(project, "rules.md");
    fs.writeFileSync(file, `${shipped}\n${extra}\n`);
    return parseMarkdownRules(file).extraRules.map((rule: { id: string }) => rule.id);
  };
  const rule = "## R-EXTRA: Extra";
  expect(parse(`\`\`\`md\n<!--\n## R-SAMPLE: Sample\n\`\`\`\n\n${rule}`)).toEqual(["R-EXTRA"]);
  for (const extra of [
    `Write \`<!--\` first.\n\n${rule}`,
    `<!-- open\n\n${rule}`,
    `\`\`\`\ncode\n\n${rule}`,
    `\`\`\`\ncode\n\`\`\`\u00a0\n\n${rule}`,
    `- item\n\n  \`\`\`\n  code\n    \`\`\`\n\n${rule}`,
    `- \`\`\`\n  code\n  \`\`\`\n\n${rule}\n\n\`\`\`\ncode\n\`\`\``,
    `> ${rule}`,
    `R-EXTRA: Extra\n\u00a0\n---`,
  ]) {
    expect(() => parse(extra), extra).toThrow(/Rules file .* has a/);
  }
  expect(parse("## R-EXTRA: Extra\u2028title")).toEqual(["R-EXTRA"]);
});
