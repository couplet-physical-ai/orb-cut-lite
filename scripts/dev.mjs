// `npm run dev`: the Node server (tsx watch, PORT default 8000) + Vite (5173) proxying /api,
// /collab, /mcp and /preview to it. Ctrl-C stops both.
import { spawn } from "node:child_process";

const env = { ...process.env, PORT: process.env.PORT || "8000", NODE_ENV: process.env.NODE_ENV || "development" };
const procs = [
  spawn("npx", ["tsx", "watch", "--clear-screen=false", "server/index.ts"], { stdio: "inherit", env }),
  spawn("npx", ["vite"], { stdio: "inherit", env }),
];
const stop = () => {
  for (const p of procs) p.kill("SIGTERM");
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
for (const p of procs)
  p.on("exit", (code) => {
    stop();
    process.exitCode = code ?? 0;
  });
