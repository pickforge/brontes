import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildTailscaleUpArgs,
  buildUserspaceTailscaledArgs,
  egressSandboxNetwork,
  formatProxyEgressSpec,
  listTailscaleExitNodes,
  parseEgressCliSpec,
  parseWireGuardConfigSummary,
  readVerifiedWireGuardConfigSummary,
  validateEgressConfig,
  verifyProxyAuthFile,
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

  it("parses proxy egress specs and forwards them through a loopback-only sandbox", () => {
    expect(parseEgressCliSpec("proxy:socks5://proxy.example.net:1080")).toEqual({
      mode: "proxy",
      scheme: "socks5",
      host: "proxy.example.net",
      port: 1080,
    });
    const https = parseEgressCliSpec("proxy:HTTPS://[2001:db8::1]:8443/", { proxyAuthFile: "auth.txt" });
    expect(https).toEqual({
      mode: "proxy",
      scheme: "https",
      host: "2001:db8::1",
      port: 8443,
      authFile: path.resolve("auth.txt"),
    });
    expect(formatProxyEgressSpec(https as Parameters<typeof formatProxyEgressSpec>[0])).toBe(
      "proxy:https://[2001:db8::1]:8443",
    );
    expect(parseEgressCliSpec("proxy:http://10.0.0.5:3128")).toMatchObject({ scheme: "http", host: "10.0.0.5" });
    expect(egressSandboxNetwork({ mode: "proxy", scheme: "http", host: "10.0.0.5", port: 3128 })).toBe("forward");

    const bad: Array<[string, RegExp]> = [
      ["proxy:ftp://host:21", /scheme/],
      ["proxy:socks5://host", /address/],
      ["proxy:socks5://host:0", /port/],
      ["proxy:socks5://host:65536", /port/],
      ["proxy:socks5://host:1080/path", /address/],
      ["proxy:socks5://999.1.1.1:1080", /host/],
      ["proxy:socks5://bad_host!:1080", /address|host/],
      ["proxy:socks5://[not-ipv6]:1080", /IPv6/],
      ["proxy:host:1080", /expected proxy:/],
    ];
    for (const [spec, error] of bad) expect(() => parseEgressCliSpec(spec), spec).toThrow(error);
    expect(() => parseEgressCliSpec("direct", { proxyAuthFile: "/tmp/a" })).toThrow(/requires --egress proxy/);
    expect(() => validateEgressConfig({ mode: "proxy", scheme: "socks5", host: "h", port: 1, authFile: "rel" })).toThrow(
      /absolute/,
    );
  });

  it("rejects proxy URLs with userinfo without echoing any part of it", () => {
    for (const spec of [
      "proxy:http://alice:Pa55w0rdCanary@proxy.example.net:8080",
      "proxy:socks5://Pa55w0rdCanary@proxy.example.net:1080",
      "http://alice:Pa55w0rdCanary@proxy.example.net:8080",
      "proxy:alice:Pa55w0rdCanary@proxy.example.net:8080",
    ]) {
      let message = "";
      try {
        parseEgressCliSpec(spec);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message, spec).not.toBe("");
      expect(message).not.toContain("Pa55w0rdCanary");
      expect(message).not.toContain("alice");
    }
  });

  it("verifies private proxy auth files without exposing their contents", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-proxy-auth-"));
    tempDirs.push(dir);
    const auth = path.join(dir, "auth");
    fs.writeFileSync(auth, "alice:Pa55w0rdCanary\n", { mode: 0o600 });
    fs.chmodSync(auth, 0o600);
    expect(() => verifyProxyAuthFile(auth)).not.toThrow();
    fs.chmodSync(auth, 0o640);
    expect(() => verifyProxyAuthFile(auth)).toThrow(/unsafe proxy auth file/);
    fs.chmodSync(auth, 0o400);
    expect(() => verifyProxyAuthFile(auth)).not.toThrow();
    const link = path.join(dir, "auth-link");
    fs.symlinkSync(auth, link);
    expect(() => verifyProxyAuthFile(link)).toThrow(/regular file/);
    for (const content of ["no-colon-Pa55w0rdCanary", ":Pa55w0rdCanary", "alice:", "alice:Pa55w0rdCanary\nsecond:line"]) {
      const file = path.join(dir, `bad-${content.length}`);
      fs.writeFileSync(file, content, { mode: 0o600 });
      fs.chmodSync(file, 0o600);
      expect(() => verifyProxyAuthFile(file)).toThrow(/expected one line user:password/);
      try {
        verifyProxyAuthFile(file);
      } catch (error) {
        expect((error as Error).message).not.toContain("Pa55w0rdCanary");
      }
    }
  });
});
