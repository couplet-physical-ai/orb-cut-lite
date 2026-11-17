/** `ocl serve`: the server's environment, data folders, and the machine check (no real services). */
import { createServer } from "node:net";
import { describe, expect, it } from "vitest";
import { agentConfigured, defaultDataDir, serveEnv, type ServeOptions } from "../../cli/commands/serve";
import { checkInstall, checkNode, databaseName, redactUrl, versionAtLeast } from "../../cli/doctor";
import { sandbox } from "./helpers";

const opts: ServeOptions = {
  root: "/opt/ocl",
  port: 8790,
  lan: false,
  user: "maya@exowatt.com",
  databaseUrl: "postgresql://localhost:5432/orb_cut_lite",
  dataDir: "/data/ocl",
  python: "/opt/homebrew/bin/python3.14",
  ffmpeg: "/opt/homebrew/bin/ffmpeg",
};

describe("serveEnv", () => {
  const parent = {
    PATH: "/usr/bin",
    DATABASE_URL: "postgresql://prod/other_app",
    S3_BUCKET: "prod-bucket",
    S3_ENDPOINT_URL: "https://s3",
    EXOWATT_AUTH_AUDIENCE: "x",
    NODE_ENV: "production",
    LLM_GATEWAY_URL: "https://llm.dev.exowatt.com",
    LLM_API_KEY: "sk-test",
    BINGO_API_KEY: "b",
  };

  it("runs a single-user dev server on loopback with its own database and folders", () => {
    const env = serveEnv(parent, opts);
    expect(env).toMatchObject({
      NODE_ENV: "development",
      HOST: "127.0.0.1",
      PORT: "8790",
      APP_BASE_URL: "http://127.0.0.1:8790",
      DATABASE_URL: opts.databaseUrl,
      DEV_USER_EMAIL: "maya@exowatt.com",
      STORAGE_DIR: "/data/ocl/storage",
      WORK_DIR: "/data/ocl/work",
      WEB_DIR: "/opt/ocl/dist/web",
      MIGRATIONS_DIR: "/opt/ocl/migrations",
      RENDERER_DIR: "/opt/ocl/renderer",
      OCL_PYTHON: opts.python,
      ORB_FFMPEG: opts.ffmpeg,
      MIGRATE_ON_START: "1",
      PATH: "/usr/bin",
    });
    // never another app's database or cloud storage; the agent's gateway passes through
    expect(env.S3_BUCKET).toBeUndefined();
    expect(env.S3_ENDPOINT_URL).toBeUndefined();
    expect(env.EXOWATT_AUTH_AUDIENCE).toBeUndefined();
    expect(env.LLM_GATEWAY_URL).toBe("https://llm.dev.exowatt.com");
    expect(env.LLM_API_KEY).toBe("sk-test");
    expect(env.BINGO_API_KEY).toBe("b");
    expect(env.EXOWATT_AUTH_ALLOWED_EMAIL_DOMAINS).toBe("exowatt.com");
  });

  it("--lan listens everywhere and lets each guest pick themselves (no default identity)", () => {
    const env = serveEnv({}, { ...opts, lan: true, user: "me@example.org" });
    expect(env.HOST).toBe("0.0.0.0");
    expect(env.DEV_USER_EMAIL).toBeUndefined();
    expect(env.EXOWATT_AUTH_ALLOWED_EMAIL_DOMAINS).toBe("exowatt.com,example.org");
  });

  it("knows when the agent can run", () => {
    expect(agentConfigured({})).toBeNull();
    expect(agentConfigured({ LLM_GATEWAY_URL: "https://g" })).toBeNull();
    expect(agentConfigured({ LLM_GATEWAY_URL: "https://g", LLM_API_KEY: "k" })).toBe("https://g");
    expect(agentConfigured({ ANTHROPIC_API_KEY: "k" })).toBe("Anthropic API");
  });
});

describe("folders and checks", () => {
  it("puts data in Application Support on macOS and XDG elsewhere", () => {
    expect(defaultDataDir({ HOME: "/Users/m" }, "darwin")).toBe("/Users/m/Library/Application Support/Orb Cut Lite");
    expect(defaultDataDir({ HOME: "/home/m" }, "linux")).toBe("/home/m/.local/share/orb-cut-lite");
    expect(defaultDataDir({ HOME: "/home/m", XDG_DATA_HOME: "/xdg" }, "linux")).toBe("/xdg/orb-cut-lite");
  });

  it("compares versions and validates names", () => {
    expect(versionAtLeast("22.12.0", "22.12.0")).toBe(true);
    expect(versionAtLeast("26.1.0", "22.12.0")).toBe(true);
    expect(versionAtLeast("22.11.9", "22.12.0")).toBe(false);
    expect(versionAtLeast("3.9.6", "3.11")).toBe(false);
    expect(versionAtLeast("3.14.8", "3.11")).toBe(true);
    expect(checkNode("20.18.0")).toMatchObject({ level: "fail" });
    expect(checkNode("22.12.0")).toMatchObject({ level: "ok" });
    expect(databaseName("postgresql://localhost/orb_cut_lite")).toBe("orb_cut_lite");
    expect(() => databaseName('postgresql://localhost/x";drop')).toThrow(/letters, digits/);
    expect(redactUrl("postgresql://me:secret@db:5432/x")).toBe("postgresql://me:***@db:5432/x");
    expect(checkInstall("/nonexistent/ocl")).toMatchObject({ level: "fail" });
  });

  it("serve --check reports what is missing, with fixes, and exits 1", async () => {
    const port = await new Promise<number>((resolve) => {
      const s = createServer().listen(0, "127.0.0.1", () => {
        const p = (s.address() as { port: number }).port;
        s.close(() => resolve(p));
      });
    });
    const sb = sandbox({ ORB_FFMPEG: "/nonexistent/ffmpeg", OCL_PYTHON: "/nonexistent/python3" });
    try {
      const r = await sb.run(["serve", "--check", "--json", "--port", String(port), "--database-url", `postgresql://nobody@127.0.0.1:${port}/ocl_check`]);
      expect(r.code).toBe(1);
      const j = JSON.parse(r.stdout) as { ok: boolean; checks: { name: string; level: string; fix?: string }[] };
      expect(j.ok).toBe(false);
      const by = Object.fromEntries(j.checks.map((c) => [c.name, c]));
      expect(by.node.level).toBe("ok");
      expect(by.ffmpeg).toMatchObject({ level: "fail" });
      expect(by.ffmpeg.fix).toMatch(/ffmpeg/);
      expect(by.python).toMatchObject({ level: "fail" });
      expect(by.python.fix).toMatch(/OCL_PYTHON/);
      // PostgreSQL is a service the user starts: reported, not fatal for --check
      expect(by.postgres.level).toBe("warn");
      expect(by.postgres.fix).toMatch(/postgresql/);
      const text = await sb.run(["serve", "--check", "--port", String(port), "--database-url", `postgresql://nobody@127.0.0.1:${port}/ocl_check`]);
      expect(text.stdout).toContain("not ready");
      expect(text.stdout).toContain("fix:");
      expect((await sb.run(["serve", "--check", "--database-url", "postgresql://h/bad;name"])).code).toBe(2);
    } finally {
      sb.cleanup();
    }
  });
});
