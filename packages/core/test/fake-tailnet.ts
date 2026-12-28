import fs from "node:fs";
import path from "node:path";

export const PC = { id: "nPC1", name: "pc", address: "127.77.0.1" };
export const BOAT = { id: "nBoat2", name: "boat", address: "127.77.0.2" };
const node = ({ id, name, address }: typeof PC, os = "linux") => ({ ID: id, DNSName: `${name}.example.ts.net.`, TailscaleIPs: ["fd7a::1", address], OS: os, Online: true });

/** A `tailscale` command for one machine. Every caller is the other machine. */
export function writeFakeTailscale(bin: string, self: typeof PC, other: typeof PC): void {
  const status = { Self: node(self), Peer: { a: node(other), b: node({ id: "nPhone3", name: "phone", address: "127.77.0.3" }, "android") } };
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "tailscale"), `#!/bin/sh
if [ "$1" = whois ]; then echo '${JSON.stringify({ Node: { StableID: other.id, Name: `${other.name}.example.ts.net.` } })}'; else echo '${JSON.stringify(status)}'; fi
`, { mode: 0o755 });
}
