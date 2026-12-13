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

const ROTATION_INDEX: Record<string, number> = {
  ROTATION_0: 0,
  ROTATION_90: 1,
  ROTATION_180: 2,
  ROTATION_270: 3,
};

function displayDump(opts: {
  rotation?: string;
  infoRotation?: number;
  cur?: string;
  real?: string;
  type?: string | null;
  uniqueId?: string | null;
  extra?: string;
} = {}): string {
  const {
    rotation = "ROTATION_0",
    cur = "1080x2400",
    type = "INTERNAL",
    uniqueId = "local:4619827259835644672",
    extra = "",
  } = opts;
  const infoRot = opts.infoRotation ?? ROTATION_INDEX[rotation] ?? 0;
  const real = opts.real ?? cur.replace("x", " x ");
  const infoParts = ['"Built-in Screen"', "displayId 0", `real ${real}`, `rotation ${infoRot}`];
  if (type !== null) infoParts.push(`type ${type}`);
  if (uniqueId !== null) infoParts.push(`uniqueId "${uniqueId}"`);
  return [
    "WINDOW MANAGER DISPLAY CONTENTS (dumpsys window displays)",
    "  Display: mDisplayId=0 (organized)",
    `    init=1080x2400 420dpi mMinSizeOfResizeableTaskDp=220 cur=${cur} app=${cur} rng=1080x1080-2400x2400`,
    `    mDisplayInfo=DisplayInfo{${infoParts.join(", ")}}`,
    `    mCurrentRotation=${rotation}`,
    extra,
  ].join("\n");
}

function logicalDisplaysDump(opts: {
  baseReal?: string;
  overrideReal?: string;
  rotation?: number;
  type?: string;
  uniqueId?: string;
  extra?: string;
  size?: number;
} = {}): string {
  const {
    baseReal = "1080 x 2400",
    overrideReal = "738 x 1810",
    rotation = 0,
    type = "INTERNAL",
    uniqueId = "local:4619827259835644672",
    extra = "",
    size = extra === "" ? 1 : 2,
  } = opts;
  return [
    "DISPLAY MANAGER (dumpsys display)",
    `  Logical Displays: size=${size}`,
    "  Display 0:",
    "    mDisplayId=0",
    "    mIsEnabled=true",
    `    mBaseDisplayInfo=DisplayInfo{"Built-in Screen", displayId 0, real ${baseReal}, rotation 0, type ${type}, uniqueId "${uniqueId}"}`,
    `    mOverrideDisplayInfo=DisplayInfo{"Built-in Screen", displayId 0, real ${overrideReal}, rotation ${rotation}, type ${type}, uniqueId "${uniqueId}"}`,
    extra,
    "  DeviceStateToLayoutMap:",
    "    mIsPortInDisplayLayoutEnabled=true",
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

  it("verifies Android 14+ split dumpsys window displays + dumpsys display with override size", () => {
    const winDump = [
      "WINDOW MANAGER DISPLAY CONTENTS (dumpsys window displays)",
      "  Display: mDisplayId=0 (organized)",
      "    init=1080x2400 420dpi base=738x1810 320dpi cur=1810x738 app=1810x738",
      "  mCurrentFocus=Window{1 u0 Fake cur=999x999 mCurrentRotation=ROTATION_0}",
      "  Display areas in top down Z order:",
      "    * Leaf:0:1",
      "  DisplayFrames w=1810 h=738 r=1",
      "  DisplayRotation",
      "    mRotation=1 mDeferredRotationPauseCount=0",
      "    mLandscapeRotation=ROTATION_90 mSeascapeRotation=ROTATION_270",
      "    WindowOrientationListener",
      "      mCurrentRotation=ROTATION_90",
    ].join("\n");
    const mapping = parseVerifiedAndroidDisplayMapping(
      winDump,
      "Physical size: 1080x2400\nOverride size: 738x1810\n",
      logicalDisplaysDump({ overrideReal: "1810 x 738", rotation: 1 }),
    );
    expect(mapping).toEqual({
      displayId: 0,
      uniqueId: "local:4619827259835644672",
      rotation: 90,
      width: 1810,
      height: 738,
    });
  });

  it("accepts numeric mCurrentRotation and benign VIRTUAL/OVERLAY secondary displays", () => {
    const dump = [
      "  Display: mDisplayId=0",
      '    cur=1080x2400 mDisplayInfo=DisplayInfo{"Built-in", displayId 0, uniqueId "local:0", type INTERNAL, rotation 2, real 1080 x 2400}',
      "    mCurrentRotation=2",
      "  Display: mDisplayId=2",
      '    cur=640x480 mDisplayInfo=DisplayInfo{"ScreenRecord", displayId 2, uniqueId "virtual:1", type VIRTUAL}',
      "    mCurrentRotation=0",
      "  Display: mDisplayId=3",
      '    cur=320x240 mDisplayInfo=DisplayInfo{"Overlay", displayId 3, uniqueId "overlay:1", type OVERLAY}',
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
    ["missing display 0", "  Display: mDisplayId=1\n    cur=1080x2400 mCurrentRotation=ROTATION_0", "Physical size: 1080x2400", undefined],
    ["duplicate display 0", `${displayDump()}\n${displayDump()}`, "Physical size: 1080x2400", undefined],
    ["missing display type", displayDump({ type: null }), "Physical size: 1080x2400", undefined],
    ["missing display uniqueId", displayDump({ uniqueId: null }), "Physical size: 1080x2400", undefined],
    ["non-INTERNAL primary display", displayDump({ type: "EXTERNAL" }), "Physical size: 1080x2400", undefined],
    ["conflicting 0/180 rotation", displayDump({ rotation: "ROTATION_0", infoRotation: 2 }), "Physical size: 1080x2400", undefined],
    ["conflicting logical sizes", displayDump({ cur: "1080x2400", real: "720 x 1280" }), "Physical size: 1080x2400", undefined],
    [
      "identity only in untrusted window section",
      [
        "  Display: mDisplayId=0",
        "    cur=1080x2400 mCurrentRotation=ROTATION_0",
        '  Window #0 Window{abc u0 App mDisplayInfo=DisplayInfo{"Built-in", type INTERNAL, uniqueId "local:0"}}:',
      ].join("\n"),
      "Physical size: 1080x2400",
      undefined,
    ],
    [
      "ambiguous secondary EXTERNAL display",
      displayDump({
        extra: '  Display: mDisplayId=1\n    cur=1920x1080 mDisplayInfo=DisplayInfo{"HDMI", displayId 1, type EXTERNAL, uniqueId "ext:1"}\n    mCurrentRotation=ROTATION_0',
      }),
      "Physical size: 1080x2400",
      undefined,
    ],
    [
      "ambiguous secondary INTERNAL display",
      displayDump({
        extra: '  Display: mDisplayId=1\n    cur=1080x2400 mDisplayInfo=DisplayInfo{"Second", displayId 1, type INTERNAL, uniqueId "local:2"}\n    mCurrentRotation=ROTATION_0',
      }),
      "Physical size: 1080x2400",
      undefined,
    ],
    [
      "secondary display with unknown type",
      displayDump({ extra: "  Display: mDisplayId=1\n    cur=1080x2400 mCurrentRotation=ROTATION_0" }),
      "Physical size: 1080x2400",
      undefined,
    ],
    [
      "ambiguous secondary display in dumpsys display",
      displayDump(),
      "Physical size: 1080x2400",
      logicalDisplaysDump({
        overrideReal: "1080 x 2400",
        extra: [
          "  Display 1:",
          "    mDisplayId=1",
          '    mBaseDisplayInfo=DisplayInfo{"HDMI", displayId 1, real 1920 x 1080, rotation 0, type EXTERNAL, uniqueId "ext:1"}',
        ].join("\n"),
      }),
    ],
    [
      "conflicting rotation between window displays and dumpsys display",
      displayDump({ rotation: "ROTATION_0", infoRotation: 0 }),
      "Physical size: 1080x2400",
      logicalDisplaysDump({ overrideReal: "1080 x 2400", rotation: 2 }),
    ],
    ["rotated size mismatch", displayDump({ rotation: "ROTATION_90", cur: "1080x2400" }), "Physical size: 1080x2400", undefined],
    ["missing rotation", '  Display: mDisplayId=0\n    cur=1080x2400 mDisplayInfo=DisplayInfo{"Built-in", type INTERNAL, uniqueId "local:0"}', "Physical size: 1080x2400", undefined],
    ["missing wm size", displayDump(), "", undefined],
  ])("fails closed on %s", (_label, dump, wmSize, displayDumpArg) => {
    expect(parseVerifiedAndroidDisplayMapping(dump, wmSize, displayDumpArg)).toBeUndefined();
  });

  it("compares uniqueId, rotation, width, and height in sameAndroidDisplayMapping", () => {
    const base = { displayId: 0 as const, uniqueId: "local:1", rotation: 0 as const, width: 1080, height: 2400 };
    expect(sameAndroidDisplayMapping(base, { ...base })).toBe(true);
    expect(sameAndroidDisplayMapping(base, { ...base, rotation: 180 })).toBe(false);
    expect(sameAndroidDisplayMapping(base, { ...base, uniqueId: "local:2" })).toBe(false);
    expect(sameAndroidDisplayMapping(base, { ...base, width: 720 })).toBe(false);
    expect(sameAndroidDisplayMapping(base, { ...base, height: 1280 })).toBe(false);
  });

  it("probes live adb outputs and fails closed on adb failure or truncated stdout", async () => {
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
        "    printf '%s\\n' '  Display: mDisplayId=0' '    cur=2400x1080' '  DisplayRotation' '    mRotation=3' '    mCurrentRotation=ROTATION_270'",
        "    ;;",
        '  *"dumpsys display"*)',
        "    printf '%s\\n' '  Logical Displays: size=1' '  Display 0:' '    mDisplayId=0' '    mBaseDisplayInfo=DisplayInfo{\"Built-in\", displayId 0, real 1080 x 2400, rotation 0, type INTERNAL, uniqueId \"local:9\"}' '    mOverrideDisplayInfo=DisplayInfo{\"Built-in\", displayId 0, real 2400 x 1080, rotation 3, type INTERNAL, uniqueId \"local:9\"}'",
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

    // Truncated stdout (>10 MiB default cap) must fail closed even if display 0 is at the top.
    fs.writeFileSync(
      adbPath,
      [
        "#!/bin/sh",
        'case "$*" in',
        '  *"dumpsys window displays"*)',
        "    printf '%s\\n' '  Display: mDisplayId=0' '    cur=2400x1080' '  DisplayRotation' '    mCurrentRotation=ROTATION_270'",
        "    head -c 10500000 /dev/zero | tr '\\0' 'x'",
        "    ;;",
        '  *"dumpsys display"*)',
        "    printf '%s\\n' '  Logical Displays: size=1' '  Display 0:' '    mDisplayId=0' '    mOverrideDisplayInfo=DisplayInfo{\"Built-in\", displayId 0, real 2400 x 1080, rotation 3, type INTERNAL, uniqueId \"local:9\"}'",
        "    ;;",
        '  *"wm size"*) echo "Physical size: 1080x2400" ;;',
        "esac",
      ].join("\n"),
      { mode: 0o755 },
    );
    const truncated = await probeAndroidDisplayMapping({
      serial: "emulator-5554",
      env: { ANDROID_HOME: root, PATH: process.env.PATH },
    });
    expect(truncated).toBeUndefined();

    fs.writeFileSync(adbPath, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const failed = await probeAndroidDisplayMapping({
      serial: "emulator-5554",
      env: { ANDROID_HOME: root, PATH: process.env.PATH },
    });
    expect(failed).toBeUndefined();
  });
});
