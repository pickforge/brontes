import fs from "node:fs";
import { redactSecrets } from "@pickforge/lab-core";

const MAX_LOG_TAIL_BYTES = 8 * 1024;

function dropPartialFirstLine(buffer: Buffer, truncated: boolean): Buffer {
  if (!truncated) return buffer;
  const newline = buffer.indexOf("\n");
  return newline === -1 ? buffer.subarray(buffer.length) : buffer.subarray(newline + 1);
}

function readLogTail(logPath: string | undefined): string {
  if (logPath === undefined) return "";
  let fd: number | undefined;
  try {
    const size = fs.statSync(logPath).size;
    const length = Math.min(size, MAX_LOG_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    fd = fs.openSync(logPath, "r");
    const bytesRead = fs.readSync(fd, buffer, 0, length, size - length);
    const completeBytes = buffer.subarray(0, bytesRead);
    return dropPartialFirstLine(
      completeBytes,
      size > MAX_LOG_TAIL_BYTES,
    ).toString("utf8").trim();
  } catch {
    return "";
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function browserLogTail(logPath: string): string {
  return `chrome.log tail:\n${redactSecrets(readLogTail(logPath)) || "[empty]"}`;
}
