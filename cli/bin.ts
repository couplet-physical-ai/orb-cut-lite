/**
 * Entry point of the `orb-cut-lite` / `ocl` executable (bundled to cli/ocl.mjs by
 * packaging/build.mjs; from source: `npx tsx cli/bin.ts`). Exits once stdout is flushed, so piped
 * JSON is never cut short.
 */
import { main } from "./main";

main(process.argv.slice(2)).then(
  (code) => {
    process.stdout.write("", () => process.exit(code));
  },
  (err: unknown) => {
    process.stderr.write(`ocl: ${(err as Error)?.stack ?? String(err)}\n`);
    process.exit(1);
  },
);
