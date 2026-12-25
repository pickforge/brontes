import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  createDeferred,
  JsonRpcNdjsonBuffer,
  writeWithBackpressure,
} from "../src/index.js";

describe("JsonRpcNdjsonBuffer", () => {
  it("buffers fragmented, coalesced, CRLF, and split multibyte records", () => {
    const decoder = new JsonRpcNdjsonBuffer();
    const first = '{ "jsonrpc": "2.0", "id": "café", "method": "tools/list" }\r\n';
    const second = '{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":7}}\n';
    const bytes = Buffer.from(first + second);
    const split = Buffer.from("é").subarray(0, 1);
    const splitAt = bytes.indexOf(Buffer.from("é"));
    const records = [
      ...decoder.push(bytes.subarray(0, splitAt)),
      ...decoder.push(Buffer.concat([split, bytes.subarray(splitAt + 1, splitAt + 1)])),
      ...decoder.push(bytes.subarray(splitAt + 1)),
    ];

    expect(records).toHaveLength(2);
    expect(records[0]?.message.id).toBe("café");
    expect(records[0]?.raw.equals(Buffer.from(first))).toBe(true);
    expect(records[1]?.message.method).toBe("notifications/cancelled");
    expect(records[1]?.raw.equals(Buffer.from(second))).toBe(true);
    expect(() => decoder.end()).not.toThrow();
  });

  it("rejects a fragmented record before pending memory exceeds its cap", () => {
    const decoder = new JsonRpcNdjsonBuffer(12);
    decoder.push("abcd");
    decoder.push("efgh");
    decoder.push("ijkl");
    expect(() => decoder.push("m")).toThrow(
      "JSON-RPC record exceeds 12 byte limit",
    );
  });
});

describe("writeWithBackpressure", () => {
  it("stays pending until the destination finishes the write", async () => {
    const writeStarted = createDeferred<void>();
    const releaseWrite = createDeferred<void>();
    const destination = new Writable({
      highWaterMark: 1,
      write(_chunk, _encoding, callback) {
        writeStarted.resolve();
        void releaseWrite.promise.then(() => callback(), callback);
      },
    });
    let settled = false;
    const writing = writeWithBackpressure(destination, Buffer.from("record\n")).then(() => {
      settled = true;
    });
    await writeStarted.promise;
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    releaseWrite.resolve();
    await writing;
  });
});
