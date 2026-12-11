// Messages to the person on Slack when the fleet needs them. A Slack app's bot
// token sends a direct message to one person (or posts in a channel); an
// incoming webhook posts where it was made for. Repeats are dropped and a burst
// is capped, so a stuck fleet cannot flood the person.
import { z } from "zod";
import type { Config, SlackConfig } from "./config.ts";
import { loadEnv, resolveSecret } from "./env.ts";
import type { FleetTool } from "./tools.ts";

/** At most this many messages in NOTIFY_WINDOW_MS; the same text is not sent twice in that window. */
export const NOTIFY_LIMIT = 6;
export const NOTIFY_WINDOW_MS = 60 * 60_000;

export type SendResult = { sent: true } | { sent: false; why: string };

export class SlackError extends Error {}

/** Calls a Slack Web API method with a token, and throws Slack's own error when it says no. */
export async function slackApi(method: string, token: string, body: Record<string, unknown>, fetchImpl: typeof fetch = fetch): Promise<any> {
  const r = await fetchImpl(`https://slack.com/api/${method}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify(body),
  });
  const d = (await r.json().catch(() => ({ ok: false, error: `HTTP ${r.status}` }))) as any;
  if (!d.ok) throw new SlackError(`Slack ${method}: ${d.error ?? "failed"}${d.needed ? ` (the app needs the ${d.needed} scope)` : ""}`);
  return d;
}

/** Where a message goes, and how: resolved from the config at the moment of sending. */
export function slackSender(slack: SlackConfig, env: () => Record<string, string>, fetchImpl: typeof fetch = fetch): (text: string) => Promise<void> {
  return async (text) => {
    if (slack.webhookUrl) {
      const r = await fetchImpl(resolveSecret(slack.webhookUrl, env()), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }) });
      if (!r.ok) throw new SlackError(`the Slack webhook answered ${r.status}: ${(await r.text()).slice(0, 200)}`);
      return;
    }
    if (!slack.botToken) throw new SlackError("slack has neither a botToken nor a webhookUrl");
    const channel = slack.user ?? slack.channel;
    if (!channel) throw new SlackError("slack has a bot token but no user or channel to send to");
    await slackApi("chat.postMessage", resolveSecret(slack.botToken, env()), { channel, text, unfurl_links: false, unfurl_media: false }, fetchImpl);
  };
}

/** The line under each message: the work tree first, as the page that shows what needs the person, then the board. */
export function notifyFooter(origin: string): string {
  const base = origin.replace(/\/+$/, "");
  return `Work tree: ${base}/tree · Board: ${base}`;
}

/** Sends to the person through one sender, dropping repeats and capping bursts. */
export class Notifier {
  private sent: { at: number; key: string }[] = [];
  private deliver: (text: string) => Promise<void>;
  private now: () => number;
  /** Shown under each message, e.g. the page's address. */
  footer: string | undefined;

  constructor(deliver: (text: string) => Promise<void>, now: () => number = Date.now) {
    this.deliver = deliver;
    this.now = now;
  }

  /**
   * Sends one message. `repeat` is for a reminder the person is owed again (a ruling that still waits): it is
   * sent even when the same text went out within the hour, though the burst cap still holds.
   */
  async send(text: string, opts: { repeat?: boolean } = {}): Promise<SendResult> {
    const body = text.trim();
    if (!body) return { sent: false, why: "empty message" };
    const t = this.now();
    this.sent = this.sent.filter((s) => t - s.at < NOTIFY_WINDOW_MS);
    const key = body.toLowerCase().replace(/\s+/g, " ");
    if (!opts.repeat && this.sent.some((s) => s.key === key)) return { sent: false, why: "the same message was sent within the hour" };
    if (this.sent.length >= NOTIFY_LIMIT) return { sent: false, why: `${NOTIFY_LIMIT} messages were sent in the last hour; tell the person in your reply instead` };
    await this.deliver(`:rotating_light: *Flotilla needs you*\n${body}${this.footer ? `\n${this.footer}` : ""}`);
    this.sent.push({ at: t, key });
    return { sent: true };
  }
}

/** The notifier the config asks for, or undefined when Slack is not set up. */
export function notifierFor(config: Pick<Config, "slack" | "envFiles">, fetchImpl: typeof fetch = fetch): Notifier | undefined {
  const slack = config.slack;
  if (!slack || (!slack.webhookUrl && !slack.botToken)) return undefined;
  return new Notifier(slackSender(slack, () => loadEnv(config.envFiles), fetchImpl));
}

/** A coordinator's way to reach the person when they are not looking at the page; `from` names it when there are several. */
export function notifyTool(notifier: Notifier, from?: () => string): FleetTool {
  return {
    name: "notify_person",
    description:
      "Message the person on Slack. Use it only when the fleet needs a human: a decision or approval only they can give, a credential or sign-in, a boat stuck or failing in a way you cannot fix, or work finished that they asked to hear about. Say which boat, what it needs, and what you suggest, in a few lines. Not for routine progress; repeats of the same message are dropped.",
    shape: { text: z.string().describe("What the person needs to know or decide, and which boat") },
    run: async (_fleet, a) => {
      const r = await notifier.send(from ? `*${from()}*: ${String(a.text)}` : String(a.text));
      return r.sent ? { sent: "to the person on Slack" } : { sent: false, why: r.why };
    },
  };
}

/** The Slack app flotilla asks a person to create: a bot that can send them direct messages. */
export const SLACK_MANIFEST = {
  display_information: { name: "Flotilla", description: "Tells you when your coding-agent fleet needs a person.", background_color: "#1d3557" },
  features: {
    bot_user: { display_name: "Flotilla", always_online: true },
    app_home: { home_tab_enabled: false, messages_tab_enabled: true, messages_tab_read_only_enabled: true },
  },
  oauth_config: { scopes: { bot: ["chat:write", "im:write", "users:read", "users:read.email"] } },
  settings: { org_deploy_enabled: false, socket_mode_enabled: false, token_rotation_enabled: false },
};

/** Opens Slack's "create an app" page with the manifest filled in. */
export function slackCreateAppUrl(): string {
  return `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(JSON.stringify(SLACK_MANIFEST))}`;
}

/** The member id of the person with this email, and the workspace the token is for. */
export async function slackWhoIs(token: string, email: string, fetchImpl: typeof fetch = fetch): Promise<{ user: string; name: string; team: string }> {
  const auth = await slackApi("auth.test", token, {}, fetchImpl);
  const r = await fetchImpl(`https://slack.com/api/users.lookupByEmail?email=${encodeURIComponent(email)}`, { headers: { authorization: `Bearer ${token}` } });
  const d = (await r.json()) as any;
  if (!d.ok) throw new SlackError(d.error === "users_not_found" ? `no one in ${auth.team} has the email ${email}` : `Slack users.lookupByEmail: ${d.error}`);
  return { user: String(d.user.id), name: String(d.user.real_name || d.user.name), team: String(auth.team) };
}
