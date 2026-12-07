// `flotilla slack`: sets up where the coordinator messages the person when the
// fleet needs them. The person makes a Slack app from flotilla's manifest and
// hands over its bot token; flotilla finds them by email and keeps the token in
// the secret store.
import { execFileSync, spawn } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { defaultStore, readHidden, type SecretStore } from "./accounts.ts";
import { saveConfig, type Config, type SlackConfig } from "./config.ts";
import { loadEnv, resolveSecret, type SecretRef } from "./env.ts";
import { slackApi, slackCreateAppUrl, slackSender, slackWhoIs } from "./notify.ts";

const out = (s = "") => void process.stdout.write(s + "\n");

export interface SlackFlags {
  webhook?: boolean;
  email?: string;
  user?: string;
  channel?: string;
  "from-env"?: string;
  "from-command"?: string;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8").trim();
}

async function ask(q: string, fallback = ""): Promise<string> {
  if (!process.stdin.isTTY) return fallback;
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return (await rl.question(q)).trim() || fallback;
  } finally {
    rl.close();
  }
}

function gitEmail(): string {
  try {
    return execFileSync("git", ["config", "--global", "user.email"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
}

/** Where Slack's settings say the secret is: a reference given on the command line, else kept in the store from stdin or a hidden prompt. */
async function takeSecret(flags: SlackFlags, variable: string, prompt: string, store: SecretStore, env: Record<string, string>): Promise<{ ref: SecretRef; value: string }> {
  if (flags["from-env"] || flags["from-command"]) {
    const ref: SecretRef = flags["from-env"] ? { fromEnv: flags["from-env"] } : { fromCommand: flags["from-command"]! };
    return { ref, value: resolveSecret(ref, env) };
  }
  let value = "";
  if (!process.stdin.isTTY) value = (await readStdin()).trim();
  // The prompt shows while the person is still in Slack's pages, so an early Enter asks again.
  else for (let p = prompt; !value; p = "Nothing was pasted. Paste the token, then Enter (Ctrl-C to stop): ") value = (await readHidden(p)).replace(/\x1b?\[20[01]~/g, "").trim();
  if (!value) throw new Error("nothing was given on stdin");
  process.stderr.write(`got ${value.length} characters\n`);
  return { ref: store.put("slack", variable, value), value };
}

export function describeSlack(slack: SlackConfig | undefined): string | undefined {
  if (!slack || (!slack.botToken && !slack.webhookUrl)) return undefined;
  if (slack.webhookUrl) return "a Slack incoming webhook";
  return slack.user ? `a Slack direct message to ${slack.user}` : `the Slack channel ${slack.channel}`;
}

export async function slackCommand(config: Config, positionals: string[], flags: SlackFlags, store: SecretStore = defaultStore()): Promise<void> {
  const sub = positionals[0] ?? "status";
  const env = () => loadEnv(config.envFiles);
  if (sub === "status" || sub === "ls") {
    const where = describeSlack(config.slack);
    out(where ? `The coordinator messages you through ${where} when the fleet needs you.` : "Slack is not set up. `flotilla slack setup` takes about two minutes.");
    const minutes = config.coordinator?.checkInMinutes ?? 10;
    out(
      minutes > 0
        ? `While boats work, the coordinator looks them over every ${minutes} minutes (coordinator.checkInMinutes), and hears sooner when one ends, fails or needs you (coordinator.watchSeconds).`
        : "Check-ins are off (coordinator.checkInMinutes is 0).",
    );
    return;
  }
  if (sub === "test") {
    if (!describeSlack(config.slack)) throw new Error("Slack is not set up; run `flotilla slack setup`");
    await slackSender(config.slack!, env)("This is a test from flotilla: you will be messaged here when your fleet needs you.");
    out(`sent to ${describeSlack(config.slack)}`);
    return;
  }
  if (sub === "off" || sub === "rm") {
    for (const ref of [config.slack?.botToken, config.slack?.webhookUrl]) if (ref) store.drop(ref);
    delete config.slack;
    saveConfig(config);
    out("Slack is off. Restart the page (stop `flotilla ui`, then `flotilla up`) for the coordinator to notice.");
    return;
  }
  if (sub !== "setup") throw new Error(`unknown: flotilla slack ${sub}. Use setup, test, off or status.`);

  let slack: SlackConfig;
  // A secret kept here for a setup that then fails is not left behind.
  const kept = (ref: SecretRef) => (flags["from-env"] || flags["from-command"] ? undefined : ref);
  let stored: SecretRef | undefined;
  try {
    if (flags.webhook) {
      out("Make an incoming webhook: https://api.slack.com/messaging/webhooks (pick the channel, or your own direct messages, to post in).");
      const { ref } = await takeSecret(flags, "SLACK_WEBHOOK_URL", "Webhook URL (hidden): ", store, env());
      stored = kept(ref);
      slack = { webhookUrl: ref };
    } else {
      const url = slackCreateAppUrl();
      if (!flags["from-env"] && !flags["from-command"] && process.stdin.isTTY) {
        out("1. In the page that opens, pick your workspace and press Next, then Create. The app is filled in already.");
        out("2. Press \"Install to <workspace>\", then Allow.");
        out("3. On \"OAuth & Permissions\", copy the Bot User OAuth Token (it starts xoxb-).");
        out(`\nIf no page opens: ${url}\n`);
        const [cmd, args] = process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", url]] : ["xdg-open", [url]];
        spawn(cmd, args, { stdio: "ignore", detached: true }).on("error", () => {}).unref();
      }
      const { ref, value } = await takeSecret(flags, "SLACK_BOT_TOKEN", "Bot token (hidden): ", store, env());
      stored = kept(ref);
      if (!value.startsWith("xoxb-")) {
        throw new Error("that is not a bot token (they start xoxb-); copy the Bot User OAuth Token from OAuth & Permissions");
      }
      if (flags.channel) {
        const auth = await slackApi("auth.test", value, {});
        slack = { botToken: ref, channel: flags.channel };
        out(`Posting in ${flags.channel} on ${auth.team}. Invite the app there first: /invite @Flotilla`);
      } else if (flags.user) {
        slack = { botToken: ref, user: flags.user };
      } else {
        const email = flags.email ?? (await ask(`Your email in Slack [${gitEmail()}]: `, gitEmail()));
        if (!email) throw new Error("give --email, --user <member id> or --channel <channel id>");
        const who = await slackWhoIs(value, email);
        slack = { botToken: ref, user: who.user };
        out(`Found ${who.name} (${who.user}) on ${who.team}.`);
      }
    }
    await slackSender(slack, env)("Flotilla is set up: the coordinator will message you here when your fleet needs a person.");
  } catch (e) {
    if (stored) store.drop(stored);
    throw e;
  }
  config.slack = slack;
  saveConfig(config);
  out(`Sent a test message to ${describeSlack(slack)}. If the page is running, restart it (stop \`flotilla ui\`, then \`flotilla up\`) for the coordinator to use it.`);
}
