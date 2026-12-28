import { isIPv4 } from "node:net";
import { runCommand } from "../proc.js";
import { isPeerId, type PeerRef } from "./store.js";

const TAILSCALE_TIMEOUT_MS = 10_000;

export interface TailnetNode {
  id: string;
  /** The machine's unique name in the private network. */
  name: string;
  address: string;
  os: string;
  online: boolean;
}

export interface Tailnet {
  self: TailnetNode;
  peers: TailnetNode[];
}

async function tailscale(args: string[]): Promise<unknown> {
  const { stdout } = await runCommand("tailscale", args, { check: true, timeoutMs: TAILSCALE_TIMEOUT_MS });
  return JSON.parse(stdout) as unknown;
}

function machineName(dnsName: unknown): string | undefined {
  return typeof dnsName === "string" ? dnsName.split(".")[0] || undefined : undefined;
}

function parseNode(raw: unknown): TailnetNode | undefined {
  const node = (raw ?? {}) as { ID?: unknown; DNSName?: unknown; TailscaleIPs?: unknown; OS?: unknown; Online?: unknown };
  const address = Array.isArray(node.TailscaleIPs) ? node.TailscaleIPs.find((ip): ip is string => typeof ip === "string" && isIPv4(ip)) : undefined;
  const name = machineName(node.DNSName);
  if (!isPeerId(node.ID) || address === undefined || name === undefined) return undefined;
  return { id: node.ID, name, address, os: typeof node.OS === "string" ? node.OS : "", online: node.Online === true };
}

export async function readTailnet(): Promise<Tailnet> {
  let status: { Self?: unknown; Peer?: unknown };
  try {
    status = (await tailscale(["status", "--json"])) as typeof status;
  } catch {
    throw new Error("Tailscale does not answer. Check that it is installed and connected");
  }
  const self = parseNode(status.Self);
  if (self === undefined) throw new Error("Tailscale is not connected on this machine");
  const peers = Object.values((status.Peer ?? {}) as Record<string, unknown>).map(parseNode);
  return { self, peers: peers.filter((node) => node !== undefined) };
}

/** Which machine holds this end of a connection, by its name of today. Tailscale answers, not the caller. */
export async function whoIs(address: string, port: number): Promise<PeerRef | undefined> {
  try {
    const { Node: node } = (await tailscale(["whois", "--json", `${address}:${port}`])) as { Node?: { StableID?: unknown; Name?: unknown } };
    return isPeerId(node?.StableID) ? { id: node.StableID, name: machineName(node.Name) ?? node.StableID } : undefined;
  } catch {
    return undefined;
  }
}

export function findNode(tailnet: Tailnet, query: string): TailnetNode {
  const wanted = query.toLowerCase();
  const node = tailnet.peers.find(({ id, name, address }) => name.toLowerCase() === wanted || id === query || address === query);
  if (node !== undefined) return node;
  throw new Error(`No machine called "${query}". Known: ${tailnet.peers.map(({ name }) => name).join(", ") || "none"}`);
}
