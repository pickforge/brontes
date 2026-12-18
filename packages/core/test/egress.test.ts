import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildTailscaleUpArgs,
  buildUserspaceTailscaledArgs,
  egressSandboxNetwork,
  listTailscaleExitNodes,
  parseEgressCliSpec,
  parseWireGuardConfigSummary,
  readVerifiedWireGuardConfigSummary,
} from "../src/index.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("per-session fail-closed egress", () => {
  it("parses CLI specs and enforces air-gapped netns for tunnelled and offline modes", () => {
    expect(parseEgressCliSpec("direct")).toEqual({ mode: "direct" });
    expect(parseEgressCliSpec("offline")).toEqual({ mode: "offline" });
    expect(parseEgressCliSpec("tailscale:exit-us-1")).toEqual({
      mode: "tailscale",
      exitNode: "exit-us-1",
    });
    expect(egressSandboxNetwork({ mode: "direct" })).toBe("pasta");
    expect(egressSandboxNetwork({ mode: "offline" })).toBe("none");
    expect(egressSandboxNetwork({ mode: "tailscale", exitNode: "exit-1" })).toBe("none");
    expect(egressSandboxNetwork({ mode: "wireguard", configPath: "/tmp/wg.conf" })).toBe("none");
    expect(() => parseEgressCliSpec("tailscale:bad node;rm")).toThrow(/Invalid Tailscale/);
    expect(() => parseEgressCliSpec("socks5:127.0.0.1")).toThrow(/Invalid --egress/);
  });

  it("builds isolated userspace tailscaled and tailscale up argv without touching host daemon", () => {
    const daemonArgs = buildUserspaceTailscaledArgs({
      stateDir: "/tmp/s/ts-state",
      socketPath: "/tmp/s/ts.sock",
      socksPort: 10550,
    });
    expect(daemonArgs).toContain("--tun=userspace-networking");
    expect(daemonArgs).toContain("--socket=/tmp/s/ts.sock");
    expect(daemonArgs).toContain("--socks5-server=127.0.0.1:10550");

    const upArgs = buildTailscaleUpArgs({
      socketPath: "/tmp/s/ts.sock",
      exitNode: "mullvad-us-1",
      authKeyFile: "/tmp/s/ts-auth.key",
    });
    expect(upArgs).toContain("--socket=/tmp/s/ts.sock");
    expect(upArgs).toContain("--exit-node=mullvad-us-1");
    expect(upArgs).toContain("--exit-node-allow-lan-access=false");
    expect(upArgs).toContain("--auth-key=file:/tmp/s/ts-auth.key");
  });

  it("reports missing tailscale binary explicitly instead of returning an empty list", async () => {
    await expect(listTailscaleExitNodes({ PATH: "" })).rejects.toThrow(/not found on PATH/);
  });

  it("validates WireGuard configs with 0600 permissions and never exposes PrivateKey", () => {
    const sample = [
      "[Interface]",
      "PrivateKey = SUPER_SECRET_WG_KEY_VALUE",
      "Address = 10.64.0.2/32",
      "[Peer]",
      "PublicKey = PUB_KEY_123",
      "Endpoint = 203.0.113.10:51820",
      "AllowedIPs = 0.0.0.0/0, ::/0",
    ].join("\n");
    const summary = parseWireGuardConfigSummary(sample);
    expect(summary).toEqual({
      endpoint: "203.0.113.10:51820",
      allowedIps: ["0.0.0.0/0", "::/0"],
      hasPrivateKey: true,
      hasPublicKey: true,
    });
    expect(JSON.stringify(summary)).not.toContain("SUPER_SECRET_WG_KEY_VALUE");

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-wg-"));
    tempDirs.push(dir);
    const conf = path.join(dir, "wg0.conf");
    fs.writeFileSync(conf, sample, { mode: 0o644 });
    fs.chmodSync(conf, 0o644);
    expect(() => readVerifiedWireGuardConfigSummary(conf)).toThrow(/unsafe WireGuard/);
    fs.chmodSync(conf, 0o600);
    expect(readVerifiedWireGuardConfigSummary(conf).endpoint).toBe("203.0.113.10:51820");
    const link = path.join(dir, "wg-link.conf");
    fs.symlinkSync(conf, link);
    expect(() => readVerifiedWireGuardConfigSummary(link)).toThrow(/regular file/);
  });
});
