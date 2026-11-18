/**
 * Which capabilities `ocl` implements as defined in this registry (the generated command, its
 * flags and --json output). Worker B (cli) adds a name when its command and tests land.
 * tests/capabilities/parity.test.ts reports the rest as pending.
 */
import type { CapabilityName } from "./index";

export const CLI_DONE: readonly CapabilityName[] = [];
