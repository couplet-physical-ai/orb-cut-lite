/** share_get, share_set, share_remove */
import * as share from "../../../shared/capabilities/share";
import { CapabilityError } from "../../../shared/capabilities/errors";
import type { Cut, Member } from "../../../shared/protocol/cuts";
import type { ServerContext } from "../context";
import { handler, needCut } from "../define";
import { cutUrl, memberOut } from "../out";
import type { ResolvedCut } from "../resolve";

async function shareState(ctx: ServerContext, cut: ResolvedCut) {
  const c = await ctx.rest<Cut>("GET", `/api/cuts/${cut.id}`);
  return { members: (c.members ?? []).map(memberOut), general_access: c.general_access, your_role: c.role, url: cutUrl(ctx.origin, cut.id) };
}

const ACCESS_WORDS = { edit: "everyone at Exowatt can edit", view: "everyone at Exowatt can view", none: "only the people listed" } as const;

function shareText(s: Awaited<ReturnType<typeof shareState>>): string {
  return [...s.members.map((m) => `${m.name} <${m.email}>  ${m.role}`), `General access: ${ACCESS_WORDS[s.general_access]}.`].join("\n");
}

export const SHARE_HANDLERS = [
  handler(share.share_get, async (_input, ctx, r) => {
    const cut = needCut(r);
    const s = await shareState(ctx, cut);
    return { data: s, message: `“${cut.name}”: ${s.members.length} ${s.members.length === 1 ? "person" : "people"} by name; ${ACCESS_WORDS[s.general_access]}; you are ${s.your_role === "owner" ? "the owner" : `${s.your_role === "editor" ? "an" : "a"} ${s.your_role}`}.`, text: shareText(s) };
  }),

  handler(share.share_set, async (input, ctx, r) => {
    const cut = needCut(r);
    if (input.people && input.emails) throw new CapabilityError("invalid_input", "Give people or emails (+ role), not both.", { details: { errors: [{ path: "emails", message: "use people or emails" }] } });
    if (input.role && !input.emails) throw new CapabilityError("invalid_input", "role goes with emails.", { details: { errors: [{ path: "role", message: "only with emails" }] } });
    const changes = input.people ?? (input.emails ?? []).map((email) => ({ email, role: input.role ?? "editor" }));
    if (!changes.length && !input.general_access) throw new CapabilityError("invalid_input", "Nothing to change: give people (or emails) and/or general_access.", { details: { errors: [{ path: "people", message: "nothing to change" }] } });
    const said: string[] = [];
    if (changes.length) {
      await ctx.rest<Member[]>("PUT", `/api/cuts/${cut.id}/members`, { members: changes });
      said.push(changes.map((c) => (c.role === "owner" ? `handed the cut to ${c.email}` : `${c.email} is ${c.role === "editor" ? "an editor" : "a viewer"}`)).join(", "));
    }
    if (input.general_access) {
      await ctx.rest<Cut>("PATCH", `/api/cuts/${cut.id}`, { general_access: input.general_access });
      said.push(ACCESS_WORDS[input.general_access]);
    }
    const s = await shareState(ctx, cut);
    return { data: s, message: `Shared “${cut.name}”: ${said.join("; ")}.`, text: shareText(s) };
  }),

  handler(share.share_remove, async (input, ctx, r) => {
    const cut = needCut(r);
    const before = await shareState(ctx, cut);
    for (const email of input.emails) await ctx.rest("DELETE", `/api/cuts/${cut.id}/members/${encodeURIComponent(email)}`);
    const self = input.emails.includes(ctx.caller.email.toLowerCase());
    let s: typeof before;
    try {
      s = await shareState(ctx, cut);
    } catch (err) {
      if (!(err instanceof CapabilityError && err.body.code === "not_found") || !self) throw err;
      s = { ...before, members: before.members.filter((m) => !input.emails.includes(m.email.toLowerCase())) };
      return { data: s, message: `You left “${cut.name}”; you can no longer open it.` };
    }
    return { data: s, message: `Removed ${input.emails.join(", ")} from “${cut.name}”${self ? " (you left; general access still applies to you)" : ""}.`, text: shareText(s) };
  }),
];
