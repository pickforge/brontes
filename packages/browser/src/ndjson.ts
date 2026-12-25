import type { Writable } from "node:stream";
import { createDeferred } from "./deferred.js";

/** Maximum bytes retained for one JSON-RPC record, including its delimiter. */
export const DEFAULT_MAX_JSON_RPC_RECORD_BYTES = 16 * 1024 * 1024;

export class JsonRpcProtocolError extends Error {
  override name = "JsonRpcProtocolError";
}

export type JsonRpcId = string | number | null;

export type JsonRpcMessage = Record<string, unknown> & {
  jsonrpc: "2.0";
};

export interface JsonRpcRecord {
  message: JsonRpcMessage;
  /** The complete record, including its LF or CRLF delimiter. */
  raw: Buffer;
}

export type JsonRpcHook = (
  message: JsonRpcMessage,
) => JsonRpcMessage | void | Promise<JsonRpcMessage | void>;

/**
 * Per-record interception, checked before forwarding. Returning a message
 * answers the client with it and the original record is never forwarded.
 * Returning `undefined` forwards the record. Used by the DevTools relay's
 * fail-closed human-takeover gate (pickforge/pickforge#21) to answer a blocked
 * `tools/call` with a synthetic busy error, without ever reaching the upstream
 * child process.
 */
export type JsonRpcIntercept = (
  message: JsonRpcMessage,
) => JsonRpcMessage | undefined | Promise<JsonRpcMessage | undefined>;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isJsonRpcId(value: unknown): value is JsonRpcId {
  return (
    value === null ||
    typeof value === "string" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

function assertJsonRpcRequest(value: Record<string, unknown>): void {
  if (typeof value.method !== "string" || value.method.length === 0) {
    throw new Error("JSON-RPC request method must be a non-empty string");
  }
  if ("result" in value || "error" in value) {
    throw new Error("JSON-RPC request cannot contain result or error");
  }
  if ("id" in value && value.id !== undefined) {
    if (!isJsonRpcId(value.id) || value.id === null) {
      throw new Error("JSON-RPC request id must be a string or number");
    }
  }
  if (!("params" in value) || value.params === undefined) {
    return;
  }
  if (isObject(value.params) || Array.isArray(value.params)) {
    return;
  }
  throw new Error("JSON-RPC params must be an object or array");
}

function assertJsonRpcErrorObject(error: unknown): void {
  if (!isObject(error)) {
    throw new Error("JSON-RPC error must contain numeric code and string message");
  }
  if (typeof error.code !== "number" || !Number.isFinite(error.code)) {
    throw new Error("JSON-RPC error must contain numeric code and string message");
  }
  if (typeof error.message !== "string") {
    throw new Error("JSON-RPC error must contain numeric code and string message");
  }
}

function assertJsonRpcResponse(value: Record<string, unknown>): void {
  if (!("id" in value) || !isJsonRpcId(value.id)) {
    throw new Error("JSON-RPC response id must be a string, number, or null");
  }
  const hasResult = Object.prototype.hasOwnProperty.call(value, "result");
  const hasError = Object.prototype.hasOwnProperty.call(value, "error");
  if (hasResult === hasError) {
    throw new Error("JSON-RPC response must contain exactly one of result or error");
  }
  if (hasError) {
    assertJsonRpcErrorObject(value.error);
  }
}

export function assertJsonRpcMessage(value: unknown): asserts value is JsonRpcMessage {
  if (!isObject(value)) {
    throw new Error('expected a JSON-RPC 2.0 object with jsonrpc: "2.0"');
  }
  if (value.jsonrpc !== "2.0") {
    throw new Error('expected a JSON-RPC 2.0 object with jsonrpc: "2.0"');
  }
  if ("method" in value) {
    assertJsonRpcRequest(value);
    return;
  }
  assertJsonRpcResponse(value);
}

function decodeUtf8(bytes: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error("JSON-RPC record is not valid UTF-8");
  }
}

function parseJsonRpcRecord(raw: Buffer): JsonRpcRecord {
  const lf = raw.length - 1;
  const contentEnd = lf > 0 && raw[lf - 1] === 0x0d ? lf - 1 : lf;
  const content = raw.subarray(0, contentEnd);
  if (content.length === 0) {
    throw new Error("empty JSON-RPC record");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(decodeUtf8(content));
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("JSON-RPC record")) {
      throw error;
    }
    throw new Error(
      `malformed JSON-RPC record: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  assertJsonRpcMessage(parsed);
  return { message: parsed, raw };
}

export class JsonRpcNdjsonBuffer {
  private buffered = Buffer.alloc(0);

  constructor(
    private readonly maxRecordBytes = DEFAULT_MAX_JSON_RPC_RECORD_BYTES,
  ) {
    if (!Number.isInteger(maxRecordBytes) || maxRecordBytes < 1) {
      throw new Error("maxRecordBytes must be a positive integer");
    }
  }

  push(chunk: Buffer | Uint8Array | string): JsonRpcRecord[] {
    const bytes =
      typeof chunk === "string"
        ? Buffer.from(chunk)
        : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    const records: JsonRpcRecord[] = [];
    let offset = 0;
    while (offset < bytes.length) {
      const lf = bytes.indexOf(0x0a, offset);
      const segmentEnd = lf === -1 ? bytes.length : lf + 1;
      const segment = bytes.subarray(offset, segmentEnd);
      if (this.buffered.length + segment.length > this.maxRecordBytes) {
        this.buffered = Buffer.alloc(0);
        throw new JsonRpcProtocolError(
          `JSON-RPC record exceeds ${this.maxRecordBytes} byte limit`,
        );
      }
      if (lf === -1) {
        this.buffered =
          this.buffered.length === 0
            ? Buffer.from(segment)
            : Buffer.concat([this.buffered, segment]);
        break;
      }
      const raw =
        this.buffered.length === 0
          ? Buffer.from(segment)
          : Buffer.concat([this.buffered, segment]);
      this.buffered = Buffer.alloc(0);
      try {
        records.push(parseJsonRpcRecord(raw));
      } catch (error) {
        if (error instanceof JsonRpcProtocolError) {
          throw error;
        }
        throw new JsonRpcProtocolError(
          error instanceof Error ? error.message : String(error),
        );
      }
      offset = segmentEnd;
    }
    return records;
  }

  end(): void {
    if (this.buffered.length !== 0) {
      throw new JsonRpcProtocolError(
        "incomplete JSON-RPC record at end of stream",
      );
    }
  }
}

export function serializeJsonRpcMessage(message: JsonRpcMessage): Buffer {
  assertJsonRpcMessage(message);
  return Buffer.from(`${JSON.stringify(message)}\n`);
}

export async function writeWithBackpressure(
  destination: Writable,
  bytes: Buffer,
): Promise<void> {
  if (destination.destroyed || destination.writableEnded) {
    throw new Error("destination is not writable");
  }
  const completion = createDeferred<void>();
  let writeReturned = false;
  let writeFinished = false;
  let drained = false;
  const finishWhenReady = (): void => {
    if (writeReturned && writeFinished && drained) {
      completion.resolve();
    }
  };
  const onDrain = (): void => {
    drained = true;
    finishWhenReady();
  };
  const onError = (error: Error): void => completion.reject(error);
  const onClose = (): void =>
    completion.reject(new Error("destination closed before write completed"));
  destination.once("error", onError);
  destination.once("close", onClose);
  try {
    const accepted = destination.write(bytes, (error?: Error | null) => {
      if (error !== undefined && error !== null) {
        completion.reject(error);
        return;
      }
      writeFinished = true;
      finishWhenReady();
    });
    drained = accepted;
    writeReturned = true;
    if (!accepted) {
      destination.once("drain", onDrain);
    }
    finishWhenReady();
    await completion.promise;
  } finally {
    destination.off("drain", onDrain);
    destination.off("error", onError);
    destination.off("close", onClose);
  }
}
