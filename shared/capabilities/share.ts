/** Sharing: members, roles, ownership, general access. */
import { z } from "zod";
import { capability, cut, READ, REMOVE, SET } from "./define";
import { AccessOut, MemberOut } from "./outputs";
import { Email } from "./refs";

const ShareOut = z.looseObject({
  members: z.array(MemberOut).describe("the owner first, then members by name"),
  general_access: AccessOut.describe("what everyone else at Exowatt gets: edit (editor), view (viewer) or none"),
  your_role: z.enum(["owner", "editor", "viewer"]),
  url: z.string().describe("the editor link to send people"),
});

export const share_get = capability({
  name: "share_get",
  group: "share",
  title: "See who has access",
  summary: "See who can open a cut: members with their roles, general access, and the link",
  description:
    "The Share dialog as data: the owner and members (email, name, role, who added them, when), the general access everyone else at Exowatt gets (edit, view or none), your role, and the editor link. Read-only.\n\nExample: `{\"cut\": \"Launch teaser\"}`.",
  input: z.strictObject({ cut }),
  output: ShareOut,
  annotations: READ,
  role: "viewer",
  errors: [],
  rest: ["GET /api/cuts/:id/members"],
  cli: { path: ["share"], aliases: [["share", "show"], ["share", "ls"], ["members"]], positionals: [{ field: "cut", label: "CUT", optional: true }] },
  examples: [{ title: "Who has access", mcp: { cut: "Launch teaser" }, cli: "ocl share" }],
});

export const share_set = capability({
  name: "share_set",
  group: "share",
  title: "Share a cut",
  summary: "Add people or change their role (editor, viewer; owner hands the cut over), and/or set general access",
  description: [
    "Change who can open the cut, live (open editors switch at once):",
    "- `people`: add each email with a role, or change their role. The owner may change anyone; `role: \"owner\"` hands the cut over (you become an editor). Editors may only ADD new people (editor or viewer). Viewers can't share.",
    "- `general_access` (owner only): what everyone else at Exowatt gets: `edit`, `view` or `none` (only the people listed).",
    "Answers the new member list. Find emails with people_search.",
    "",
    'Example: `{"cut": "Launch teaser", "people": [{"email": "ada@exowatt.com", "role": "editor"}], "general_access": "view"}`.',
  ].join("\n"),
  input: z.strictObject({
    cut,
    people: z
      .array(z.strictObject({ email: Email.describe("their email address (exowatt.com)"), role: z.enum(["owner", "editor", "viewer"]).describe("their role; owner hands the cut over") }))
      .min(1)
      .max(50)
      .optional()
      .describe("people to add or change, each with a role, applied in order"),
    emails: z.array(Email).min(1).max(50).optional().describe("shortcut: these people all get `role`"),
    role: z.enum(["owner", "editor", "viewer"]).optional().describe("with emails: their role (default editor)"),
    general_access: z.enum(["edit", "view", "none"]).optional().describe("what everyone else at Exowatt gets (owner only)"),
  }),
  output: ShareOut,
  annotations: SET,
  role: "editor",
  errors: [],
  rest: ["PUT /api/cuts/:id/members", "PATCH /api/cuts/:id"],
  cli: [
    {
      path: ["share", "add"],
      aliases: [["share", "set"]],
      summary: "Add people (or change their role): `ocl share add [CUT] EMAIL… --role editor|viewer|owner`",
      positionals: [{ field: "cut", label: "CUT", optional: true }, { field: "emails", label: "EMAIL", variadic: true }],
      flags: { people: { hidden: true } },
    },
    {
      path: ["share", "access"],
      summary: "Set general access: `ocl share access [CUT] edit|view|none`",
      positionals: [{ field: "cut", label: "CUT", optional: true }, { field: "general_access", label: "ACCESS" }],
    },
  ],
  examples: [
    { title: "Add Ada as an editor", mcp: { cut: "Launch teaser", people: [{ email: "ada@exowatt.com", role: "editor" }] }, cli: "ocl share add ada@exowatt.com --role editor" },
    { title: "Hand the cut over", mcp: { cut: "Launch teaser", people: [{ email: "ada@exowatt.com", role: "owner" }] }, cli: "ocl share add ada@exowatt.com --role owner" },
    { title: "Everyone at Exowatt may view", mcp: { cut: "Launch teaser", general_access: "view" }, cli: "ocl share access view" },
  ],
});

export const share_remove = capability({
  name: "share_remove",
  group: "share",
  title: "Remove people",
  summary: "Remove people from a cut (the owner removes anyone; anyone may remove themselves)",
  description:
    "Remove members (their open editors close or turn read-only at once; they keep whatever general access gives everyone). The owner may remove anyone but themselves; anyone may remove themselves (leave), except when general access would give them more than their row.\n\nExample: `{\"cut\": \"Launch teaser\", \"emails\": [\"ada@exowatt.com\"]}`.",
  input: z.strictObject({ cut, emails: z.array(Email).min(1).max(50).describe("who to remove") }),
  output: ShareOut,
  annotations: REMOVE,
  role: "viewer",
  errors: [],
  rest: ["DELETE /api/cuts/:id/members/:email"],
  cli: { path: ["share", "rm"], aliases: [["share", "remove"], ["unshare"]], positionals: [{ field: "cut", label: "CUT", optional: true }, { field: "emails", label: "EMAIL", variadic: true }], confirm: true },
  examples: [{ title: "Remove Ada", mcp: { cut: "Launch teaser", emails: ["ada@exowatt.com"] }, cli: "ocl share rm ada@exowatt.com --yes" }],
});
