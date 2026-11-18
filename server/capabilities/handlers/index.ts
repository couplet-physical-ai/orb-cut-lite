/** every capability's server handler (dispatch.ts maps them by name; tests check none is missing) */
import type { HandlerEntry } from "../define";
import { ACCOUNT_HANDLERS } from "./account";
import { AGENT_HANDLERS } from "./agent";
import { CUT_HANDLERS } from "./cuts";
import { LOOK_HANDLERS } from "./look";
import { MEDIA_HANDLERS } from "./media";
import { RENDER_HANDLERS } from "./renders";
import { SHARE_HANDLERS } from "./share";
import { TIMELINE_HANDLERS } from "./timeline";
import { VERSION_HANDLERS } from "./versions";

export const HANDLERS: readonly HandlerEntry[] = [...ACCOUNT_HANDLERS, ...CUT_HANDLERS, ...TIMELINE_HANDLERS, ...LOOK_HANDLERS, ...VERSION_HANDLERS, ...SHARE_HANDLERS, ...MEDIA_HANDLERS, ...RENDER_HANDLERS, ...AGENT_HANDLERS];
