/**
 * The URL-import SSRF guard (server/media/ssrf.ts), no network and no database:
 * - `blockedReason`: every refused range on both sides of its edges, cloud metadata, and the IPv6
 *   forms that carry an IPv4 address (mapped, compatible, translated, NAT64, 6to4, Teredo);
 * - `checkImportUrl`: https, port 443, no credentials, <= 4000 characters, IP literals in any
 *   spelling the URL parser accepts (0x7f.1, 2130706433, [::ffff:7f00:1]);
 * - `resolvePublic`: one non-public DNS answer refuses the host; no answer is fetch_failed; the
 *   address never appears in the message;
 * - `OCL_IMPORT_ALLOW_PRIVATE` lifts only the address check, and only with dev identities on.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { CapabilityError } from "../../shared/capabilities/errors";
import { config } from "../../server/config";
import { blockedReason, checkImportUrl, resolvePublic, setLookupForTests } from "../../server/media/ssrf";

const mutable = config as unknown as { devAuth: boolean };

afterEach(() => {
  setLookupForTests(null);
  vi.unstubAllEnvs();
});

/** the CapabilityError a call throws (sync or async) */
async function failure(fn: () => unknown): Promise<CapabilityError> {
  try {
    await fn();
  } catch (err) {
    expect(err).toBeInstanceOf(CapabilityError);
    return err as CapabilityError;
  }
  throw new Error("expected a CapabilityError");
}

describe("blockedReason: IPv4", () => {
  const cases: [string, string | null][] = [
    // loopback 127/8
    ["126.255.255.255", null],
    ["127.0.0.0", "loopback"],
    ["127.0.0.1", "loopback"],
    ["127.255.255.255", "loopback"],
    ["128.0.0.0", null],
    // private 10/8
    ["9.255.255.255", null],
    ["10.0.0.0", "private"],
    ["10.255.255.255", "private"],
    ["11.0.0.0", null],
    // private 172.16/12
    ["172.15.255.255", null],
    ["172.16.0.0", "private"],
    ["172.31.255.255", "private"],
    ["172.32.0.0", null],
    // private 192.168/16
    ["192.167.255.255", null],
    ["192.168.0.0", "private"],
    ["192.168.255.255", "private"],
    ["192.169.0.0", null],
    // link-local 169.254/16 and the metadata service in it
    ["169.253.255.255", null],
    ["169.254.0.0", "link-local"],
    ["169.254.169.253", "link-local"],
    ["169.254.169.254", "metadata"],
    ["169.254.169.255", "link-local"],
    ["169.254.255.255", "link-local"],
    ["169.255.0.0", null],
    // CGNAT 100.64/10 (Alibaba metadata in it)
    ["100.63.255.255", null],
    ["100.64.0.0", "cgnat"],
    ["100.100.100.200", "metadata"],
    ["100.127.255.255", "cgnat"],
    ["100.128.0.0", null],
    // "this network" 0/8
    ["0.0.0.0", "unspecified"],
    ["0.255.255.255", "unspecified"],
    ["1.0.0.0", null],
    // multicast 224/4, reserved 240/4, broadcast
    ["223.255.255.255", null],
    ["224.0.0.0", "multicast"],
    ["239.255.255.255", "multicast"],
    ["240.0.0.0", "reserved"],
    ["255.255.255.254", "reserved"],
    ["255.255.255.255", "broadcast"],
    // benchmarking 198.18/15
    ["198.17.255.255", null],
    ["198.18.0.0", "benchmark"],
    ["198.19.255.255", "benchmark"],
    ["198.20.0.0", null],
    // documentation
    ["192.0.1.255", null],
    ["192.0.2.0", "documentation"],
    ["192.0.2.255", "documentation"],
    ["192.0.3.0", null],
    ["198.51.99.255", null],
    ["198.51.100.7", "documentation"],
    ["198.51.101.0", null],
    ["203.0.112.255", null],
    ["203.0.113.0", "documentation"],
    ["203.0.113.255", "documentation"],
    ["203.0.114.0", null],
    // IETF protocol assignments 192.0.0/24
    ["192.0.0.0", "reserved"],
    ["192.0.0.170", "reserved"],
    // Azure's wire server
    ["168.63.129.16", "metadata"],
    ["168.63.129.17", null],
    // public
    ["8.8.8.8", null],
    ["1.1.1.1", null],
    ["93.184.216.34", null],
  ];
  it.each(cases)("%s -> %s", (ip, reason) => {
    expect(blockedReason(ip)).toBe(reason);
  });
});

describe("blockedReason: IPv6", () => {
  const cases: [string, string | null][] = [
    ["::", "unspecified"],
    ["::1", "loopback"],
    ["0:0:0:0:0:0:0:1", "loopback"],
    ["[::1]", "loopback"],
    // IPv4-mapped, dotted and hex: the IPv4 address decides
    ["::ffff:127.0.0.1", "loopback"],
    ["::ffff:7f00:1", "loopback"],
    ["::FFFF:7F00:0001", "loopback"],
    ["::ffff:10.1.2.3", "private"],
    ["::ffff:a9fe:a9fe", "metadata"],
    ["::ffff:169.254.169.254", "metadata"],
    ["::ffff:c0a8:101", "private"],
    ["::ffff:0.0.0.0", "unspecified"],
    ["::ffff:8.8.8.8", null],
    ["::ffff:808:808", null],
    // IPv4-compatible (deprecated) and IPv4-translated
    ["::127.0.0.1", "loopback"],
    ["::10.0.0.1", "private"],
    ["::8.8.8.8", "reserved"],
    ["::ffff:0:7f00:1", "loopback"],
    ["::ffff:0:808:808", "reserved"],
    // NAT64 well-known 64:ff9b::/96 (the IPv4 decides) and local-use 64:ff9b:1::/48 (never public)
    ["64:ff9b::7f00:1", "loopback"],
    ["64:ff9b::10.1.2.3", "private"],
    ["64:ff9b::a9fe:a9fe", "metadata"],
    ["64:ff9b::808:808", null],
    ["64:ff9b:1::a00:1", "private"],
    ["64:ff9b:1::808:808", "reserved"],
    // 6to4 2002::/16: the embedded IPv4 decides
    ["2002:7f00:1::1", "loopback"],
    ["2002:a00:1::", "private"],
    ["2002:a9fe:a9fe::1", "metadata"],
    ["2002:808:808::1", null],
    // Teredo, documentation, the rest of 2001::/23
    ["2001::1", "teredo"],
    ["2001:0:4136:e378:8000:63bf:3fff:fdd2", "teredo"],
    ["2001:1ff:ffff::1", "reserved"],
    ["2001:200::1", null],
    ["2001:db8::1", "documentation"],
    ["2001:db7:ffff:ffff:ffff:ffff:ffff:ffff", null],
    ["2001:db9::", null],
    ["3fff::1", "documentation"],
    // ULA fc00::/7 (AWS metadata in it), link-local fe80::/10, site-local fec0::/10, multicast
    ["fbff:ffff:ffff:ffff:ffff:ffff:ffff:ffff", "reserved"],
    ["fc00::", "ula"],
    ["fd12:3456::1", "ula"],
    ["fd00:ec2::254", "metadata"],
    ["fd00:ec2::253", "ula"],
    ["fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff", "ula"],
    ["fe7f:ffff:ffff:ffff:ffff:ffff:ffff:ffff", "reserved"],
    ["fe80::", "link-local"],
    ["fe80::1%en0", "link-local"],
    ["febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff", "link-local"],
    ["fec0::1", "private"],
    ["ff00::", "multicast"],
    ["ff02::1", "multicast"],
    // discard-only, outside global unicast
    ["100::1", "reserved"],
    ["1fff:ffff:ffff:ffff:ffff:ffff:ffff:ffff", "reserved"],
    ["4000::1", "reserved"],
    // public
    ["2000::1", null],
    ["2606:4700:4700::1111", null],
    ["2001:4860:4860::8888", null],
    ["3ffe:ffff::1", null],
  ];
  it.each(cases)("%s -> %s", (ip, reason) => {
    expect(blockedReason(ip)).toBe(reason);
  });

  it("anything that is not an IP address is 'invalid'", () => {
    for (const s of ["", "example.com", "1.2.3", "127.1", "0x7f.0.0.1", "256.0.0.1", "1.2.3.4.5", "::g", "1:2:3:4:5:6:7:8:9", "127.0.0.01"]) expect(blockedReason(s), s).toBe("invalid");
  });
});

describe("checkImportUrl", () => {
  const refused = async (url: string) => (await failure(() => checkImportUrl(url))).body;

  it("accepts a public https URL on 443 and returns it parsed", () => {
    expect(checkImportUrl("https://example.com/a/b-roll.mp4?x=1").hostname).toBe("example.com");
    expect(checkImportUrl("https://example.com:443/a.mp4").port).toBe("");
    expect(checkImportUrl("  https://8.8.8.8/a.mp4 ").hostname).toBe("8.8.8.8");
    expect(checkImportUrl("https://[2606:4700:4700::1111]/a.mp4").hostname).toBe("[2606:4700:4700::1111]");
  });

  it("refuses other schemes, other ports, credentials, overlong and invalid URLs", async () => {
    for (const [url, reason] of [
      ["http://example.com/a.mp4", "scheme"],
      ["ftp://example.com/a.mp4", "scheme"],
      ["file:///etc/passwd", "scheme"],
      ["data:video/mp4;base64,AAAA", "scheme"],
      ["https://example.com:8443/a.mp4", "port"],
      ["https://example.com:80/a.mp4", "port"],
      ["https://example.com:0443/a.mp4", null],
      ["https://user:pw@example.com/a.mp4", "credentials"],
      ["https://user@example.com/a.mp4", "credentials"],
      ["https://:pw@example.com/a.mp4", "credentials"],
      ["not a url", "invalid"],
      ["", "empty"],
      [`https://example.com/${"a".repeat(4000)}`, "too_long"],
    ] as const) {
      if (reason === null) {
        expect(checkImportUrl(url).port).toBe("");
        continue;
      }
      const body = await refused(url);
      expect(body.code, url).toBe("url_not_allowed");
      expect(body.status).toBe(400);
      expect(body.details?.reason, url).toBe(reason);
    }
    expect(checkImportUrl(`https://example.com/${"a".repeat(4000 - "https://example.com/".length)}`).hostname).toBe("example.com");
  });

  it("refuses non-public IP literals in every spelling the URL parser normalizes", async () => {
    for (const [url, reason] of [
      ["https://127.0.0.1/a.mp4", "loopback"],
      ["https://127.1/a.mp4", "loopback"],
      ["https://0x7f.1/a.mp4", "loopback"],
      ["https://2130706433/a.mp4", "loopback"],
      ["https://0177.0.0.1/a.mp4", "loopback"],
      ["https://[::1]/a.mp4", "loopback"],
      ["https://[::ffff:127.0.0.1]/a.mp4", "loopback"],
      ["https://[::ffff:7f00:1]/a.mp4", "loopback"],
      ["https://169.254.169.254/latest/meta-data/", "metadata"],
      ["https://[fd00:ec2::254]/latest/meta-data/", "metadata"],
      ["https://100.100.100.200/", "metadata"],
      ["https://10.0.0.1/a.mp4", "private"],
      ["https://[fe80::1]/a.mp4", "link-local"],
      ["https://0.0.0.0/a.mp4", "unspecified"],
      ["https://[64:ff9b::a00:1]/a.mp4", "private"],
    ] as const) {
      const body = await refused(url);
      expect(body.code, url).toBe("url_not_allowed");
      expect(body.details?.reason, url).toBe(reason);
    }
  });

  it("OCL_IMPORT_ALLOW_PRIVATE lifts only the address check, and only with dev identities", async () => {
    vi.stubEnv("OCL_IMPORT_ALLOW_PRIVATE", "1");
    expect(config.devAuth).toBe(true);
    expect(checkImportUrl("https://127.0.0.1/a.mp4").hostname).toBe("127.0.0.1");
    expect((await refused("http://127.0.0.1/a.mp4")).details?.reason).toBe("scheme");
    expect((await refused("https://127.0.0.1:8443/a.mp4")).details?.reason).toBe("port");
    expect((await refused("https://u:p@127.0.0.1/a.mp4")).details?.reason).toBe("credentials");
    mutable.devAuth = false;
    try {
      expect((await refused("https://127.0.0.1/a.mp4")).details?.reason).toBe("loopback");
      setLookupForTests(async () => [{ address: "10.0.0.5", family: 4 }]);
      expect((await failure(() => resolvePublic("internal.example"))).body.code).toBe("url_not_allowed");
    } finally {
      mutable.devAuth = true;
    }
  });
});

describe("resolvePublic", () => {
  it("returns the first address when every answer is public", async () => {
    const calls: string[] = [];
    setLookupForTests(async (host) => {
      calls.push(host);
      return [
        { address: "93.184.216.34", family: 4 },
        { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 },
      ];
    });
    expect(await resolvePublic("example.com")).toEqual({ address: "93.184.216.34", family: 4 });
    expect(calls).toEqual(["example.com"]);
  });

  it("refuses the host when ANY answer is not public, and never names the address", async () => {
    for (const bad of ["10.0.0.5", "127.0.0.1", "169.254.169.254", "::1", "::ffff:10.0.0.5", "::ffff:a00:5", "fd00:ec2::254", "64:ff9b::7f00:1", "0.0.0.0"]) {
      setLookupForTests(async () => [
        { address: "93.184.216.34", family: 4 },
        { address: bad, family: bad.includes(":") ? 6 : 4 },
      ]);
      const err = await failure(() => resolvePublic("mixed.example"));
      expect(err.body.code, bad).toBe("url_not_allowed");
      expect(err.message).not.toContain(bad);
      expect(err.message).toContain("mixed.example");
    }
  });

  it("checks an IP literal as is, without DNS", async () => {
    const lookup = vi.fn(async () => [{ address: "93.184.216.34", family: 4 as const }]);
    setLookupForTests(lookup);
    expect(await resolvePublic("8.8.8.8")).toEqual({ address: "8.8.8.8", family: 4 });
    expect(await resolvePublic("[2606:4700:4700::1111]")).toEqual({ address: "2606:4700:4700::1111", family: 6 });
    expect((await failure(() => resolvePublic("127.0.0.1"))).body.code).toBe("url_not_allowed");
    expect((await failure(() => resolvePublic("[::1]"))).body.code).toBe("url_not_allowed");
    expect(lookup).not.toHaveBeenCalled();
  });

  it("no answer is fetch_failed (not found / not resolvable now); a non-IP answer is refused", async () => {
    setLookupForTests(async () => {
      throw Object.assign(new Error("getaddrinfo ENOTFOUND nowhere.example"), { code: "ENOTFOUND" });
    });
    let err = await failure(() => resolvePublic("nowhere.example"));
    expect(err.body.code).toBe("fetch_failed");
    expect(err.body.details?.reason).toBe("dns_not_found");
    setLookupForTests(async () => {
      throw Object.assign(new Error("queryA ESERVFAIL"), { code: "ESERVFAIL" });
    });
    err = await failure(() => resolvePublic("flaky.example"));
    expect(err.body.details?.reason).toBe("dns_error");
    setLookupForTests(async () => []);
    expect((await failure(() => resolvePublic("empty.example"))).body.code).toBe("fetch_failed");
    setLookupForTests(async () => [{ address: "not-an-ip", family: 4 }]);
    expect((await failure(() => resolvePublic("weird.example"))).body.code).toBe("url_not_allowed");
  });

  it("OCL_IMPORT_ALLOW_PRIVATE (dev identities on) lets private answers through", async () => {
    vi.stubEnv("OCL_IMPORT_ALLOW_PRIVATE", "1");
    setLookupForTests(async () => [{ address: "127.0.0.1", family: 4 }]);
    expect(await resolvePublic("fixture.test")).toEqual({ address: "127.0.0.1", family: 4 });
    vi.stubEnv("OCL_IMPORT_ALLOW_PRIVATE", "0");
    expect((await failure(() => resolvePublic("fixture.test"))).body.code).toBe("url_not_allowed");
  });
});
