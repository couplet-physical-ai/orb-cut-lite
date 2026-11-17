import { exportJWK, generateKeyPair, SignJWT, createLocalJWKSet, type JWK } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { emailAllowed, parseAudiences, pickIdentity, resolveCaller, setApiKeyResolver, setJwksForTests } from "../../server/auth";
import { config } from "../../server/config";
import { resolveRole, atLeast } from "../../server/access";
import { contentDisposition, parseRange } from "../../server/storage";

const headers = (h: Record<string, string>) => new Headers(h);
const url = (q = "") => new URL(`http://localhost/api/me${q}`);
const mutable = config as unknown as { devAuth: boolean; auth: { audiences: string[]; allowedDomains: string[]; trustHeadersWithoutJwt: boolean; devUserEmail: string } };

describe("auth helpers", () => {
  it("splits EXOWATT_AUTH_AUDIENCE on commas", () => {
    expect(parseAudiences("a.apps.googleusercontent.com, b.apps.googleusercontent.com,,a.apps.googleusercontent.com")).toEqual(["a.apps.googleusercontent.com", "b.apps.googleusercontent.com"]);
    expect(parseAudiences("")).toEqual([]);
  });
  it("checks the email domain exactly", () => {
    expect(emailAllowed("Maya@Exowatt.com", ["exowatt.com"])).toBe(true);
    expect(emailAllowed("maya@exowatt.com.evil.io", ["exowatt.com"])).toBe(false);
    expect(emailAllowed("a@b@exowatt.com", ["exowatt.com"])).toBe(false);
    expect(emailAllowed("maya@sub.exowatt.com", ["exowatt.com"])).toBe(false);
  });
  it("picks identity from verified claims and cross-checks the edge header", () => {
    expect(pickIdentity({ email: "maya@exowatt.com", email_verified: true, name: "Maya Ortiz" }, "maya@exowatt.com")).toMatchObject({ email: "maya@exowatt.com", name: "Maya Ortiz" });
    expect(pickIdentity({ email: "maya@exowatt.com" }, "bob@exowatt.com")).toBeNull();
    expect(pickIdentity({ email: "maya@exowatt.com", email_verified: false })).toBeNull();
  });
});

describe("resolveCaller", () => {
  const saved = { ...mutable.auth, devAuth: mutable.devAuth };
  let sign: (claims: Record<string, unknown>, aud: string) => Promise<string>;

  beforeAll(async () => {
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const jwk = (await exportJWK(publicKey)) as JWK;
    jwk.kid = "test";
    jwk.alg = "RS256";
    setJwksForTests(createLocalJWKSet({ keys: [jwk] }));
    sign = (claims, aud) =>
      new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "test" }).setIssuer("https://accounts.google.com").setAudience(aud).setIssuedAt().setExpirationTime("5m").sign(privateKey);
    mutable.auth.audiences = ["proxy-client", "gcloud-client"];
    mutable.auth.allowedDomains = ["exowatt.com"];
    mutable.auth.devUserEmail = "";
  });
  afterAll(() => {
    setJwksForTests(null);
    Object.assign(mutable.auth, { audiences: saved.audiences, allowedDomains: saved.allowedDomains, trustHeadersWithoutJwt: saved.trustHeadersWithoutJwt, devUserEmail: saved.devUserEmail });
    mutable.devAuth = saved.devAuth;
    setApiKeyResolver(async () => null);
  });

  it("accepts a Google ID token for any listed audience", async () => {
    const t = await sign({ email: "maya@exowatt.com", email_verified: true, name: "Maya Ortiz" }, "gcloud-client");
    const c = await resolveCaller(headers({ authorization: `Bearer ${t}`, "x-auth-request-email": "maya@exowatt.com" }), url());
    expect(c).toMatchObject({ email: "maya@exowatt.com", name: "Maya Ortiz", auth: "sso" });
  });

  it("rejects other audiences, other domains, mismatched edge emails, and never falls back to headers", async () => {
    const wrongAud = await sign({ email: "maya@exowatt.com" }, "someone-else");
    expect(await resolveCaller(headers({ authorization: `Bearer ${wrongAud}`, "x-auth-request-email": "maya@exowatt.com" }), url())).toBeNull();
    const outside = await sign({ email: "eve@example.com" }, "proxy-client");
    expect(await resolveCaller(headers({ authorization: `Bearer ${outside}` }), url())).toBeNull();
    const ok = await sign({ email: "maya@exowatt.com" }, "proxy-client");
    expect(await resolveCaller(headers({ authorization: `Bearer ${ok}`, "x-auth-request-email": "bob@exowatt.com" }), url())).toBeNull();
    expect(await resolveCaller(headers({ authorization: "Bearer garbage", "x-auth-request-email": "maya@exowatt.com" }), url())).toBeNull();
  });

  it("routes ocl_ keys to the installed resolver only", async () => {
    const key = `ocl_${"x".repeat(32)}`;
    expect(await resolveCaller(headers({ authorization: `Bearer ${key}` }), url())).toBeNull();
    setApiKeyResolver(async (t) => (t === key ? { email: "bob@exowatt.com", name: "Bob", picture: null, auth: "key", keyId: "k1" } : null));
    expect(await resolveCaller(headers({ authorization: `Bearer ${key}` }), url())).toMatchObject({ email: "bob@exowatt.com", auth: "key" });
  });

  it("honours ?as= / x-dev-user only outside production", async () => {
    mutable.devAuth = true;
    expect(await resolveCaller(headers({}), url("?as=alice@exowatt.com"))).toMatchObject({ email: "alice@exowatt.com", auth: "dev" });
    expect(await resolveCaller(headers({ "x-dev-user": "Bob@Exowatt.com" }), url())).toMatchObject({ email: "bob@exowatt.com" });
    mutable.devAuth = false;
    expect(await resolveCaller(headers({}), url("?as=alice@exowatt.com"))).toBeNull();
    expect(await resolveCaller(headers({ "x-auth-request-email": "alice@exowatt.com" }), url())).toBeNull();
    mutable.auth.trustHeadersWithoutJwt = true;
    expect(await resolveCaller(headers({ "x-auth-request-email": "alice@exowatt.com" }), url())).toMatchObject({ email: "alice@exowatt.com", auth: "sso" });
    mutable.auth.trustHeadersWithoutJwt = false;
    mutable.devAuth = true;
  });
});

describe("access rules", () => {
  const cut = { owner_email: "owner@exowatt.com", general_access: "edit" as const, archived_at: null };
  it("owner, member row, then general access", () => {
    expect(resolveRole(cut, "Owner@exowatt.com", null)).toBe("owner");
    expect(resolveRole(cut, "v@exowatt.com", "viewer")).toBe("viewer");
    expect(resolveRole(cut, "x@exowatt.com", null)).toBe("editor");
    expect(resolveRole({ ...cut, general_access: "view" }, "x@exowatt.com", null)).toBe("viewer");
    expect(resolveRole({ ...cut, general_access: "none" }, "x@exowatt.com", null)).toBeNull();
    expect(resolveRole({ ...cut, archived_at: new Date() }, "owner@exowatt.com", null)).toBeNull();
    expect(atLeast("editor", "viewer")).toBe(true);
    expect(atLeast("viewer", "editor")).toBe(false);
  });
});

describe("storage ranges", () => {
  it("parses single ranges, suffixes and open ends", () => {
    expect(parseRange("bytes=0-99", 1000)).toEqual({ start: 0, end: 99 });
    expect(parseRange("bytes=900-", 1000)).toEqual({ start: 900, end: 999 });
    expect(parseRange("bytes=-100", 1000)).toEqual({ start: 900, end: 999 });
    expect(parseRange("bytes=0-5000", 1000)).toEqual({ start: 0, end: 999 });
    expect(parseRange("bytes=1000-", 1000)).toBe("unsatisfiable");
    expect(parseRange("items=0-1", 1000)).toBeNull();
    expect(parseRange(null, 1000)).toBeNull();
  });

  it("content-disposition is a valid header for any name (non-Latin-1 cut names used to 500 the download)", () => {
    const v = contentDisposition("attachment", "Austin HQ — site film v2 «final» 日本.mp4");
    expect(v).toBe(`attachment; filename="Austin HQ _ site film v2 _final_ __.mp4"; filename*=UTF-8''Austin%20HQ%20%E2%80%94%20site%20film%20v2%20%C2%ABfinal%C2%BB%20%E6%97%A5%E6%9C%AC.mp4`);
    expect(() => new Headers({ "content-disposition": v })).not.toThrow();
    expect(contentDisposition("inline", `a "quoted" back\\slash (1)'s*.mp4`)).toBe(`inline; filename="a _quoted_ back_slash (1)'s*.mp4"; filename*=UTF-8''a%20%22quoted%22%20back%5Cslash%20%281%29%27s%2A.mp4`);
    // a fetch Response accepts it (the server builds one per download)
    expect(new Response("x", { headers: { "content-disposition": contentDisposition("attachment", "Launch — v2.mp4") } }).headers.get("content-disposition")).toContain("filename*=UTF-8''Launch%20%E2%80%94%20v2.mp4");
  });
});
