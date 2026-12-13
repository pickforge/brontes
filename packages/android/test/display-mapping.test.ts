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

function displayDevicesFixture(
  deviceSize: number,
  deviceUniqueId: string,
  deviceType: string,
  extraDevices: string,
): string[] {
  return [
    `  Display Devices: size=${deviceSize}`,
    `    DisplayDeviceInfo{"Built-in Screen": uniqueId="${deviceUniqueId}", 1080 x 2400, modeId 1, density 420, type ${deviceType}, address {port=0}, state ON}`,
    "      mAdapter=LocalDisplayAdapter",
    `      mUniqueId=${deviceUniqueId}`,
    extraDevices,
  ];
}

function buildInfoFields(real: string, rotation: number, type: string | null, uniqueId: string | null): string {
  const parts = ['"Built-in Screen"', "displayId 0", `real ${real}`, `rotation ${rotation}`];
  if (type !== null) parts.push(`type ${type}`);
  if (uniqueId !== null) parts.push(`uniqueId "${uniqueId}"`);
  return parts.join(", ");
}

function logicalDisplaysDump(opts: {
  baseReal?: string;
  overrideReal?: string;
  rotation?: number;
  type?: string | null;
  uniqueId?: string | null;
  extra?: string;
  size?: number;
  deviceSize?: number;
  extraDevices?: string;
  deviceUniqueId?: string;
  deviceType?: string;
  omitDisplayDevices?: boolean;
  android11Indent?: boolean;
} = {}): string {
  const cfg = {
    baseReal: "1080 x 2400",
    overrideReal: "1080 x 2400",
    rotation: 0,
    type: "INTERNAL" as string | null,
    uniqueId: "local:4619827259835644672" as string | null,
    extra: "",
    extraDevices: "",
    omitDisplayDevices: false,
    android11Indent: false,
    ...opts,
  };
  const size = cfg.size ?? (cfg.extra === "" ? 1 : 2);
  const deviceSize = cfg.deviceSize ?? (cfg.extraDevices === "" ? 1 : 2);
  const deviceUniqueId = cfg.deviceUniqueId ?? cfg.uniqueId ?? "local:4619827259835644672";
  const deviceType = cfg.deviceType ?? cfg.type ?? "INTERNAL";
  const dInd = cfg.android11Indent ? "    " : "  ";
  const bInd = cfg.android11Indent ? "      " : "    ";
  const lines = ["DISPLAY MANAGER (dumpsys display)"];
  if (!cfg.omitDisplayDevices) {
    lines.push(...displayDevicesFixture(deviceSize, deviceUniqueId, deviceType, cfg.extraDevices));
  }
  lines.push(
    `  Logical Displays: size=${size}`,
    `${dInd}Display 0:`,
    `${bInd}mDisplayId=0`,
    `${bInd}mIsEnabled=true`,
    `${bInd}mBaseDisplayInfo=DisplayInfo{${buildInfoFields(cfg.baseReal, 0, cfg.type, cfg.uniqueId)}}`,
    `${bInd}mOverrideDisplayInfo=DisplayInfo{${buildInfoFields(cfg.overrideReal, cfg.rotation, cfg.type, cfg.uniqueId)}}`,
    cfg.extra,
    "  DeviceStateToLayoutMap:",
    "    mIsPortInDisplayLayoutEnabled=true",
  );
  return lines.join("\n");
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
    const rotIdx = ROTATION_INDEX[rotName]!;
    const mapping = parseVerifiedAndroidDisplayMapping(
      displayDump({ rotation: rotName, cur }),
      "Physical size: 1080x2400\n",
      logicalDisplaysDump({ overrideReal: cur.replace("x", " x "), rotation: rotIdx }),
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
      logicalDisplaysDump({ overrideReal: "1280 x 720", rotation: 1 }),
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

  it("verifies Android 11 indented Logical Displays layout across all live probe outputs", () => {
    const winDump = [
      "WINDOW MANAGER DISPLAY CONTENTS (dumpsys window displays)",
      "  Display: mDisplayId=0",
      "    init=1080x2400 420dpi cur=1080x2400 app=1080x2400",
      "    mDisplayInfo=DisplayInfo{\"Built-in Screen\", displayId 0, real 1080 x 2400, rotation 0, type INTERNAL, uniqueId \"local:11\"}",
      "    mCurrentRotation=ROTATION_0",
    ].join("\n");
    const mapping = parseVerifiedAndroidDisplayMapping(
      winDump,
      "Physical size: 1080x2400\n",
      logicalDisplaysDump({
        overrideReal: "1080 x 2400",
        rotation: 0,
        uniqueId: "local:11",
        android11Indent: true,
      }),
    );
    expect(mapping).toEqual({
      displayId: 0,
      uniqueId: "local:11",
      rotation: 0,
      width: 1080,
      height: 2400,
    });
  });

  it("accepts numeric mCurrentRotation and benign VIRTUAL/OVERLAY secondary displays and devices", () => {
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
    const dispDump = logicalDisplaysDump({
      overrideReal: "1080 x 2400",
      rotation: 2,
      uniqueId: "local:0",
      deviceSize: 3,
      extraDevices: [
        '    DisplayDeviceInfo{"ScreenRecord": uniqueId="virtual:com.example,10342,Recorder,0", 640 x 480, type VIRTUAL, state ON}',
        "      mAdapter=VirtualDisplayAdapter",
        "      mUniqueId=virtual:com.example,10342,Recorder,0",
        '    DisplayDeviceInfo{"Overlay": uniqueId="overlay:1", 320 x 240, type OVERLAY, state ON}',
        "      mAdapter=OverlayDisplayAdapter",
      ].join("\n"),
    });
    expect(parseVerifiedAndroidDisplayMapping(dump, "Physical size: 1080x2400", dispDump)).toEqual({
      displayId: 0,
      uniqueId: "local:0",
      rotation: 180,
      width: 1080,
      height: 2400,
    });
  });

  it.each([
    [
      "missing display 0",
      "  Display: mDisplayId=1\n    cur=1080x2400 mCurrentRotation=ROTATION_0",
      "Physical size: 1080x2400",
      logicalDisplaysDump(),
    ],
    [
      "duplicate display 0",
      `${displayDump()}\n${displayDump()}`,
      "Physical size: 1080x2400",
      logicalDisplaysDump(),
    ],
    [
      "missing display type",
      displayDump({ type: null }),
      "Physical size: 1080x2400",
      logicalDisplaysDump({ type: null }),
    ],
    [
      "missing display uniqueId",
      displayDump({ uniqueId: null }),
      "Physical size: 1080x2400",
      logicalDisplaysDump({ uniqueId: null }),
    ],
    [
      "non-INTERNAL primary display",
      displayDump({ type: "EXTERNAL" }),
      "Physical size: 1080x2400",
      logicalDisplaysDump({ type: "EXTERNAL" }),
    ],
    [
      "conflicting 0/180 rotation",
      displayDump({ rotation: "ROTATION_0", infoRotation: 2 }),
      "Physical size: 1080x2400",
      logicalDisplaysDump(),
    ],
    [
      "conflicting logical sizes",
      displayDump({ cur: "1080x2400", real: "720 x 1280" }),
      "Physical size: 1080x2400",
      logicalDisplaysDump(),
    ],
    [
      "identity only in untrusted window section",
      [
        "  Display: mDisplayId=0",
        "    cur=1080x2400 mCurrentRotation=ROTATION_0",
        '  Window #0 Window{abc u0 App mDisplayInfo=DisplayInfo{"Built-in", type INTERNAL, uniqueId "local:0"}}:',
      ].join("\n"),
      "Physical size: 1080x2400",
      logicalDisplaysDump({ type: null, uniqueId: null }),
    ],
    [
      "ambiguous secondary EXTERNAL display",
      displayDump({
        extra: '  Display: mDisplayId=1\n    cur=1920x1080 mDisplayInfo=DisplayInfo{"HDMI", displayId 1, type EXTERNAL, uniqueId "ext:1"}\n    mCurrentRotation=ROTATION_0',
      }),
      "Physical size: 1080x2400",
      logicalDisplaysDump(),
    ],
    [
      "ambiguous secondary INTERNAL display",
      displayDump({
        extra: '  Display: mDisplayId=1\n    cur=1080x2400 mDisplayInfo=DisplayInfo{"Second", displayId 1, type INTERNAL, uniqueId "local:2"}\n    mCurrentRotation=ROTATION_0',
      }),
      "Physical size: 1080x2400",
      logicalDisplaysDump(),
    ],
    [
      "secondary display with unknown type",
      displayDump({ extra: "  Display: mDisplayId=1\n    cur=1080x2400 mCurrentRotation=ROTATION_0" }),
      "Physical size: 1080x2400",
      logicalDisplaysDump(),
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
      "two physical display devices with only one logical display",
      displayDump(),
      "Physical size: 1080x2400",
      logicalDisplaysDump({
        overrideReal: "1080 x 2400",
        deviceSize: 2,
        extraDevices: [
          '    DisplayDeviceInfo{"Secondary Panel": uniqueId="local:999999999999", 1080 x 2400, modeId 1, density 420, type INTERNAL, state OFF}',
          "      mAdapter=LocalDisplayAdapter",
          "      mUniqueId=local:999999999999",
        ].join("\n"),
      }),
    ],
    [
      "physical device uniqueId mismatch with logical display 0",
      displayDump(),
      "Physical size: 1080x2400",
      logicalDisplaysDump({ deviceUniqueId: "local:other-physical-panel" }),
    ],
    [
      "missing Display Devices section in dumpsys display",
      displayDump(),
      "Physical size: 1080x2400",
      logicalDisplaysDump({ omitDisplayDevices: true }),
    ],
    [
      "invalid trusted mRotation=4 beside valid frame rotation",
      [
        "WINDOW MANAGER DISPLAY CONTENTS (dumpsys window displays)",
        "  Display: mDisplayId=0 (organized)",
        "    cur=1080x2400",
        "  DisplayFrames w=1080 h=2400 r=0",
        "  DisplayRotation",
        "    mRotation=4",
      ].join("\n"),
      "Physical size: 1080x2400",
      logicalDisplaysDump({ overrideReal: "1080 x 2400", rotation: 0 }),
    ],
    [
      "invalid mCurrentRotation token alongside valid rotation",
      displayDump({
        extra: "  DisplayRotation\n    mCurrentRotation=ROTATION_45",
      }),
      "Physical size: 1080x2400",
      logicalDisplaysDump(),
    ],
    [
      "empty trusted mRotation= beside valid frame rotation",
      [
        "WINDOW MANAGER DISPLAY CONTENTS (dumpsys window displays)",
        "  Display: mDisplayId=0 (organized)",
        "    cur=1080x2400",
        "  DisplayFrames w=1080 h=2400 r=0",
        "  DisplayRotation",
        "    mRotation=",
      ].join("\n"),
      "Physical size: 1080x2400",
      logicalDisplaysDump({ overrideReal: "1080 x 2400", rotation: 0 }),
    ],
    [
      "empty trusted SurfaceOrientation: alongside valid rotation",
      displayDump({ extra: "  DisplayRotation\n    SurfaceOrientation: " }),
      "Physical size: 1080x2400",
      logicalDisplaysDump(),
    ],
    [
      "empty trusted cur= alongside valid DisplayInfo size",
      displayDump({ extra: "    cur=" }),
      "Physical size: 1080x2400",
      logicalDisplaysDump(),
    ],
    [
      "empty trusted mDisplayId= or mIsEnabled= in logical display",
      displayDump(),
      "Physical size: 1080x2400",
      logicalDisplaysDump().replace("mIsEnabled=true", "mIsEnabled="),
    ],
    [
      "conflicting duplicate Physical size lines in wm size",
      displayDump(),
      "Physical size: 1080x2400\nPhysical size: 720x1280\n",
      logicalDisplaysDump(),
    ],
    [
      "conflicting rotation between window displays and dumpsys display",
      displayDump({ rotation: "ROTATION_0", infoRotation: 0 }),
      "Physical size: 1080x2400",
      logicalDisplaysDump({ overrideReal: "1080 x 2400", rotation: 2 }),
    ],
    [
      "rotated size mismatch",
      displayDump({ rotation: "ROTATION_90", cur: "1080x2400" }),
      "Physical size: 1080x2400",
      logicalDisplaysDump({ overrideReal: "1080 x 2400", rotation: 1 }),
    ],
    [
      "missing rotation",
      '  Display: mDisplayId=0\n    cur=1080x2400 mDisplayInfo=DisplayInfo{"Built-in", type INTERNAL, uniqueId "local:0"}',
      "Physical size: 1080x2400",
      [
        "DISPLAY MANAGER (dumpsys display)",
        "  Display Devices: size=1",
        '    DisplayDeviceInfo{"Built-in": uniqueId="local:0", 1080 x 2400, type INTERNAL}',
        "  Logical Displays: size=1",
        "  Display 0:",
        "    mDisplayId=0",
        '    mBaseDisplayInfo=DisplayInfo{"Built-in", displayId 0, real 1080 x 2400, type INTERNAL, uniqueId "local:0"}',
      ].join("\n"),
    ],
    ["missing wm size", displayDump(), "", logicalDisplaysDump()],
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
        "    printf '%s\\n' '  Display Devices: size=1' '    DisplayDeviceInfo{\"Built-in\": uniqueId=\"local:9\", 1080 x 2400, type INTERNAL}' '  Logical Displays: size=1' '  Display 0:' '    mDisplayId=0' '    mBaseDisplayInfo=DisplayInfo{\"Built-in\", displayId 0, real 1080 x 2400, rotation 0, type INTERNAL, uniqueId \"local:9\"}' '    mOverrideDisplayInfo=DisplayInfo{\"Built-in\", displayId 0, real 2400 x 1080, rotation 3, type INTERNAL, uniqueId \"local:9\"}'",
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
        "    printf '%s\\n' '  Display Devices: size=1' '    DisplayDeviceInfo{\"Built-in\": uniqueId=\"local:9\", 1080 x 2400, type INTERNAL}' '  Logical Displays: size=1' '  Display 0:' '    mDisplayId=0' '    mOverrideDisplayInfo=DisplayInfo{\"Built-in\", displayId 0, real 2400 x 1080, rotation 3, type INTERNAL, uniqueId \"local:9\"}'",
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
