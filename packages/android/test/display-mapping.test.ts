import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  parseVerifiedAndroidDisplayMapping,
  probeAndroidDisplayMapping,
  sameAndroidDisplayMapping,
  toSanitizedDisplayMapping,
} from "../src/display-mapping.js";

function displayDump(opts: {
  rotation?: string;
  cur?: string;
  type?: string;
  uniqueId?: string;
  extra?: string;
} = {}): string {
  const {
    rotation = "ROTATION_0",
    cur = "1080x2400",
    type = "INTERNAL",
    uniqueId = "local:4619827259835644672",
    extra = "",
  } = opts;
  return [
    "WINDOW MANAGER DISPLAY CONTENTS (dumpsys window displays)",
    "  Display: mDisplayId=0 (organized)",
    `    init=1080x2400 420dpi mMinSizeOfResizeableTaskDp=220 cur=${cur} app=${cur} rng=1080x1080-2400x2400`,
    `    mDisplayInfo=DisplayInfo{"Built-in Screen", displayId 0, uniqueId "${uniqueId}", type ${type}, real 1080 x 2400}`,
    `    mCurrentRotation=${rotation}`,
    extra,
  ].join("\n");
}

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("parseVerifiedAndroidDisplayMapping (#230)", () => {
  it.each([
    ["ROTATION_0", 0, "1080x2400", 1080, 2400],
    ["ROTATION_90", 90, "2400x1080", 2400, 1080],
    ["ROTATION_180", 180, "1080x2400", 1080, 2400],
    ["ROTATION_270", 270, "2400x1080", 2400, 1080],
  ] as const)("verifies default display at %s (%i deg)", (rotName, deg, cur, width, height) => {
    const mapping = parseVerifiedAndroidDisplayMapping(
      displayDump({ rotation: rotName, cur }),
      "Physical size: 1080x2400\n",
    );
    expect(mapping).toEqual({
      displayId: 0,
      uniqueId: "local:4619827259835644672",
      rotation: deg,
      width,
      height,
    });
    expect(toSanitizedDisplayMapping(mapping!)).toEqual({
      displayId: 0,
      rotation: deg,
      width,
      height,
    });
  });

  it("prefers wm size Override size and applies no density scaling", () => {
    const mapping = parseVerifiedAndroidDisplayMapping(
      displayDump({ rotation: "ROTATION_90", cur: "1280x720" }),
      "Physical size: 1080x2400\nOverride size: 720x1280\n",
    );
    expect(mapping).toMatchObject({ displayId: 0, rotation: 90, width: 1280, height: 720 });
  });

  it("accepts numeric mCurrentRotation and benign VIRTUAL/OVERLAY secondary displays", () => {
    const dump = [
      "  Display: mDisplayId=0",
      '    cur=1080x2400 mDisplayInfo=DisplayInfo{"Built-in", uniqueId "local:0", type INTERNAL}',
      "    mCurrentRotation=2",
      "  Display: mDisplayId=2",
      '    cur=640x480 mDisplayInfo=DisplayInfo{"ScreenRecord", uniqueId "virtual:1", type VIRTUAL}',
      "    mCurrentRotation=0",
      "  Display: mDisplayId=3",
      '    cur=320x240 mDisplayInfo=DisplayInfo{"Overlay", uniqueId "overlay:1", type OVERLAY}',
      "    mCurrentRotation=0",
    ].join("\n");
    expect(parseVerifiedAndroidDisplayMapping(dump, "Physical size: 1080x2400")).toEqual({
      displayId: 0,
      uniqueId: "local:0",
      rotation: 180,
      width: 1080,
      height: 2400,
    });
  });

  it.each([
    ["missing display 0", "  Display: mDisplayId=1\n    cur=1080x2400 mCurrentRotation=ROTATION_0", "Physical size: 1080x2400"],
    ["duplicate display 0", `${displayDump()}\n${displayDump()}`, "Physical size: 1080x2400"],
    ["non-INTERNAL primary display", displayDump({ type: "EXTERNAL" }), "Physical size: 1080x2400"],
    [
      "ambiguous secondary EXTERNAL display",
      displayDump({ extra: '  Display: mDisplayId=1\n    cur=1920x1080 type EXTERNAL mCurrentRotation=ROTATION_0' }),
      "Physical size: 1080x2400",
    ],
    [
      "ambiguous secondary INTERNAL display",
      displayDump({ extra: '  Display: mDisplayId=1\n    cur=1080x2400 type INTERNAL mCurrentRotation=ROTATION_0' }),
      "Physical size: 1080x2400",
    ],
    [
      "secondary display with unknown type",
      displayDump({ extra: "  Display: mDisplayId=1\n    cur=1080x2400 mCurrentRotation=ROTATION_0" }),
      "Physical size: 1080x2400",
    ],
    ["rotated size mismatch", displayDump({ rotation: "ROTATION_90", cur: "1080x2400" }), "Physical size: 1080x2400"],
    ["missing rotation", "  Display: mDisplayId=0\n    cur=1080x2400 type INTERNAL", "Physical size: 1080x2400"],
    ["missing wm size", displayDump(), ""],
  ])("fails closed on %s", (_label, dump, wmSize) => {
    expect(parseVerifiedAndroidDisplayMapping(dump, wmSize)).toBeUndefined();
  });

  it("compares uniqueId, rotation, width, and height in sameAndroidDisplayMapping", () => {
    const base = { displayId: 0 as const, uniqueId: "local:1", rotation: 0 as const, width: 1080, height: 2400 };
    expect(sameAndroidDisplayMapping(base, { ...base })).toBe(true);
    expect(sameAndroidDisplayMapping(base, { ...base, rotation: 180 })).toBe(false);
    expect(sameAndroidDisplayMapping(base, { ...base, uniqueId: "local:2" })).toBe(false);
    expect(sameAndroidDisplayMapping(base, { ...base, width: 720 })).toBe(false);
    expect(sameAndroidDisplayMapping(base, { ...base, height: 1280 })).toBe(false);
  });

  it("probes live adb outputs and returns undefined without throwing on adb failure", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pf-android-map-"));
    tempDirs.push(root);
    const platformTools = path.join(root, "platform-tools");
    fs.mkdirSync(platformTools, { recursive: true });
    const adbPath = path.join(platformTools, "adb");
    fs.writeFileSync(
      adbPath,
      [
        "#!/bin/sh",
        'case "$*" in',
        '  *"dumpsys window displays"*)',
        "    printf '%s\\n' '  Display: mDisplayId=0' '    cur=2400x1080 type INTERNAL uniqueId \"local:9\"' '    mCurrentRotation=ROTATION_270'",
        "    ;;",
        '  *"wm size"*)',
        "    echo 'Physical size: 1080x2400'",
        "    ;;",
        "  *) exit 1 ;;",
        "esac",
      ].join("\n"),
      { mode: 0o755 },
    );

    const verified = await probeAndroidDisplayMapping({
      serial: "emulator-5554",
      env: { ANDROID_HOME: root, PATH: process.env.PATH },
    });
    expect(verified).toEqual({
      displayId: 0,
      uniqueId: "local:9",
      rotation: 270,
      width: 2400,
      height: 1080,
    });

    fs.writeFileSync(adbPath, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const failed = await probeAndroidDisplayMapping({
      serial: "emulator-5554",
      env: { ANDROID_HOME: root, PATH: process.env.PATH },
    });
    expect(failed).toBeUndefined();
  });
});
