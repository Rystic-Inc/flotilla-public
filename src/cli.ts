import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { setDefaultActor } from "./audit.ts";
import { CONFIG_PATH, defaultConfig, saveConfig } from "./config.ts";
import { expandHome } from "./env.ts";
import { Fleet, ownedHere } from "./fleet.ts";
import { NPX_COMMAND } from "./setup.ts";
import { describeEvent, fleetToolsFor, toText } from "./tools.ts";

const HELP = `flotilla: coding agents in Boat sandboxes

Start here
  ${NPX_COMMAND.padEnd(36)} open the page (walks you through first-run setup if needed)
  flotilla up [--port <n>] [--no-open]  open the page: setup, boats, usage, and the coordinator
  flotilla setup                        guided terminal setup (Boat key, one model, spending limit)
  flotilla doctor                       check the setup: Boat key, accounts, coordinator, relay
  flotilla account add                  add a model or service account (e.g. Anthropic, GitHub, Linear)

Boats
  flotilla launch [name] [--agent <preset|harness>] [--model <model>] [--account <name>]...
                  [--effort <level>] [--sim <name>]... [--task "<first prompt>"] [--wait]
                  [--pack <pack>|none] [--type small|default|large|xlarge] [--ttl <minutes>]
                  [--network allow|open|deny] [--allow-host <host>]... [--allow-env-files]
                  [--coordinator <id>] [--item <work item id>]
      Give any of agent, model and account; the rest follows from it.
      flotilla launch --model neon --task "…"          Gemini 4 Neon, on your Google account
      flotilla launch api --agent claude --account claude-plan
      --sim starts optional BYOK Rystic simulators (turn on first with \`flotilla rystic on\`).
      --coordinator (or FLOTILLA_COORDINATOR) puts the boat under a coordinator.
  flotilla ls [--coordinator <id>] [--json]             the fleet, and the coordinator each boat works for
  flotilla sims <name> [--json]                         hosted dashboard links for a boat's simulators
  flotilla prompt <name> "<text>" [--fresh] [--wait]    new turn when the agent is idle
  flotilla tell <name> "<text>"                         into a running turn, or a new one
  flotilla read <name> [--last <n>]                     what the agent has done
  flotilla follow <name>                                live events until interrupted
  flotilla interrupt <name>
  flotilla exec <name> "<command>"
  flotilla network <name> <allow|open|deny> [--allow-host <host>]...  change a boat's outbound network policy
  flotilla stop <name> | --all

Work items (the plan, and each boat's branch and pull request after the boat is gone)
  flotilla work [ls] [--coordinator <id>] [--state left|now|you|done] [--json]
  flotilla work add "<title>" [--group <name>] [--goal <text>] [--note <text>] [--coordinator <id>]
  flotilla work set <id> [--state left|now|you|done] [--title <t>] [--group <g>] [--goal <g>] [--note <n>]
  flotilla work rm <id>
  flotilla tree [--json | --html] [--remote]            the work tree: goal, coordinator, state, branch, item, pull request
      flotilla tree --html > tree.html                 a copy of the /tree page that opens with no server

Accounts and models
  flotilla account [ls]                                 your accounts and whether each is ready
  flotilla account add [name] [--kind <kind>] [--from-env VAR | --from-file PATH | --from-command CMD]
                       [--env <VARIABLE>]... [--config-dir <claude config dir>]
      With no flags it asks. A pasted secret goes to your OS secret store (or a 0600 file), not the config.
      printf '%s' "$OPENAI_API_KEY" | flotilla account add work-openai --kind openai
  flotilla account test [name]                          do the vendors accept the keys (free calls only)
  flotilla account rm <name>
  flotilla models [harness] [--all]                     what each harness can run on your accounts
  flotilla usage [--days <n>] [--json]                  tokens and estimated cost by account, plan limits
  flotilla pack [ls]                                    list starter workspaces (packs)
  flotilla pack add <name> [--repo owner/name]... [--dir <dir>] [--setup "<cmd>"]
                    [--env KEY=VAL]... [--account <name>]... [--allow-host <host>]...
                    [--rules "<text>"] [--default] [--replace]
  flotilla pack rm <name>                               remove a starter workspace
  flotilla pack default [<name>|none]                   set or clear the default starter workspace
  flotilla pack build <name>                            build the workspace's image, so boats start with its repos in place

Slack
  flotilla slack setup [--email <you@work>]             be messaged on Slack when boats need a person (makes a Slack app)
                       [--user <member id> | --channel <channel id> | --webhook] [--from-env VAR | --from-command CMD]
  flotilla slack [status|test|off]

Cloud
  flotilla cloud up [name] [--type <size>] [--max-boats <n>] [--port <n>] [--ttl <minutes>] [--default] [--open]
      Launch (or resume) a long-lived home boat running the page, coordinators, mailbox bridge, and check-ins.
      --type sizes a new home boat (default: boat.type) and resizes an existing one (stop, then resume on the new size; its disk is kept).
      --max-boats sets the home boat's boat.maxBoats (saved as cloud.maxBoats, set again on each cloud up).
  flotilla cloud status [--json]                        home boat status, service health, and persistence
  flotilla cloud open [--tree] [--forward] [--port <n>] [--no-open]   open the authenticated cloud page (--tree: the work tree)
  flotilla cloud down [--snapshot <name>] [--delete]    stop the home boat (keeps Boat disk snapshot) or --delete
  flotilla cloud move <from> <to> [--dry-run] [--json]  move the coordinators and work items of one home boat to another
      Home boats are named as cloud up named them. Stops flotilla on both (in-flight coordinator turns end), adds <from>'s
      coordinators, work items, conversations and usage ledger to <to> under ids free there, labels their boats as <to>'s,
      moves <from>'s copy aside and leaves its flotilla stopped, then starts flotilla on <to>. --dry-run only reports.
  flotilla cloud use <remote|local>                     choose whether CLI commands target cloud by default
      Pass --remote (or --local) on ls, launch, prompt, tell, read, exec, interrupt, stop, network, sims, options, usage, tree.
      With a home boat configured, up, ui and launch start nothing on this machine unless --local is passed;
      up --remote (or ui --remote) opens the home boat's page.

More
  flotilla ui [--port <n>] [--open]                     the page, without opening a browser unless --open
  flotilla relay <up|status|down>                       optional Agent Relay (built-in mailbox is on by default)
  flotilla rystic <on|status|off>                       optional BYOK Rystic simulators (off by default)
  flotilla mcp                                          serve the fleet as an MCP stdio server
  flotilla audit                                        where the audit log is, and whether each month's chain is intact
  flotilla options                                      presets, accounts and models, as the coordinator sees them
  flotilla signin <name>                                how to sign in to Google on an Antigravity boat
  flotilla install [dir]                                link \`flotilla\` into ~/.local/bin
  flotilla init [--prefix <p>] [--env-file <path>]... [--force]   write a fresh ${CONFIG_PATH}
`;

function fail(message: string): never {
  process.stderr.write(`flotilla: ${message}\n`);
  process.exit(1);
}

function openBrowser(url: string): void {
  const [cmd, args] = process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", url]] : ["xdg-open", [url]];
  spawn(cmd, args, { stdio: "ignore", detached: true }).on("error", () => {}).unref();
}

async function main(argv: string[]): Promise<void> {
  // `flotilla models | head` closes the pipe early; that is not an error.
  process.stdout.on("error", (e: NodeJS.ErrnoException) => process.exit(e.code === "EPIPE" ? 0 : 1));
  // Allow leading --remote / --local flags before the subcommand (e.g. `flotilla --remote ls`).
  let leadingRemote = false;
  let leadingLocal = false;
  const trimmed = [...argv];
  while (trimmed[0] === "--remote" || trimmed[0] === "--local") {
    const flag = trimmed.shift();
    if (flag === "--remote") leadingRemote = true;
    if (flag === "--local") leadingLocal = true;
  }
  const [first, ...after] = trimmed;
  if (first === "help" || first === "--help" || first === "-h") {
    process.stdout.write(HELP);
    return;
  }
  // Running `npx flotilla` (or `flotilla`) with no subcommand opens the page directly.
  const isBare = !first || first.startsWith("-");
  const command = isBare ? "up" : first;
  const rest = isBare ? trimmed : after;
  // What this process changes through Boat is recorded as the command's, or as the page's own process.
  setDefaultActor(command === "up" || command === "ui" ? "flotilla-up" : `cli:${command}`);
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      prefix: { type: "string" },
      "env-file": { type: "string", multiple: true },
      agent: { type: "string" },
      harness: { type: "string" },
      model: { type: "string" },
      effort: { type: "string" },
      account: { type: "string", multiple: true },
      sim: { type: "string", multiple: true },
      pack: { type: "string" },
      repo: { type: "string", multiple: true },
      dir: { type: "string" },
      setup: { type: "string" },
      rules: { type: "string" },
      replace: { type: "boolean" },
      type: { type: "string" },
      "max-boats": { type: "string" },
      ttl: { type: "string" },
      task: { type: "string" },
      wait: { type: "boolean" },
      fresh: { type: "boolean" },
      json: { type: "boolean" },
      html: { type: "boolean" },
      all: { type: "boolean" },
      last: { type: "string" },
      port: { type: "string" },
      days: { type: "string" },
      force: { type: "boolean" },
      open: { type: "boolean" },
      "no-open": { type: "boolean" },
      kind: { type: "string" },
      env: { type: "string", multiple: true },
      vendor: { type: "string" },
      "from-env": { type: "string" },
      "from-file": { type: "string" },
      "from-command": { type: "string" },
      "config-dir": { type: "string" },
      note: { type: "string" },
      webhook: { type: "boolean" },
      email: { type: "string" },
      user: { type: "string" },
      channel: { type: "string" },
      coordinator: { type: "string" },
      item: { type: "string" },
      title: { type: "string" },
      group: { type: "string" },
      goal: { type: "string" },
      state: { type: "string" },
      network: { type: "string" },
      "allow-host": { type: "string", multiple: true },
      "allow-env-files": { type: "boolean" },
      "boat-key": { type: "string" },
      "model-key": { type: "string" },
      "boat-profile": { type: "string" },
      "daily-limit": { type: "string" },
      "no-limit": { type: "boolean" },
      remote: { type: "boolean" },
      local: { type: "boolean" },
      delete: { type: "boolean" },
      "dry-run": { type: "boolean" },
      snapshot: { type: "string" },
      forward: { type: "boolean" },
      tree: { type: "boolean" },
      default: { type: "boolean" },
      source: { type: "string" },
      "public-url": { type: "string" },
      "auth-token-file": { type: "string" },
    },
  });

  if (command === "init") {
    if (existsSync(CONFIG_PATH) && !values.force) fail(`${CONFIG_PATH} exists; pass --force to replace it`);
    const config = defaultConfig(values.prefix ?? "");
    config.envFiles = values["env-file"] ?? [];
    saveConfig(config);
    process.stdout.write(`wrote ${CONFIG_PATH}\n`);
    return;
  }
  // Setting up and opening the page need no Boat key first.
  if (command === "setup") return (await import("./setup.ts")).setupCommand(values);
  if (command === "account" || command === "accounts") return (await import("./setup.ts")).accountCommand(positionals, values);
  if (command === "rystic") return (await import("./setup.ts")).rysticCommand(positionals, values);
  if (command === "slack") {
    const setup = await import("./setup.ts");
    return (await import("./slack-setup.ts")).slackCommand(setup.ensureConfig(), positionals, values);
  }
  if (command === "work") return workCommand(positionals, values);
  if (command === "doctor") return (await import("./setup.ts")).doctorCommand();
  if (command === "models") return (await import("./setup.ts")).modelsCommand(positionals[0], values);
  if (command === "install") return (await import("./setup.ts")).installCommand(positionals[0]);
  if (command === "audit") {
    const { AuditLog, verifyAuditFile } = await import("./audit.ts");
    const log = new AuditLog();
    const files = log.files();
    process.stdout.write(`audit log: ${log.dir} (each month kept ${log.retention} days after it ends)\n`);
    if (!files.length) process.stdout.write("  no entries yet\n");
    for (const f of files) {
      const v = verifyAuditFile(f);
      process.stdout.write(`  ${f.slice(log.dir.length + 1)}  ${v.entries} entr${v.entries === 1 ? "y" : "ies"}  ${v.ok ? "chain intact" : `chain broken at line ${v.badLine}`}\n`);
      if (!v.ok) process.exitCode = 1;
    }
    return;
  }

  const config = (await import("./setup.ts")).ensureConfig();

  if (command === "pack") {
    const sub = positionals[0];
    const { savePack, removePack, setDefaultPack, buildImage } = await import("./packs.ts");
    if (!sub || sub === "ls") {
      const packs = Object.entries(config.packs);
      if (!packs.length) {
        process.stdout.write("no starter workspaces yet. Create one with `flotilla pack add <name> --repo owner/name` or in the page's Options.\n");
        return;
      }
      let fleetForSnap: Fleet | undefined;
      if (packs.some(([, p]) => p.image)) {
        try {
          fleetForSnap = Fleet.open(config);
        } catch {
          // No Boat key yet: skip live snapshot check.
        }
      }
      for (const [n, p] of packs) {
        const envKeys = Object.keys(p.env ?? {});
        const allowHosts = [...new Set([...(p.networkAllow ?? []), ...(p.network?.allow ?? [])])];
        const image = p.image
          ? fleetForSnap
            ? (await fleetForSnap.boat.savedSnapshot(p.image))?.status === "ready"
              ? `image ${p.image} is ready`
              : `image ${p.image} is missing: flotilla pack build ${n}`
            : `image ${p.image}`
          : `no image, so boats clone at launch: flotilla pack build ${n}`;
        process.stdout.write(
          `${n}${config.defaultPack === n ? "  (default for new boats)" : ""}\n` +
            `  repos:    ${p.repos?.join(", ") || "none"}${p.dir ? ` (in ~/${p.dir})` : ""}\n` +
            `  accounts: ${p.accounts?.join(", ") || "none"}` +
            `${p.setup ? `\n  setup:    ${p.setup.replace(/\s+/g, " ").slice(0, 120)}` : ""}` +
            `${envKeys.length ? `\n  env:      ${envKeys.join(", ")}` : ""}` +
            `${allowHosts.length ? `\n  hosts:    ${allowHosts.join(", ")}` : ""}` +
            `${p.sims?.length ? `\n  sims:     ${p.sims.join(", ")}` : ""}\n` +
            `  ${image}\n`,
        );
      }
      return;
    }
    if (sub === "add") {
      const packName = positionals[1] ?? fail("pack add needs a name, e.g. `flotilla pack add web --repo my-org/web`");
      const created = savePack(config, {
        name: packName,
        ...(values.repo ? { repos: values.repo } : {}),
        ...(values.dir !== undefined ? { dir: values.dir } : {}),
        ...(values.setup !== undefined ? { setup: values.setup } : {}),
        ...(values.env ? { env: values.env } : {}),
        ...(values.rules !== undefined ? { rules: values.rules } : {}),
        ...(values.account ? { accounts: values.account } : {}),
        ...(values["allow-host"] ? { networkAllow: values["allow-host"] } : {}),
        ...(values.default ? { default: true } : {}),
        replace: Boolean(values.replace),
      });
      saveConfig(config);
      const parts = [
        created.repos?.length ? `repos: ${created.repos.join(", ")}` : "",
        created.setup ? "setup script" : "",
        created.env && Object.keys(created.env).length ? `env: ${Object.keys(created.env).join(", ")}` : "",
        created.accounts?.length ? `accounts: ${created.accounts.join(", ")}` : "",
        created.networkAllow?.length ? `hosts: ${created.networkAllow.join(", ")}` : "",
        config.defaultPack === packName ? "default for new boats" : "",
      ].filter(Boolean);
      process.stdout.write(`saved starter workspace ${packName}${parts.length ? ` (${parts.join("; ")})` : ""}\n`);
      return;
    }
    if (sub === "rm" || sub === "remove") {
      const packName = positionals[1] ?? fail("pack rm needs a starter workspace name");
      removePack(config, packName);
      saveConfig(config);
      process.stdout.write(`removed starter workspace ${packName}\n`);
      return;
    }
    if (sub === "default") {
      const target = positionals[1];
      if (!target) {
        process.stdout.write(config.defaultPack ? `default starter workspace: ${config.defaultPack}\n` : "default starter workspace: none (blank machine)\n");
        return;
      }
      setDefaultPack(config, target);
      saveConfig(config);
      process.stdout.write(config.defaultPack ? `default starter workspace set to ${config.defaultPack}\n` : "default starter workspace cleared (new boats start as a blank machine)\n");
      return;
    }
    if (sub === "build") {
      const fleet = Fleet.open(config);
      const packName = positionals[1] ?? fleet.config.defaultPack ?? fail("pack build needs a starter workspace name");
      const image = await buildImage(fleet, packName, saveConfig, (line) => process.stderr.write(line + "\n"));
      process.stdout.write(`${image} is ready; new boats of starter workspace ${packName} start from it.\n`);
      return;
    }
    fail("pack takes ls, add <name>, rm <name>, default [<name>|none], or build <name>");
  }

  if (command === "up" || command === "ui") {
    const open = (command === "up" || Boolean(values.open)) && !values["no-open"];
    const { configuredHomeBoat, isRemoteSelected, localStartRefusal } = await import("./remote.ts");
    const local = Boolean(values.local || leadingLocal);
    // With a home boat, `--remote` (or `flotilla cloud use remote`) opens its page instead, as `flotilla cloud open` does.
    if (configuredHomeBoat(config) && isRemoteSelected(config, { remote: Boolean(values.remote || leadingRemote), local })) {
      const resolved = (await import("./cloud.ts")).resolveCloudOpen(config);
      process.stdout.write(resolved.openUrl + "\n");
      process.stderr.write("This is the cloud home boat's page. Treat this URL like a password; the token in the #fragment signs your browser in and is cleared from the address bar.\n");
      if (open) openBrowser(resolved.openUrl);
      return;
    }
    const refusal = localStartRefusal(config, command, { local });
    if (refusal) fail(refusal);
    const port = values.port !== undefined ? Number(values.port) : Number(process.env.FLOTILLA_PORT ?? 4517);
    const publicOrigin = values["public-url"] ?? process.env.FLOTILLA_PUBLIC_URL ?? undefined;
    const authTokenFile = values["auth-token-file"] ?? process.env.FLOTILLA_AUTH_TOKEN_FILE ?? undefined;
    const authToken =
      process.env.FLOTILLA_AUTH_TOKEN?.trim() ||
      (authTokenFile ? readFileSync(expandHome(authTokenFile), "utf8").trim() : undefined);
    let fleet: Fleet | undefined;
    try {
      fleet = Fleet.open(config);
    } catch {
      // No Boat key yet: the page starts in setup mode and connects live once the user enters a key.
    }
    const { attachRelay, relayTools } = await import("./relay/bridge.ts");
    const { UsageTracker } = await import("./usage/tracker.ts");
    const { COORDINATORS_DIR, COORDINATOR_STATE_PATH } = await import("./coordinator.ts");
    let relay = fleet ? attachRelay(fleet) : undefined;
    const extraTools = () => (relay ? relayTools(relay) : []);
    const usage = fleet ? new UsageTracker(fleet) : undefined;
    try {
      const ui = await (await import("./ui/server.ts")).serveUi(fleet, {
        config,
        port,
        ...(publicOrigin ? { publicOrigin } : {}),
        ...(authToken ? { authToken } : {}),
        relay: relay?.hub,
        tools: () => [...fleetToolsFor(config), ...extraTools()],
        usage,
        trackWork: true,
        coordinators: COORDINATORS_DIR,
        legacyCoordinator: COORDINATOR_STATE_PATH,
        onConnect: (connected) => {
          relay?.stop();
          relay = attachRelay(connected);
          relay?.startBridge((line) => process.stderr.write(line + "\n"));
          return {
            relay: relay?.hub,
            tools: () => [...fleetToolsFor(config), ...extraTools()],
            usage: new UsageTracker(connected),
          };
        },
      });
      relay?.startBridge((line) => process.stderr.write(line + "\n"));
      if (open) openBrowser(ui.url);
      process.stderr.write("Leave this running; Ctrl-C stops the page. Boats keep going until they are stopped or expire.\n");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EADDRINUSE") throw e;
      // Most likely this same page, started earlier.
      const url = `http://127.0.0.1:${port}`;
      process.stderr.write(`flotilla is already running at ${url}${open ? "; opening it" : ""}. Use --port for a second one.\n`);
      if (open) openBrowser(url);
      relay?.stop();
      process.exit(0);
    }
    return;
  }

  if (command === "cloud") {
    const { cloudCommand, resolveCloudOpen } = await import("./cloud.ts");
    if (positionals[0] === "open" && !values.forward) {
      const resolved = resolveCloudOpen(config);
      process.stdout.write(resolved.openUrl + "\n");
      process.stderr.write("Treat this URL like a password; the token in the #fragment signs your browser in and is cleared from the address bar.\n");
      if (!values["no-open"]) openBrowser(resolved.openUrl);
      return;
    }
    if (positionals[0] === "use") {
      const target = positionals[1]?.toLowerCase();
      if (target !== "remote" && target !== "local") fail("usage: flotilla cloud use <remote|local>");
      if (target === "remote" && !config.cloud?.url) fail("no cloud Flotilla instance is configured; run `flotilla cloud up` first");
      config.cloud = { ...config.cloud, defaultRemote: target === "remote" };
      saveConfig(config);
      process.stdout.write(`CLI commands now target ${target} Flotilla by default${target === "remote" ? " (override with --local)" : " (override with --remote)"}.\n`);
      return;
    }
    let cloudFleet: Fleet;
    try {
      cloudFleet = Fleet.open(config);
    } catch (e) {
      fail(`${(e as Error).message}\n  Connect Boat by running \`${NPX_COMMAND}\` (or \`flotilla setup\`).`);
    }
    return cloudCommand(cloudFleet, positionals, values, openBrowser);
  }

  const REMOTE_COMMANDS = new Set(["ls", "launch", "prompt", "tell", "read", "interrupt", "exec", "stop", "network", "sims", "options", "usage", "tree"]);
  const { resolveRemoteTarget, RemoteClient, localStartRefusal } = await import("./remote.ts");
  const remoteTarget = REMOTE_COMMANDS.has(command)
    ? resolveRemoteTarget(config, { remote: Boolean(values.remote || leadingRemote), local: Boolean(values.local || leadingLocal) })
    : undefined;
  if (command === "launch" && !remoteTarget) {
    const refusal = localStartRefusal(config, "launch", { local: Boolean(values.local || leadingLocal) });
    if (refusal) fail(refusal);
  }

  if (remoteTarget) {
    const remote = new RemoteClient(remoteTarget);
    const name = positionals[0];
    const need = (what: string, v: string | undefined): string => v ?? fail(`${command} needs ${what}`);
    const out = (v: unknown): void => {
      process.stdout.write(toText(v) + "\n");
    };
    switch (command) {
      case "options":
        return out(await remote.options());
      case "ls": {
        const boats = (await remote.list()).filter((b) => !values.coordinator || b.coordinator === values.coordinator);
        if (values.json) return out(boats);
        const coords = await remote.coordinators().catch(() => ({ coordinators: [] as { id: string; name: string }[] }));
        const names = new Map(coords.coordinators.map((c) => [c.id, c.name]));
        process.stdout.write((await import("./ls.ts")).boatTable(boats, names));
        if (!boats.length) process.stdout.write(values.coordinator ? `no boats under coordinator ${values.coordinator}.\n` : "no boats. Launch one: flotilla --remote launch --model <model> --task \"…\"\n");
        return;
      }
      case "launch": {
        if (!values.agent && !values.harness && !values.model) fail("launch needs --agent, --harness or --model. `flotilla models` lists what your accounts can run.");
        if (values.network && !["allow", "open", "deny"].includes(values.network)) fail("--network must be allow, open or deny");
        const r = await remote.launch({
          ...(name ? { name } : {}),
          agent: values.agent,
          harness: values.harness,
          model: values.model,
          effort: values.effort,
          accounts: values.account,
          sims: values.sim,
          pack: values.pack,
          type: values.type,
          ttl_minutes: values.ttl ? Number(values.ttl) : undefined,
          task: values.task,
          coordinator: values.coordinator,
          network: values.network as "allow" | "open" | "deny" | undefined,
          network_allow: values["allow-host"],
          allow_env_files: values["allow-env-files"],
        });
        process.stdout.write(`${r.boat} is ${r.state}: ${r.harness}${r.model ? ` ${r.model}` : ""}${r.effort ? ` (${r.effort})` : ""} on ${r.accounts.join(", ") || "no account"}${r.sims?.length ? ` · sims: ${r.sims.join(", ")}` : ""}\n`);
        for (const w of r.warnings ?? []) process.stderr.write(`warning: ${w}\n`);
        if (r.prompt_id && values.wait) {
          const waited = await remote.wait(r.boat, r.prompt_id);
          if (waited.text) process.stdout.write(waited.text + "\n");
          if (waited.error) process.stderr.write(`error: ${waited.error}\n`);
        } else if (!r.prompt_id) {
          process.stdout.write(`  Give it work: flotilla --remote prompt ${r.boat} "…"\n`);
        }
        return;
      }
      case "prompt": {
        const target = need("a name", name);
        const t = await remote.prompt(target, need("text", positionals[1]), { fresh: values.fresh });
        if (values.wait) {
          const waited = await remote.wait(target, t.prompt_id);
          if (waited.text) process.stdout.write(waited.text + "\n");
          if (waited.error) process.stderr.write(`error: ${waited.error}\n`);
          return;
        }
        return out(t);
      }
      case "tell":
        return out(await remote.tell(need("a name", name), need("text", positionals[1])));
      case "read":
        return out(await remote.read(need("a name", name), values.last ? Number(values.last) : undefined));
      case "interrupt":
        return out(await remote.interrupt(need("a name", name)));
      case "exec": {
        const r = await remote.exec(need("a name", name), need("a command", positionals.slice(1).join(" ") || undefined));
        process.stdout.write(r.stdout);
        process.stderr.write(r.stderr);
        process.exitCode = r.exit_code;
        return;
      }
      case "network": {
        const target = need("a boat name", name);
        const mode = need("a mode (allow, open or deny)", positionals[1]);
        if (mode !== "allow" && mode !== "open" && mode !== "deny") fail("network mode must be allow, open or deny");
        return out(await remote.setNetwork(target, mode, values["allow-host"]));
      }
      case "sims": {
        const uis = await remote.simulatorUis(need("a name", name));
        if (values.json) return out(uis);
        if (!uis.length) return void process.stdout.write(`no running simulators on ${name}.\n`);
        for (const u of uis) process.stdout.write(`${u.uiLabel.padEnd(22)} ${u.url}\n`);
        return;
      }
      case "stop": {
        const names = values.all ? (await remote.list()).map((b) => b.name) : [need("a name or --all", name)];
        for (const n of names) {
          await remote.stop(n);
          process.stdout.write(`stopped ${n}\n`);
        }
        return;
      }
      case "usage": {
        const days = values.days === undefined ? undefined : Number(values.days);
        if (days !== undefined && !(Number.isInteger(days) && days > 0)) fail("--days takes a whole number of days, 1 for today");
        const report = await remote.usage(days, true);
        if (values.json) return out(report);
        process.stdout.write((await import("./usage/tracker.ts")).renderReport(report) + "\n");
        return;
      }
      case "tree":
        return printTree(await remote.tree(), values);
    }
  }
  if (command === "tree") {
    // Without the page's server, a coordinator's chat is read as idle; boats and items are read as the page reads them.
    const { CoordinatorStore } = await import("./coordinator.ts");
    const { WorkStore } = await import("./work.ts");
    const { buildTree } = await import("./tree.ts");
    const { glanceFleet } = await import("./checkin.ts");
    let boats: import("./tree.ts").TreeBoat[] = [];
    try {
      const f = Fleet.open(config);
      await adoptOwn(f);
      const list = (await f.list()).filter((b) => b.role !== "coordinator");
      const glances = new Map((await glanceFleet(f, list)).map((g) => [g.name, g]));
      boats = list.map((b) => ({ ...b, ...(glances.get(b.name) ? { glance: glances.get(b.name) } : {}) }));
    } catch (e) {
      process.stderr.write(`flotilla: the tree has no boats: ${(e as Error).message}\n`);
    }
    const coordinators = new CoordinatorStore().list().map((s) => ({
      id: s.info.id,
      name: s.info.name,
      goal: (s.info as { goal?: { text: string; met?: boolean; setAt?: number; metAt?: number } }).goal ?? null,
      ...(s.info.person ? { person: s.info.person } : {}),
      createdAt: s.info.createdAt,
    }));
    return printTree(buildTree({ coordinators, boats, items: new WorkStore().list() }), values);
  }

  let fleet: Fleet;
  try {
    fleet = Fleet.open(config);
  } catch (e) {
    fail(`${(e as Error).message}\n  Connect Boat by running \`${NPX_COMMAND}\` (or \`flotilla setup\`).`);
  }
  await adoptOwn(fleet);
  if (command === "relay") return (await import("./relay/cli.ts")).relayCommand(fleet, positionals);
  const { attachRelay, relayTools } = await import("./relay/bridge.ts");
  const relay = attachRelay(fleet);
  const baseTools = fleetToolsFor(config);
  const tools = [...baseTools, ...relayTools(relay)];
  // Made for every command, so a boat stopped from anywhere is read before it goes.
  const usage = new (await import("./usage/tracker.ts")).UsageTracker(fleet);
  // And its branch and pull request go on its work item.
  new (await import("./work-tracker.ts")).WorkTracker(fleet);
  const name = positionals[0];
  const need = (what: string, v: string | undefined): string => v ?? fail(`${command} needs ${what}`);
  const tool = (n: string) => baseTools.find((t) => t.name === n)!;
  const out = (v: unknown): void => {
    process.stdout.write(toText(v) + "\n");
  };
  const waitFor = async (boat: string, promptId: string) => {
    // The stream sends an event again whenever it changes; a line already shown is not shown twice.
    const shown = new Set<string>();
    for await (const e of fleet.events(boat, { promptId })) {
      const line = describeEvent(e);
      if (!line || shown.has(line)) continue;
      shown.add(line);
      process.stdout.write(line + "\n");
    }
  };

  switch (command) {
    case "options":
      return out(await tool("fleet_options").run(fleet, {}));
    case "launch": {
      if (!values.agent && !values.harness && !values.model) fail("launch needs --agent, --harness or --model. `flotilla models` lists what your accounts can run.");
      if (values.network && !["allow", "open", "deny"].includes(values.network)) fail("--network must be allow, open or deny");
      const boatName = name ?? (await fleet.freeName(values.model ?? values.agent ?? values.harness!));
      const r = await fleet.launch({
        name: boatName,
        agent: values.agent,
        harness: values.harness,
        model: values.model,
        effort: values.effort,
        accounts: values.account,
        sims: values.sim,
        pack: values.pack,
        type: values.type,
        ttlSeconds: values.ttl ? Math.round(Number(values.ttl) * 60) : undefined,
        task: values.task,
        coordinator: values.coordinator,
        ...(values.item ? { item: values.item } : {}),
        network: values.network as "allow" | "open" | "deny" | undefined,
        networkAllow: values["allow-host"],
        allowEnvFiles: values["allow-env-files"],
      });
      process.stdout.write(`${r.name} is ${r.state}: ${r.harness}${r.model ? ` ${r.model}` : ""}${r.effort ? ` (${r.effort})` : ""} on ${r.accounts.join(", ") || "no account"}${r.sims?.length ? ` · sims: ${r.sims.join(", ")}` : ""}\n`);
      for (const w of r.warnings ?? []) process.stderr.write(`warning: ${w}\n`);
      if (r.turn && values.wait) await waitFor(r.name, r.turn.promptId);
      else if (!r.turn) process.stdout.write(`  Give it work: flotilla prompt ${r.name} "…"\n`);
      return;
    }
    case "network": {
      const target = need("a boat name", name);
      const mode = need("a mode (allow, open or deny)", positionals[1]);
      if (mode !== "allow" && mode !== "open" && mode !== "deny") fail("network mode must be allow, open or deny");
      const policy = await fleet.setNetwork(target, mode, values["allow-host"]);
      return out({ boat: target, network: policy });
    }
    case "ls": {
      const boats = (await fleet.list()).filter((b) => !values.coordinator || b.coordinator === values.coordinator);
      if (values.json) return out(boats);
      // The page's coordinators are named on this machine; any other is shown by its id.
      const { CoordinatorStore } = await import("./coordinator.ts");
      const names = new CoordinatorStore().names();
      process.stdout.write((await import("./ls.ts")).boatTable(boats, names));
      if (!boats.length) process.stdout.write(values.coordinator ? `no boats under coordinator ${values.coordinator}.\n` : "no boats. Launch one: flotilla launch --model <model> --task \"…\"\n");
      return;
    }
    case "sims": {
      const uis = await fleet.simulatorUis(need("a name", name));
      if (values.json) return out(uis);
      if (!uis.length) return void process.stdout.write(`no running simulators on ${name}.\n`);
      for (const u of uis) process.stdout.write(`${u.uiLabel.padEnd(22)} ${u.url}\n`);
      return;
    }
    case "prompt": {
      const t = await fleet.prompt(need("a name", name), need("text", positionals[1]), { fresh: values.fresh });
      if (values.wait) return waitFor(name, t.promptId);
      return out({ prompt_id: t.promptId });
    }
    case "tell":
      return out(await tool("fleet_tell").run(fleet, { name: need("a name", name), text: need("text", positionals[1]) }));
    case "interrupt":
      return out(await tool("fleet_interrupt").run(fleet, { name: need("a name", name) }));
    case "read":
      return out(await tool("fleet_read").run(fleet, { name: need("a name", name), last: values.last ? Number(values.last) : undefined }));
    case "follow":
      for await (const e of fleet.events(need("a name", name))) {
        const line = describeEvent(e);
        if (line) process.stdout.write(line + "\n");
      }
      return;
    case "exec": {
      const r = await fleet.exec(need("a name", name), need("a command", positionals.slice(1).join(" ") || undefined));
      process.stdout.write(r.stdout);
      process.stderr.write(r.stderr);
      process.exitCode = r.exitCode;
      return;
    }
    case "signin": {
      const b = await fleet.find(need("a name", name));
      process.stdout.write(
        `In your own terminal:\n\n  boat ssh ${b.id}\n  agy acp --login      # open the link, sign in with Google, paste the code\n  exit\n\nThen: flotilla prompt ${b.name} "…"\n` +
          "The sign-in stays on this one boat. Google does not support this on consumer plans outside your own interactive use.\n",
      );
      return;
    }
    case "stop": {
      const names = values.all ? (await fleet.list()).map((b) => b.name) : [need("a name or --all", name)];
      for (const n of names) {
        await fleet.stop(n);
        process.stdout.write(`stopped ${n}\n`);
      }
      return;
    }
    case "usage": {
      const days = values.days === undefined ? undefined : Number(values.days);
      if (days !== undefined && !(Number.isInteger(days) && days > 0)) fail("--days takes a whole number of days, 1 for today");
      await usage.collect();
      const report = await usage.report(days, true);
      if (values.json) return out(report);
      process.stdout.write((await import("./usage/tracker.ts")).renderReport(report) + "\n");
      return;
    }
    case "mcp":
      return (await import("./mcp.ts")).serveMcp(fleet, tools);
    default:
      fail(`unknown command ${command}. Run \`flotilla help\`.`);
  }
}

/** `flotilla work`: the work items on this machine, read and changed without Boat. */
async function workCommand(positionals: string[], values: Record<string, string | boolean | string[] | undefined>): Promise<void> {
  const { WorkStore, isWorkState, WORK_STATES } = await import("./work.ts");
  const store = new WorkStore();
  const str = (k: string) => (typeof values[k] === "string" ? (values[k] as string) : undefined);
  const state = str("state");
  if (state !== undefined && !isWorkState(state)) fail(`--state must be one of ${WORK_STATES.join(", ")}`);
  const out = (v: unknown) => void process.stdout.write(toText(v) + "\n");
  const [sub = "ls", ...args] = positionals;
  switch (sub) {
    case "ls": {
      const items = store.list({ ...(str("coordinator") ? { coordinator: str("coordinator") } : {}), ...(state ? { state } : {}) });
      if (values.json) return out(items);
      if (!items.length) return void process.stdout.write("no work items.\n");
      process.stdout.write(`${"id".padEnd(9)} ${"state".padEnd(5)} ${"group".padEnd(18)} ${"title".padEnd(32)} ${"boats".padEnd(20)} pull request\n`);
      for (const i of items) {
        const pr = i.pr ? `${i.pr.url} (${i.pr.state})` : i.branch ? `branch ${i.branch}` : "";
        process.stdout.write(`${i.id.padEnd(9)} ${i.state.padEnd(5)} ${i.group.slice(0, 18).padEnd(18)} ${i.title.slice(0, 32).padEnd(32)} ${i.boats.join(",").slice(0, 20).padEnd(20)} ${pr}\n`);
      }
      return;
    }
    case "add": {
      const title = args.join(" ").trim() || str("title") || fail('work add needs a title: flotilla work add "<title>"');
      return out(store.add([{ title, group: str("group"), goal: str("goal"), notes: str("note"), coordinator: str("coordinator"), ...(state ? { state } : {}) }]));
    }
    case "set": {
      const id = args[0] ?? fail("work set needs an item id");
      return out(store.update(id, { title: str("title"), group: str("group"), goal: str("goal"), notes: str("note"), ...(state ? { state } : {}) }, "person"));
    }
    case "rm": {
      const id = args[0] ?? fail("work rm needs an item id");
      if (!store.get(id)) fail(`no work item ${id}`);
      store.remove(id);
      return void process.stdout.write(`removed ${id}\n`);
    }
    default:
      fail(`unknown work command ${sub}. Run \`flotilla help\`.`);
  }
}

/**
 * At startup on a person's machine or a home box (not on a boat), boats from before home labels that this
 * install's records claim (its coordinators' and the ones its audit log says it launched) get its label;
 * the fleet is listed once that is done. A failure leaves them for the next start.
 */
async function adoptOwn(f: Fleet): Promise<void> {
  if (f.onBoat) return;
  try {
    const { CoordinatorStore } = await import("./coordinator.ts");
    void f.adopt(ownedHere(new CoordinatorStore().list().map((s) => s.info))).catch(() => {});
  } catch {
    // Unreadable records claim nothing.
  }
}

/** `flotilla tree`: the tree as JSON, as a page that opens with no server, or as an outline. */
async function printTree(tree: import("./tree.ts").Tree, values: Record<string, string | boolean | string[] | undefined>): Promise<void> {
  if (values.json && values.html) fail("tree takes --json or --html, not both");
  if (values.json) return void process.stdout.write(JSON.stringify(tree, null, 2) + "\n");
  const { treeHtml, treeText } = await import("./tree.ts");
  process.stdout.write(values.html ? treeHtml(tree) : treeText(tree));
}

main(process.argv.slice(2)).catch((e) => fail((e as Error).message));
