import { describe, expect, it } from "vitest";
import { buildBrowserContainerSpec } from "../src/container.js";
import { argvUsesBrowserProfile } from "../src/profiles.js";
import { buildChromeArgs } from "../src/args.js";

describe("buildChromeArgs", () => {
  it("uses an ephemeral profile without an automation or debugging channel", () => {
    const args = buildChromeArgs({ profileDir: "/tmp/p" });
    expect(args).toContain("--user-data-dir=/tmp/p");
    expect(args).not.toContain("--remote-debugging-pipe");
    expect(args.some((arg) => /^--remote-debugging-(port|address)/.test(arg))).toBe(false);
    expect(args).toContain("--no-first-run");
    // The start URL is the final positional argument.
    expect(args[args.length - 1]).toBe("about:blank");
  });

  it("disables vendor background services without disabling web networking", () => {
    const args = buildChromeArgs({ profileDir: "/tmp/p" });
    for (const flag of [
      "--disable-background-networking",
      "--disable-sync",
      "--disable-notifications",
      "--gcm-checkin-url=https://127.0.0.1:0",
      "--gcm-registration-url=https://127.0.0.1:0",
      "--gcm-mcs-endpoint=https://127.0.0.1:0",
      '--gaia-config-contents={"urls":{"gaia_url":{"url":"https://127.0.0.1:0"}}}',
      "--component-updater=url-source=https://127.0.0.1:0",
      "--disable-component-update",
      "--disable-domain-reliability",
      "--disable-client-side-phishing-detection",
    ]) {
      expect(args).toContain(flag);
    }
    expect(args.filter((arg) => arg.startsWith("--disable-features="))).toEqual([
      "--disable-features=Translate,MediaRouter,AutofillServerCommunication,OptimizationHints,OptimizationTargetPrediction,OptimizationGuideModelExecution,NetworkTimeServiceQuerying,SafeBrowsingHashPrefixRealTimeLookups,AimEnabled,PreconnectToSearch,Prewarm",
    ]);
    expect(args).not.toContain("--remote-debugging-pipe");
    expect(args).not.toContain("--no-sandbox");
    // WebGL apps need the GPU path under Xvfb (#635).
    expect(args).toEqual(expect.arrayContaining(["--use-gl=angle", "--use-angle=gl-egl"]));
    expect(args).not.toContain("--disable-gpu");
    expect(args.some((arg) => /^(--headless|--proxy-server|--host-resolver-rules)/.test(arg))).toBe(false);
  });

  it("keeps the Gaia sink without a flag that shows Chrome's unsupported-flag bar", () => {
    const args = buildChromeArgs({ profileDir: "/tmp/p" });
    // --gaia-url is on Chrome's bad-flags list. --test-type would hide the bar
    // but exposes chrome.test to extensions, and --enable-automation would
    // replace it with an automation bar.
    expect(args.some((arg) => /^--(gaia-url|test-type|enable-automation)(=|$)/.test(arg))).toBe(false);
  });

  it("rejects start URLs that escape the web sandbox", () => {
    for (const startUrl of ["file:///etc/passwd", "chrome://settings", "data:text/html,x"]) {
      expect(() => buildChromeArgs({ profileDir: "/p", startUrl })).toThrow(
        /unsupported protocol/,
      );
    }
  });

  it("rejects extra args that override isolation or enable debugging", () => {
    for (const arg of [
      "--user-data-dir=/tmp/personal",
      "--remote-debugging-address=0.0.0.0",
      "--remote-debugging-port=9222",
      "-remote-debugging-pipe",
      "--enable-automation",
      " -enable-automation ",
      "-load-extension=/tmp/other",
      "--headless=new",
      "--load-extension=/tmp/foreign",
      "--remote-debugging-pipe",
      "--profile-directory=Default",
    ]) {
      expect(() =>
        buildChromeArgs({ profileDir: "/p", extraArgs: [arg] }),
      ).toThrow(/reserved option/);
    }
  });

  it("routes proxy egress through the sandbox SOCKS5 port with no local DNS or UDP WebRTC", () => {
    const args = buildChromeArgs({ profileDir: "/p", socksProxyPort: 1080, startUrl: "https://example.com" });
    expect(args).toEqual(expect.arrayContaining([
      "--proxy-server=socks5://127.0.0.1:1080",
      "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1",
      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
      "--disable-quic",
    ]));
    expect(args.at(-1)).toBe("https://example.com");
    expect(buildChromeArgs({ profileDir: "/p" }).some((arg) => arg.startsWith("--proxy-server"))).toBe(false);
    for (const arg of ["--proxy-server=direct://", "--no-proxy-server", "--host-resolver-rules=MAP * 1.2.3.4", "--enable-quic"]) {
      expect(() => buildChromeArgs({ profileDir: "/p", socksProxyPort: 1080, extraArgs: [arg] })).toThrow(/proxy egress/);
    }
  });
});

describe("buildBrowserContainerSpec", () => {
  const base = {
    sessionId: "brow-1",
    display: ":203",
    profileDir: "/home/u/.pickforge/lab/sessions/brow-1/profile",
    contextDir: "/opt/brontes/browser-container",
    image: "pickforge/lab-browser:abc",
    network: "pickforge-lab-browser",
    uid: 1000,
    gid: 1000,
  };

  it("keeps the container hardened and mounts only the session socket and profile", () => {
    const spec = buildBrowserContainerSpec(base);
    expect(argvUsesBrowserProfile(spec.runArgs, base.profileDir)).toBe(true);
    expect(spec.namePrefix).toBe("pickforge-brow-1");
    expect(spec.runArgs).toEqual(expect.arrayContaining([
      "--log-driver=none",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges:true",
      "seccomp=/opt/brontes/browser-container/seccomp.json",
      "--read-only",
      "--ipc=private",
      "type=bind,source=/tmp/.X11-unix/X203,target=/tmp/.X11-unix/X0",
      `type=bind,source=${base.profileDir},target=/data/profile`,
    ]));
    expect(spec.runArgs.filter((arg) => arg.startsWith("type=bind"))).toHaveLength(2);
    expect(spec.runArgs.at(-1)).toBe(base.image);
    expect(spec.runArgs.join(" ")).not.toMatch(/--privileged|--no-sandbox|unconfined|--network=host|--ipc=host/);
  });

  it("refuses paths and displays that docker would misread", () => {
    expect(() => buildBrowserContainerSpec({ ...base, profileDir: "/tmp/a,target=/etc" })).toThrow(/cannot mount/);
    expect(() => buildBrowserContainerSpec({ ...base, display: "host:0" })).toThrow(/local display/);
  });
});
