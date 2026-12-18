import {
  createBrowserIdentity,
  deleteBrowserIdentity,
  getBrowserIdentity,
  listBrowserIdentities,
  validateIdentityName,
  type BrowserIdentity,
  type IdentityEngine,
  type IdentityOs,
} from "@pickforge/lab-browser";
import {
  formatProxyEgressSpec,
  listTailscaleExitNodes,
  parseEgressCliSpec,
  readVerifiedWireGuardConfigSummary,
  verifyProxyAuthFile,
  type EgressConfig,
} from "@pickforge/lab-core";
import { confirm } from "../provision/prompts.js";
import { parseIntArg, runReported, type BaseCliOptions } from "./shared.js";

export interface IdentityCreateOptions extends BaseCliOptions {
  engine?: IdentityEngine;
  profile?: string;
  os?: IdentityOs;
  width?: string;
  height?: string;
  locale?: string;
  timezone?: string;
  egress?: string;
  proxyAuthFile?: string;
}

function formatEgress(egress: EgressConfig): string {
  if (egress.mode === "tailscale") return `tailscale:${egress.exitNode}`;
  if (egress.mode === "wireguard") return `wireguard:${egress.configPath}`;
  if (egress.mode === "proxy") {
    return `${formatProxyEgressSpec(egress)}${egress.authFile === undefined ? "" : " (auth file)"}`;
  }
  return egress.mode;
}

function formatIdentityRow(identity: BrowserIdentity): string {
  const size = `${identity.viewport.width}x${identity.viewport.height}`;
  return `${identity.name}  ${identity.engine}  profile=${identity.profile}  ${size}  ${identity.locale}  ${identity.timezone}  egress=${formatEgress(identity.egress)}`;
}

function parseIdentityViewport(opts: IdentityCreateOptions) {
  const width = opts.width === undefined ? undefined : parseIntArg(opts.width, "--width");
  const height = opts.height === undefined ? undefined : parseIntArg(opts.height, "--height");
  if (width === undefined && height === undefined) return undefined;
  return { width: width ?? 1280, height: height ?? 800 };
}

function parseIdentityEgress(raw: string | undefined, proxyAuthFile: string | undefined): EgressConfig | undefined {
  if (raw === undefined) {
    if (proxyAuthFile !== undefined) {
      throw new Error("--proxy-auth-file requires --egress proxy:<scheme>://<host>:<port>");
    }
    return undefined;
  }
  const egress = parseEgressCliSpec(raw, proxyAuthFile === undefined ? {} : { proxyAuthFile });
  if (egress.mode === "wireguard") {
    readVerifiedWireGuardConfigSummary(egress.configPath);
  }
  if (egress.mode === "proxy" && egress.authFile !== undefined) {
    verifyProxyAuthFile(egress.authFile);
  }
  return egress;
}

export async function runIdentityCreate(
  name: string,
  opts: IdentityCreateOptions,
): Promise<number> {
  return runReported(opts, async () => {
    const identity = await createBrowserIdentity({
      name,
      engine: opts.engine,
      profile: opts.profile,
      os: opts.os,
      viewport: parseIdentityViewport(opts),
      locale: opts.locale,
      timezone: opts.timezone,
      egress: parseIdentityEgress(opts.egress, opts.proxyAuthFile),
    });
    return {
      data: { identity },
      lines: [`created browser identity ${formatIdentityRow(identity)}`],
    };
  });
}

export async function runIdentityList(opts: BaseCliOptions): Promise<number> {
  return runReported(opts, async () => {
    const identities = await listBrowserIdentities();
    return {
      data: { identities },
      lines: identities.map(formatIdentityRow),
    };
  });
}

export async function runIdentityShow(name: string, opts: BaseCliOptions): Promise<number> {
  return runReported(opts, async () => {
    validateIdentityName(name);
    const identity = await getBrowserIdentity(name);
    if (identity === undefined) {
      throw new Error(`Browser identity "${name}" not found`);
    }
    return {
      data: { identity },
      lines: [formatIdentityRow(identity), `seed=${identity.fingerprintSeed}  os=${identity.os}`],
    };
  });
}

export async function runIdentityDelete(
  name: string,
  opts: BaseCliOptions & { yes?: boolean },
): Promise<number> {
  return runReported(opts, async () => {
    validateIdentityName(name);
    const answer = await confirm(
      `Delete browser identity "${name}"? (Underlying profile data is kept.)`,
      opts,
    );
    if (answer !== "yes") {
      throw new Error(
        answer === "non-interactive"
          ? "Identity deletion requires --yes without an interactive terminal"
          : "Identity deletion cancelled",
      );
    }
    const deleted = await deleteBrowserIdentity(name);
    if (!deleted) throw new Error(`Browser identity "${name}" not found`);
    return { data: { deleted: name }, lines: [`deleted browser identity ${name}`] };
  });
}

export async function runIdentityExitNodes(opts: BaseCliOptions): Promise<number> {
  return runReported(opts, async () => {
    const nodes = await listTailscaleExitNodes();
    return {
      data: { exitNodes: nodes },
      lines:
        nodes.length === 0
          ? ["no Tailscale exit nodes discovered"]
          : nodes.map(
              (n) =>
                `${n.hostName}  ${n.online ? "online" : "offline"}  ${n.dnsName}  ${n.ips.join(",")}`,
            ),
    };
  });
}
