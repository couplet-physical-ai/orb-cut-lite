/**
 * The commands that are not capabilities (they run in the CLI, not as one MCP tool): usage,
 * summary, flags and examples as data. `ocl --help` and `ocl <cmd> --help` print these, and the
 * CLI reference (scripts/gen-docs.ts, docs/reference/cli.md) renders them, so neither hand-copies
 * them. Pure data: no Node APIs.
 */
export interface LocalFlagSpec {
  name: string;
  short?: string;
  /** "<url>" for flags that take a value; none for switches */
  arg?: string;
  help: string;
}

export interface LocalCommandSpec {
  name: string;
  usage: string;
  summary: string;
  details?: string;
  flags: LocalFlagSpec[];
  examples: string[];
  /** what --json prints */
  json?: string;
}

export const LOCAL_COMMANDS: LocalCommandSpec[] = [
  {
    name: "login",
    usage: "ocl login [--default] [--no-open]",
    summary: "Save a personal key (ocl_…) for the server, checked first",
    details: [
      "Where the key comes from, first match: OCL_KEY / ORB_CUT_LITE_KEY in the environment, stdin when it is",
      "not a terminal (pbpaste | ocl login), else a prompt that does not echo. It never prompts without a",
      "terminal. Make a key at <server>/settings/keys. The key is checked (GET /api/me) and saved, mode 0600,",
      "in ~/.config/orb-cut-lite/config.json ($XDG_CONFIG_HOME, OCL_CONFIG_DIR). It is never printed.",
      "Agents and CI can skip login: set OCL_KEY (and OCL_URL for another server).",
    ].join("\n"),
    flags: [
      { name: "default", help: "use this server by default from now on" },
      { name: "no-open", help: "don't open the keys page in the browser" },
    ],
    examples: ["ocl login", "pbpaste | ocl login", "ocl login --url http://127.0.0.1:8790 --default", "OCL_KEY=ocl_… ocl login   # save the key from the environment"],
    json: "{url, email, name, saved_to}",
  },
  {
    name: "logout",
    usage: "ocl logout [--all]",
    summary: "Forget the saved key for the server",
    details: "A key keeps working until you revoke it at <server>/settings/keys (or `ocl key revoke`).",
    flags: [{ name: "all", help: "forget every saved key" }],
    examples: ["ocl logout", "ocl logout --all"],
    json: "{removed}",
  },
  {
    name: "use",
    usage: "ocl use [CUT] [--clear]",
    summary: "Set (or show) the current cut: commands with [CUT] use it when you leave CUT out",
    details: [
      "Saved per server in the config file. Which cut a command uses: CUT or --cut, then OCL_CUT, then this.",
      "`ocl cut rm` never uses it.",
    ].join("\n"),
    flags: [{ name: "clear", help: "forget the current cut" }],
    examples: ['ocl use "Launch teaser"', "ocl use 3d31b3c1", "ocl use", "ocl use --clear", "OCL_CUT=3d31b3c1 ocl show"],
    json: "{cut: {id, name, url, …} | null, source: \"env\" | \"config\" | null}",
  },
  {
    name: "open",
    usage: "ocl open [CUT]",
    summary: "Print a cut's editor link (and open it in the browser on a terminal)",
    flags: [],
    examples: ["ocl open", 'ocl open "Launch teaser"'],
    json: "{url, id}",
  },
  {
    name: "redo",
    usage: "ocl redo [CUT] [--dry-run]",
    summary: "Redo: undo your newest undo on the cut (after `ocl undo`)",
    details: [
      "An undo is an edit batch of its own, so redo undoes it (cut_undo with that batch). Which one: your newest",
      "undo on the cut that is still in place; redo again for the one before. A new edit after an undo ends the",
      "chain (nothing to redo, exit 5). `ocl undo` right after a redo undoes the redo.",
    ].join("\n"),
    flags: [
      { name: "cut", arg: "<cut>", help: "the cut (default the current cut: ocl use / OCL_CUT)" },
      { name: "dry-run", short: "n", help: "say what it would change; write nothing" },
    ],
    examples: ["ocl undo && ocl redo", "ocl redo --dry-run", 'ocl redo "Launch teaser"'],
    json: "the cut_undo answer + {redone, undo_batch}",
  },
  {
    name: "mcp",
    usage: "ocl mcp",
    summary: "Print the MCP config for phi, Claude Code and mcp.json (with your saved key)",
    details: "The output contains your key: don't paste it where others can read it.",
    flags: [],
    examples: ["ocl mcp", "ocl mcp --json"],
    json: "{url, name, key_env, has_key, phi, claude, json}",
  },
  {
    name: "tools",
    usage: "ocl tools",
    summary: "List the server's MCP tools, marking the ones this ocl has no command for",
    details: "A tool marked new works through `ocl call TOOL '<json>'` until ocl is updated.",
    flags: [],
    examples: ["ocl tools", "ocl tools --json | jq '.tools[] | select(.known | not)'"],
    json: "{tools: [{name, title, summary, known, command}], registry_version}",
  },
  {
    name: "call",
    usage: "ocl call TOOL [ARGS_JSON|@file|-] [-o FILE]",
    summary: "Call any MCP tool with raw JSON arguments (works for tools newer than this ocl)",
    details: "Prints the tool's structured output (--json) or its text. Images in the answer are saved with -o (numbered when several). Exit codes as for every command.",
    flags: [
      { name: "out", short: "o", arg: "<file>", help: "save the answer's images here" },
      { name: "force", short: "f", help: "overwrite --out when it exists" },
    ],
    examples: [`ocl call cut_get '{"cut": "Launch teaser", "detail": "summary"}'`, "ocl call cut_edit @batch.json --json", `echo '{"query":"maya"}' | ocl call people_search -`],
    json: "the tool's structured output",
  },
  {
    name: "guide",
    usage: "ocl guide [--path]",
    summary: "Print the agent guide: how to do any job with ocl or MCP, with recipes",
    flags: [{ name: "path", help: "print where the guide file is instead" }],
    examples: ["ocl guide", "ocl guide | less"],
  },
  {
    name: "serve",
    usage: "ocl serve [--port 8790] [--database-url URL] [--user EMAIL] [--lan] [--data-dir DIR] [--no-open] [--check]",
    summary: "Run the whole editor locally (native PostgreSQL, your data folder)",
    details: "`ocl serve --help` lists what it needs; --check only checks this machine.",
    flags: [
      { name: "port", short: "p", arg: "<port>", help: "port (default 8790)" },
      { name: "database-url", arg: "<url>", help: "PostgreSQL URL (default postgresql://localhost:5432/orb_cut_lite)" },
      { name: "user", arg: "<email>", help: "who you are in the editor (default: git config user.email)" },
      { name: "lan", help: "listen on the local network; guests join with ?as=their@email" },
      { name: "data-dir", arg: "<dir>", help: "where media and scratch files go" },
      { name: "no-open", help: "don't open the browser" },
      { name: "check", help: "check this machine and exit" },
    ],
    examples: ["ocl serve", "ocl serve --check", "ocl serve --lan --port 9000"],
    json: "--check --json: {version, root, ok, checks}",
  },
  {
    name: "help",
    usage: "ocl help [COMMAND…]",
    summary: "Help for ocl or a command (same as --help)",
    flags: [],
    examples: ["ocl help", "ocl help media upload", "ocl help edit add-clip"],
  },
];

export function localCommand(name: string): LocalCommandSpec | undefined {
  return LOCAL_COMMANDS.find((c) => c.name === name);
}
