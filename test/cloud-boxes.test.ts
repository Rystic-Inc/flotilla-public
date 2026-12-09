// Each home box keeps its own tokens on this machine: `cloud up <name>` makes or finds that box only, writes its
// tokens under its own names, and leaves another box's tokens and saved settings where they are. The home box's
// scoped key, when `cloud up` replaces it, stays on the box so the boats it made can still be deleted with it.
// A fake Boat API stands in.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileStore } from "../src/accounts.ts";
import { BoatClient } from "../src/boat.ts";
import { CLOUD_LABEL, CLOUD_NAME_LABEL, cloudDown, cloudReplaceKeyScript, cloudSecretOwner, cloudUp, cloudUse, resolveCloudOpen, savedCloud } from "../src/cloud.ts";
import { defaultConfig, type Config } from "../src/config.ts";
import { resolveSecret } from "../src/env.ts";
import { FORMER_BOAT_KEYS_DIR, Fleet } from "../src/fleet.ts";
import { treeViewToken } from "../src/remote.ts";

const LIVE_ID = "bx_live";

interface Call {
  method: string;
  path: string;
  body?: any;
}

/** A fake Boat API holding the live home box (`live-home`), recording every call. */
function fakeBoat() {
  const calls: Call[] = [];
  const sandboxes = new Map<string, any>();
  sandboxes.set(LIVE_ID, { id: LIVE_ID, name: "test-live-home", state: "running", type: "default", labels: { [CLOUD_LABEL]: "1", [CLOUD_NAME_LABEL]: "live-home" } });
  const environments: any[] = [];
  const profiles: any[] = [];
  let seq = 0;
  const fetchImpl: typeof fetch = async (input, init) => {
    const u = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const path = u.pathname.replace(/^\/api\/v1/, "");
    calls.push({ method, path, ...(body !== undefined ? { body } : {}) });
    const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
    const id = path.split("/")[2];
    const sb = id ? sandboxes.get(id) : undefined;
    if (/^\/sandboxes\/[^/]+$/.test(path) && method === "GET") return sb ? json({ sandbox: sb }) : json({ error: "not found" }, 404);
    if (/^\/sandboxes\/[^/]+$/.test(path) && method === "DELETE") {
      sandboxes.delete(id);
      return json({ ok: true });
    }
    if (/^\/sandboxes\/[^/]+\/host$/.test(path) && method === "POST") return json({ port: body.port, url: `https://${id}-${body.port}.on.boat.dev?_token=edge-${id}` });
    if (/^\/sandboxes\/[^/]+\/commands$/.test(path) && method === "POST") {
      return json({ exitCode: 0, stdout: String(body.command).includes("step.exit") ? "0\nok\n" : "ok\n", stderr: "" });
    }
    if (path === "/sandboxes" && method === "GET") return json({ sandboxes: [...sandboxes.values()] });
    if (path === "/sandboxes" && method === "POST") {
      const made = { id: `bx_new_${++seq}`, name: body.name, state: "running", type: body.type, labels: body.labels };
      sandboxes.set(made.id, made);
      return json({ sandbox: made });
    }
    if (path === "/ai-proxy" && method === "GET") return json({ enabled: true });
    if (path === "/credential-profiles" && method === "GET") return json({ profiles });
    if (path === "/credential-profiles" && method === "POST") {
      const p = { id: body.name, name: body.name };
      profiles.push(p);
      return json({ profile: p });
    }
    if (/^\/credential-profiles\/.+\/keys\//.test(path) && method === "PUT") return json({ ok: true });
    if (path === "/environments" && method === "GET") return json({ environments });
    if (path === "/environments" && method === "POST") {
      const e = { id: `env_${environments.length + 1}`, name: body.name, safeForThirdParties: true };
      environments.push(e);
      return json({ environment: e, environments });
    }
    if (/^\/environments\/.+/.test(path) && method === "PUT") return json({ environment: environments.find((x) => x.id === path.split("/").at(-1)) });
    if (path === "/api-keys/scoped" && method === "POST") {
      const keyId = `key_${++seq}`;
      return json({ apiKey: { id: keyId, name: body.name, expiresAt: "2099-01-01T00:00:00Z" }, secret: `boat_scoped_${keyId}` });
    }
    if (/^\/api-keys\/[^/]+$/.test(path) && method === "DELETE") return json({ ok: true });
    return json({ error: `unexpected ${method} ${path}` }, 500);
  };
  return { calls, sandboxes, fetchImpl };
}

/** Each home box's page answers the health check with its own access token only. */
function pages(tokens: Map<string, string>): typeof fetch {
  return async (input, init) => {
    const u = new URL(String(input));
    const want = tokens.get(u.origin);
    const got = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "");
    if (want !== undefined && got !== want) return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
    if (u.pathname === "/api/setup") return new Response(JSON.stringify({ ok: true }), { status: 200 });
    return new Response("{}", { status: 404 });
  };
}

/** This machine pointed at the live home box, its tokens kept under the names an older flotilla gave them. */
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "flotilla-cloud-boxes-"));
  const store = fileStore(join(dir, "secrets"));
  const boat = fakeBoat();
  const config: Config = defaultConfig("test-");
  config.cloud = {
    sandboxId: LIVE_ID,
    name: "live-home",
    url: `https://${LIVE_ID}-4517.on.boat.dev`,
    port: 4517,
    authToken: store.put("cloud", "FLOTILLA_CLOUD_TOKEN", "live-auth-token"),
    hostToken: store.put("cloud", "FLOTILLA_CLOUD_HOST_TOKEN", "live-edge-token"),
    keyId: "key_live",
    keyExpiresAt: "2099-01-01T00:00:00Z",
    defaultRemote: true,
  };
  const fleet = new Fleet(config, new BoatClient({ apiKey: "boat_admin_key", apiUrl: "https://boat.test/api/v1", fetch: boat.fetchImpl }), {
    BOAT_API_KEY: "boat_admin_key",
    ANTHROPIC_API_KEY: "sk-ant-real-key",
  });
  fleet.pollMs = 1;
  const tokens = new Map<string, string>([[`https://${LIVE_ID}-4517.on.boat.dev`, "live-auth-token"]]);
  const opts = { secrets: store, saveConfig: () => {}, relayState: null, fetch: pages(tokens), healthPollMs: 1, healthTimeoutMs: 2000, source: "https://github.com/Rystic-Inc/flotilla-public.git" };
  const secret = (ref: unknown) => resolveSecret(ref as never, {}).trim();
  const up = (o: Parameters<typeof cloudUp>[1] = {}) => cloudUp(fleet, { ...opts, name: "throwaway", ...o });
  return { dir, store, boat, config, fleet, tokens, opts, secret, up, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("a home box's tokens are kept under its own name, cut to fit with a hash when the name is long", () => {
  assert.equal(cloudSecretOwner("zach-home"), "cloud-zach-home");
  const long = cloudSecretOwner("a-very-long-home-box-name-that-fills-forty");
  assert.ok(long.length <= 40 && /^cloud-[a-z0-9-]+-[0-9a-f]{7}$/.test(long), long);
  assert.notEqual(long, cloudSecretOwner("a-very-long-home-box-name-that-fills-fort2"));
});

test("cloud up <new name> makes a new box, never the saved one, and leaves the first box's tokens intact; cloud use and cloud down --delete point back at it", async () => {
  const t = setup();
  const live = structuredClone(t.config.cloud!);
  try {
    // The saved box is another name's: it is not reused, and nothing is sent to it.
    const r = await t.up();
    assert.equal(r.action, "created");
    assert.notEqual(r.sandboxId, LIVE_ID);
    assert.ok(!t.boat.calls.some((c) => c.path.startsWith(`/sandboxes/${LIVE_ID}/`)), "nothing was run on or changed about the live box");

    // The new box's tokens are under its own name; the live box's are where they were, as they were.
    assert.equal(t.secret(live.authToken), "live-auth-token");
    assert.equal(t.secret(live.hostToken), "live-edge-token");
    assert.ok(existsSync(join(t.dir, "secrets", "cloud.FLOTILLA_CLOUD_TOKEN")));
    assert.deepEqual(t.config.cloud!.authToken, { fromFile: join(t.dir, "secrets", "cloud-throwaway.FLOTILLA_CLOUD_TOKEN") });
    assert.deepEqual(t.config.cloud!.hostToken, { fromFile: join(t.dir, "secrets", "cloud-throwaway.FLOTILLA_CLOUD_HOST_TOKEN") });
    assert.notEqual(t.secret(t.config.cloud!.authToken), "live-auth-token");
    assert.equal(t.config.cloud!.name, "throwaway");
    assert.equal(t.config.cloud!.defaultRemote, true, "the CLI still targets a home box, now the new one");
    // The live box's settings are kept, so this machine can point back at it.
    const { defaultRemote: _d, ...kept } = live;
    assert.deepEqual(t.config.cloudBoxes, { "live-home": kept });
    assert.equal(savedCloud(t.config, "live-home")!.sandboxId, LIVE_ID);

    // A second `cloud up throwaway` finds the throwaway box (by the id saved for that name), not the live one.
    t.tokens.set(r.url, t.secret(t.config.cloud!.authToken));
    const again = await t.up();
    assert.equal(again.action, "reused");
    assert.equal(again.sandboxId, r.sandboxId);
    assert.equal(t.secret(live.authToken), "live-auth-token");

    // `cloud use live-home` points this machine back, with nothing sent to either box.
    const before = t.boat.calls.length;
    assert.match(cloudUse(t.config, "live-home"), /now points at home boat live-home/);
    assert.equal(t.boat.calls.length, before);
    assert.equal(t.config.cloud!.sandboxId, LIVE_ID);
    assert.equal(resolveCloudOpen(t.config).authToken, "live-auth-token");
    assert.deepEqual(Object.keys(t.config.cloudBoxes ?? {}), ["throwaway"]);
    assert.throws(() => cloudUse(t.config, "nowhere"), /no home boat nowhere is kept on this machine \(known: live-home, throwaway\)/);

    // Back to the throwaway, then delete it: its tokens go, the live box's stay, and this machine points at the live box again.
    cloudUse(t.config, "throwaway");
    const throwawayAuth = t.config.cloud!.authToken;
    const down = await cloudDown(t.fleet, { delete: true, secrets: t.store, saveConfig: () => {} });
    assert.equal(down.action, "deleted");
    assert.equal(down.sandboxId, r.sandboxId);
    assert.equal(down.restored, "live-home");
    assert.equal(t.boat.sandboxes.has(LIVE_ID), true, "the live box is still there");
    assert.ok(!t.boat.calls.some((c) => c.method === "DELETE" && c.path === `/sandboxes/${LIVE_ID}`));
    assert.throws(() => t.secret(throwawayAuth));
    assert.equal(t.secret(live.authToken), "live-auth-token");
    assert.equal(t.secret(live.hostToken), "live-edge-token");
    assert.equal(t.config.cloud!.sandboxId, LIVE_ID);
    assert.equal(t.config.cloud!.defaultRemote, true);
    assert.equal(t.config.cloudBoxes, undefined);
  } finally {
    t.cleanup();
  }
});

test("cloud up on the saved box reuses its token; an older entry of its own is replaced under its own name", async () => {
  const t = setup();
  try {
    t.tokens.set(t.config.cloud!.url!, "live-auth-token");
    const r = await cloudUp(t.fleet, { ...t.opts, name: "live-home" });
    assert.equal(r.action, "reused");
    assert.equal(r.sandboxId, LIVE_ID);
    // Its access token is kept as it was; its edge token, read fresh, goes under the box's own name and the old entry is dropped.
    assert.deepEqual(t.config.cloud!.authToken, { fromFile: join(t.dir, "secrets", "cloud.FLOTILLA_CLOUD_TOKEN") });
    assert.deepEqual(t.config.cloud!.hostToken, { fromFile: join(t.dir, "secrets", "cloud-live-home.FLOTILLA_CLOUD_HOST_TOKEN") });
    assert.equal(existsSync(join(t.dir, "secrets", "cloud.FLOTILLA_CLOUD_HOST_TOKEN")), false);
    assert.equal(t.config.cloudBoxes, undefined);
  } finally {
    t.cleanup();
  }
});

test("a replaced home box key stays on the box for the boats it made, and is revoked with the box", async () => {
  const t = setup();
  try {
    t.config.cloud!.keyExpiresAt = new Date(Date.now() + 3600_000).toISOString();
    t.tokens.set(t.config.cloud!.url!, "live-auth-token");
    await cloudUp(t.fleet, { ...t.opts, name: "live-home" });
    const write = t.boat.calls.find((c) => c.path === `/sandboxes/${LIVE_ID}/commands` && String(c.body.command).includes(FORMER_BOAT_KEYS_DIR));
    assert.ok(write, "the new key is written with the old one kept");
    assert.ok(!t.boat.calls.some((c) => c.method === "DELETE" && c.path === "/api-keys/key_live"), "the replaced key is not revoked while its boats may live");
    assert.notEqual(t.config.cloud!.keyId, "key_live");
    assert.deepEqual(t.config.cloud!.formerKeyIds, ["key_live"]);

    const current = t.config.cloud!.keyId!;
    await cloudDown(t.fleet, { delete: true, secrets: t.store, saveConfig: () => {} });
    const revoked = t.boat.calls.filter((c) => c.method === "DELETE" && c.path.startsWith("/api-keys/")).map((c) => c.path);
    assert.deepEqual(revoked.sort(), [`/api-keys/${current}`, "/api-keys/key_live"].sort());
  } finally {
    t.cleanup();
  }
});

test("the replace-key script keeps the old key in the former-keys directory before writing the new one", () => {
  const script = cloudReplaceKeyScript(Buffer.from("boat_new\n").toString("base64"), "key/../../x");
  assert.match(script, /mkdir -p ~\/\.config\/flotilla\/secrets\/boat-keys/);
  assert.match(script, /cp ~\/\.config\/flotilla\/secrets\/boat\.BOAT_API_KEY ~\/\.config\/flotilla\/secrets\/boat-keys\/keyx\.\$\(date \+%s\)/);
  assert.ok(script.indexOf("cp ") < script.indexOf("base64 -d"), "kept before it is overwritten");
});

test("cloud open links: --tree goes to /tree, --read-only carries the view token, never the access token", () => {
  const t = setup();
  try {
    const full = resolveCloudOpen(t.config, "/tree");
    assert.equal(full.openUrl, `https://${LIVE_ID}-4517.on.boat.dev/tree?_token=live-edge-token#token=live-auth-token`);
    const view = resolveCloudOpen(t.config, "/", { readOnly: true });
    assert.equal(view.path, "/tree");
    assert.equal(view.openUrl, `https://${LIVE_ID}-4517.on.boat.dev/tree?_token=live-edge-token#token=${treeViewToken("live-auth-token")}`);
    assert.ok(!view.openUrl.includes("live-auth-token"));
    assert.notEqual(treeViewToken("live-auth-token"), treeViewToken("another-token"));
    const raw = readFileSync(join(t.dir, "secrets", "cloud.FLOTILLA_CLOUD_TOKEN"), "utf8");
    assert.equal(raw.trim(), "live-auth-token");
  } finally {
    t.cleanup();
  }
});
