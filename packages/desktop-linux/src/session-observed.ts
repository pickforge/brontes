import fs from "node:fs";
import type { EnvLike, SessionRecord } from "@pickforge/lab-core";
import { isDesktopRecordingActive } from "./recording.js";
import { hasNativeViewerHost } from "./viewer-host.js";

const TCP_ESTABLISHED = "01";

/** A VNC client is a person watching, or typing on a writable server without a takeover. */
function hasVncClient(port: number): boolean {
  const local = `:${port.toString(16).toUpperCase().padStart(4, "0")}`;
  return fs.readFileSync("/proc/net/tcp", "utf8").split("\n").some((line) => {
    const [, address, , state] = line.trim().split(/\s+/);
    return address?.endsWith(local) === true && state === TCP_ESTABLISHED;
  });
}

/** Whether a recording, an open viewer or a VNC client uses the session's display. */
export async function isDesktopSessionObserved(record: SessionRecord, env: EnvLike = process.env): Promise<boolean> {
  const vncPort = record.desktop?.vncPort;
  return await isDesktopRecordingActive(record.id, env) || (vncPort !== undefined && hasVncClient(vncPort)) ||
    await hasNativeViewerHost(record.id, env);
}
