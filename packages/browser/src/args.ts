const RESERVED_ARG_PREFIXES = [
  "--profile-directory",
  "--enable-automation",
  "--headless",
  "--load-extension",
  "--disable-extensions",
  "--disable-extensions-except",
  "--remote-debugging-address",
  "--remote-debugging-pipe",
  "--remote-debugging-port",
  "--user-data-dir",
] as const;

/** Switches that could route around or weaken proxy egress. */
const PROXY_RESERVED_ARG_PREFIXES = [
  "--proxy-server",
  "--proxy-pac-url",
  "--proxy-auto-detect",
  "--proxy-bypass-list",
  "--no-proxy-server",
  "--host-resolver-rules",
  "--force-webrtc-ip-handling-policy",
  "--webrtc-ip-handling-policy",
  "--enable-quic",
] as const;

function matchesPrefix(arg: string, prefixes: readonly string[]): boolean {
  return prefixes.some((prefix) => arg === prefix || arg.startsWith(`${prefix}=`));
}

/**
 * Chrome switches for proxy egress through the sandbox's SOCKS5 port. Chrome
 * sends hostnames to a SOCKS5 proxy unresolved; the resolver rule stops any
 * local lookup, and WebRTC may only use proxied (TCP) paths.
 */
export function buildChromeProxyArgs(socksPort: number): string[] {
  return [
    `--proxy-server=socks5://127.0.0.1:${socksPort}`,
    "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1",
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    "--disable-quic",
  ];
}

/**
 * Allow only `about:blank`, `http:` and `https:` start URLs. A local file or a
 * value that reads as a flag never reaches the browser's argv.
 */
export function assertSafeStartUrl(url: string): string {
  if (url === "about:blank") return url;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Invalid browser start URL: ${url}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Refusing browser start URL with unsupported protocol: ${parsed.protocol}`,
    );
  }
  return url;
}

function assertSafeExtraArgs(args: string[], proxied: boolean): void {
  for (const arg of args) {
    const option = arg.trim().replace(/^-(?!-)/, "--");
    if (matchesPrefix(option, RESERVED_ARG_PREFIXES) || option.startsWith("--remote-debugging")) {
      throw new Error(`Browser extraArgs cannot override reserved option: ${arg}`);
    }
    if (proxied && matchesPrefix(option, PROXY_RESERVED_ARG_PREFIXES)) {
      throw new Error(`Browser extraArgs cannot override proxy egress option: ${arg}`);
    }
  }
}

export interface BuildChromeArgsOptions {
  /** Chrome `--user-data-dir`; the ephemeral profile. */
  profileDir: string;
  width?: number;
  height?: number;
  /** Disable Chrome's own sandbox. Off by default; only for constrained hosts. */
  noSandbox?: boolean;
  startUrl?: string;
  extraArgs?: string[];
  extensionDir?: string;
  /** Route all traffic through this sandbox SOCKS5 port (proxy egress). */
  socksProxyPort?: number;
}

/**
 * Build the argv array for a headed Chrome launched inside a private Xvfb.
 *
 * The lab extension stays in the same browser throughout a handoff.
 */
export function buildChromeArgs(opts: BuildChromeArgsOptions): string[] {
  if (opts.profileDir === "") {
    throw new Error("buildChromeArgs requires a non-empty profileDir");
  }
  const startUrl = opts.startUrl ?? "about:blank";
  assertSafeStartUrl(startUrl);
  if (opts.extraArgs !== undefined) {
    assertSafeExtraArgs(opts.extraArgs, opts.socksProxyPort !== undefined);
  }
  const args = [
    `--user-data-dir=${opts.profileDir}`,
    ...(opts.extensionDir ? [`--load-extension=${opts.extensionDir}`] : []),
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-sync",
    "--disable-notifications",
    // Internal policy invalidations start GCM even with sync and Web Push off.
    // Chromium has no GCM kill switch; sink all three transports on loopback.
    "--gcm-checkin-url=https://127.0.0.1:0",
    "--gcm-registration-url=https://127.0.0.1:0",
    "--gcm-mcs-endpoint=https://127.0.0.1:0",
    // Browser sign-in list-accounts polling and the on-device model manifest
    // fetch ignore the switches above; sink them on loopback like GCM.
    // The Gaia config sets the same origin as --gaia-url. That switch is on
    // Chrome's bad-flags list and shows an "unsupported command-line flag" bar.
    // --test-type would hide the bar but exposes chrome.test to extensions. See #348.
    `--gaia-config-contents=${JSON.stringify({ urls: { gaia_url: { url: "https://127.0.0.1:0" } } })}`,
    "--component-updater=url-source=https://127.0.0.1:0",
    "--disable-component-update",
    "--disable-domain-reliability",
    "--disable-client-side-phishing-detection",
    // Background networking is not a firewall. Disable independent vendor services
    // explicitly; see README's browser lab section for Chromium switch sources.
    // Prewarm loads Google Search in a hidden page of the current tab, so the
    // extension would report it as traffic of the page. See #692.
    "--disable-features=Translate,MediaRouter,AutofillServerCommunication,OptimizationHints,OptimizationTargetPrediction,OptimizationGuideModelExecution,NetworkTimeServiceQuerying,SafeBrowsingHashPrefixRealTimeLookups,AimEnabled,PreconnectToSearch,Prewarm",
    // Xvfb has no hardware GLX, so the default GL path gives no WebGL. ANGLE on
    // EGL uses the host GPU's render node, or llvmpipe when none is visible.
    "--use-gl=angle",
    "--use-angle=gl-egl",
    "--disable-dev-shm-usage",
    "--password-store=basic",
    "--use-mock-keychain",
  ];
  if (opts.width !== undefined && opts.height !== undefined) {
    args.push(`--window-size=${opts.width},${opts.height}`);
  }
  if (opts.noSandbox === true) {
    args.push("--no-sandbox");
  }
  if (opts.socksProxyPort !== undefined) {
    args.push(...buildChromeProxyArgs(opts.socksProxyPort));
  }
  if (opts.extraArgs !== undefined) {
    args.push(...opts.extraArgs);
  }
  args.push(startUrl);
  return args;
}
