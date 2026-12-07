// `flotilla cloud up` with no flags: the checkout's bundle is bigger than the 256 KB Boat takes
// inline with a create, so it goes up through POST /sandboxes/{id}/files/upload-url once the boat
// is ready. A git address (--source or the config's boat.source) is cloned instead, and the
// config's boat.type sizes the home boat.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileStore } from "../src/accounts.ts";
import { BoatClient } from "../src/boat.ts";
import { CLOUD_BUNDLE_FILE, bundleLocalFlotilla, cloudInstallSupervisorScript, cloudUp } from "../src/cloud.ts";
import { defaultConfig, type Config } from "../src/config.ts";
import { Fleet } from "../src/fleet.ts";

const INLINE_LIMIT = 256 * 1024;
const UPLOAD_ORIGIN = "https://uploads.boat.test";

interface FakeOptions {
  /** Status for POST /sandboxes/{id}/files/upload-url. */
  uploadUrlStatus?: number;
  /** Body for a 200 answer to POST /sandboxes/{id}/files/upload-url. */
  uploadUrlAnswer?: Record<string, unknown>;
  /** Status for the PUT of the bytes to the upload URL. */
  putStatus?: number;
  /** What the install script reports when it ends: exit code and log tail. */
  install?: { exitCode: number; tail: string };
}

/** An in-memory Boat API that refuses inline files over 256 KB in total, as Boat does. */
function fakeBoat(opts: FakeOptions = {}) {
  const calls: { method: string; path: string; body?: any; headers: Headers; bytes?: Uint8Array }[] = [];
  const sandboxes = new Map<string, any>();
  const scopedKeys: string[] = [];
  const revokedKeys: string[] = [];
  const environments: any[] = [];
  const profiles: any[] = [];
  const commands: string[] = [];
  let created: any;
  let seq = 0;

  const fetchImpl: typeof fetch = async (input, init) => {
    const u = new URL(String(input));
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

    if (u.origin === UPLOAD_ORIGIN) {
      calls.push({ method, path: u.pathname + u.search, headers, bytes: init?.body as Uint8Array });
      return new Response(opts.putStatus && opts.putStatus >= 400 ? "AccessDenied: signature expired" : "", { status: opts.putStatus ?? 200 });
    }
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path: u.pathname, body, headers });

    if (u.pathname.endsWith("/ai-proxy") && method === "GET") return json({ enabled: true });
    if (u.pathname.endsWith("/credential-profiles") && method === "GET") return json({ profiles });
    if (u.pathname.endsWith("/credential-profiles") && method === "POST") {
      const p = { id: body.name, name: body.name };
      profiles.push(p);
      return json({ profile: p });
    }
    if (/\/credential-profiles\/.+\/keys\//.test(u.pathname) && method === "PUT") return json({ ok: true });
    if (u.pathname.endsWith("/environments") && method === "GET") return json({ environments });
    if (u.pathname.endsWith("/environments") && method === "POST") {
      const e = { id: `env_${environments.length + 1}`, name: body.name, safeForThirdParties: true };
      environments.push(e);
      return json({ environment: e, environments });
    }
    if (/\/environments\/.+/.test(u.pathname) && method === "PUT") {
      const e = environments.find((x) => x.id === u.pathname.split("/").at(-1));
      Object.assign(e, body);
      return json({ environment: e });
    }
    if (u.pathname.endsWith("/api-keys/scoped") && method === "POST") {
      const id = `key_${++seq}`;
      scopedKeys.push(id);
      return json({ apiKey: { id, name: body.name, expiresAt: "2027-01-01T00:00:00Z" }, secret: `boat_scoped_${id}` });
    }
    if (/\/api-keys\/.+/.test(u.pathname) && method === "DELETE") {
      revokedKeys.push(u.pathname.split("/").at(-1)!);
      return json({ ok: true });
    }
    if (u.pathname.endsWith("/sandboxes") && method === "POST") {
      const inline = (body.files ?? []).reduce((n: number, f: { content: string }) => n + Buffer.byteLength(f.content, "utf8"), 0);
      if (inline > INLINE_LIMIT) {
        return json({ code: "invalid_files", message: "files exceed 256KB in total; upload bigger files with POST /sandboxes/{id}/files/upload-url" }, 400);
      }
      created = body;
      const id = `bx_home_${++seq}`;
      const sb = { id, name: body.name, state: "running", type: body.type, labels: body.labels };
      sandboxes.set(id, sb);
      return json({ sandbox: sb });
    }
    if (u.pathname.endsWith("/sandboxes") && method === "GET") return json({ sandboxes: [...sandboxes.values()] });
    if (/\/sandboxes\/[^/]+$/.test(u.pathname) && method === "GET") {
      const sb = sandboxes.get(u.pathname.split("/").at(-1)!);
      return sb ? json({ sandbox: sb }) : json({ error: "not found" }, 404);
    }
    if (/\/sandboxes\/[^/]+$/.test(u.pathname) && method === "DELETE") {
      sandboxes.delete(u.pathname.split("/").at(-1)!);
      return json({ ok: true });
    }
    if (/\/sandboxes\/[^/]+\/host$/.test(u.pathname) && method === "POST") {
      const id = u.pathname.split("/").at(-2)!;
      return json({ port: body.port, url: `https://${id}-${body.port}.on.boat.dev?_token=edge-secret`, isProtected: true });
    }
    if (/\/sandboxes\/[^/]+\/files\/upload-url$/.test(u.pathname) && method === "POST") {
      if (opts.uploadUrlStatus && opts.uploadUrlStatus >= 400) return json({ code: "not_found", message: "no such route" }, opts.uploadUrlStatus);
      return json(opts.uploadUrlAnswer ?? { url: `${UPLOAD_ORIGIN}/put/${u.pathname.split("/").at(-3)}?sig=presigned-grant` });
    }
    if (/\/sandboxes\/[^/]+\/commands$/.test(u.pathname) && method === "POST") {
      commands.push(String(body.command));
      if (String(body.command).includes("step.exit")) {
        const r = opts.install ?? { exitCode: 0, tail: "ok" };
        return json({ exitCode: 0, stdout: `${r.exitCode}\n${r.tail}\n`, stderr: "" });
      }
      return json({ exitCode: 0, stdout: "ok\n", stderr: "" });
    }
    return json({ error: `unexpected ${method} ${u.pathname}` }, 500);
  };

  return {
    fetch: fetchImpl,
    calls,
    sandboxes,
    scopedKeys,
    revokedKeys,
    commands,
    get created() {
      return created;
    },
    /** The install script cloudUp ran on the home boat (the one that enables the supervisor). */
    installScript: () => commands.find((c) => c.includes("flotilla-cloud.service")) ?? "",
  };
}

/** The cloud Flotilla page answering cloudUp's health check. */
const remoteFetch: typeof fetch = async (input) => {
  const u = new URL(String(input));
  if (u.pathname === "/api/setup") return new Response(JSON.stringify({ ok: true }), { status: 200 });
  return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
};

async function up(fake: ReturnType<typeof fakeBoat>, change: (c: Config) => void = () => {}, extra: Parameters<typeof cloudUp>[1] = {}) {
  const dir = mkdtempSync(join(tmpdir(), "flotilla-cloud-upload-"));
  const config = defaultConfig("test-");
  change(config);
  const boat = new BoatClient({ apiKey: "boat_admin_key", apiUrl: "https://boat.test/api/v1", fetch: fake.fetch });
  const fleet = new Fleet(config, boat, { BOAT_API_KEY: "boat_admin_key", ANTHROPIC_API_KEY: "sk-ant-real-key", LOCAL_GH: "ghp_local_github_token" });
  fleet.pollMs = 5;
  try {
    return await cloudUp(fleet, {
      secrets: fileStore(join(dir, "secrets")),
      saveConfig: () => {},
      relayState: null,
      fetch: remoteFetch,
      healthPollMs: 5,
      ...extra,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("cloud up with no flags uploads the checkout's bundle through files/upload-url, keeps the create under 256 KB, and still carries service accounts", async () => {
  const bundle = bundleLocalFlotilla()!;
  assert.ok(bundle.content.length > INLINE_LIMIT, "the checkout's bundle is bigger than Boat takes inline: the case this covers");

  const fake = fakeBoat();
  const r = await up(fake, (c) => {
    c.accounts.github = { vendor: "github", env: { GH_TOKEN: { fromEnv: "LOCAL_GH" } } };
  });
  assert.equal(r.action, "created");

  // The create carries only the small files, well under Boat's inline cap, and no bundle.
  const files = fake.created.files as { path: string; content: string }[];
  assert.ok(JSON.stringify(files).length < INLINE_LIMIT, `create request files are ${JSON.stringify(files).length} bytes`);
  assert.equal(files.some((f) => f.path === CLOUD_BUNDLE_FILE), false);
  // Service accounts' secret files (RYS-9478) still go inline with the create, next to the bundle upload.
  assert.equal(files.find((f) => f.path === ".config/flotilla/secrets/github.GH_TOKEN")?.content, "ghp_local_github_token\n");

  // Then the bundle goes up through an upload URL for its path on the boat...
  const ask = fake.calls.find((c) => c.path.endsWith("/files/upload-url"));
  assert.ok(ask, "asked Boat for an upload URL");
  assert.equal(ask.method, "POST");
  assert.equal(ask.path, `/api/v1/sandboxes/${r.sandboxId}/files/upload-url`);
  assert.deepEqual(ask.body, { path: `/home/user/${CLOUD_BUNDLE_FILE}` });

  // ...and its bytes are PUT there whole, without the Boat key (the URL carries its own grant).
  const put = fake.calls.find((c) => c.path.startsWith("/put/"));
  assert.ok(put, "PUT the bundle to the upload URL");
  assert.equal(put.method, "PUT");
  assert.equal(put.path, `/put/${r.sandboxId}?sig=presigned-grant`);
  assert.equal(put.headers.get("authorization"), null);
  assert.equal(Buffer.from(put.bytes!).toString("utf8"), bundle.content);

  // The upload comes after the boat exists and before the install script, which waits for exactly those bytes.
  const order = fake.calls.map((c) => c.path);
  const createdAt = fake.calls.findIndex((c) => c.method === "POST" && c.path.endsWith("/sandboxes"));
  const putAt = order.findIndex((p) => p.startsWith("/put/"));
  const installAt = fake.calls.findIndex((c) => String(c.body?.command ?? "").includes("flotilla-cloud.service"));
  assert.ok(createdAt < putAt && putAt < installAt, `order: create ${createdAt}, upload ${putAt}, install ${installAt}`);
  const script = fake.installScript();
  assert.match(script, new RegExp(`= ${bundle.content.length} \\]`));
  assert.match(script, /did not arrive whole/);
  assert.equal(script.includes("git clone"), false, "with a bundle, nothing is cloned from git");
});

test("cloud up clones the config's boat.source instead of uploading a bundle, like --source", async () => {
  const fake = fakeBoat();
  await up(fake, (c) => {
    c.boat.source = "https://github.com/Rystic-Inc/flotilla-public.git";
  });
  assert.equal(fake.calls.some((c) => c.path.endsWith("/files/upload-url")), false, "no upload when boat.source is set");
  assert.equal((fake.created.files as { path: string }[]).some((f) => f.path === CLOUD_BUNDLE_FILE), false);
  const script = fake.installScript();
  assert.match(script, /git clone --quiet -- 'https:\/\/github\.com\/Rystic-Inc\/flotilla-public\.git'/);
  assert.equal(script.includes("did not arrive whole"), false);

  // --source still wins over the config.
  const fake2 = fakeBoat();
  await up(fake2, (c) => {
    c.boat.source = "https://github.com/Rystic-Inc/flotilla-public.git";
  }, { source: "https://github.com/acme/flotilla-fork.git" });
  assert.match(fake2.installScript(), /git clone --quiet -- 'https:\/\/github\.com\/acme\/flotilla-fork\.git'/);
});

test("cloud up sizes the home boat from the config's boat.type, and --type overrides it", async () => {
  const small = fakeBoat();
  await up(small, (c) => {
    c.boat.type = "small";
  });
  assert.equal(small.created.type, "small");

  const xl = fakeBoat();
  await up(xl, (c) => {
    c.boat.type = "small";
  }, { type: "xlarge" });
  assert.equal(xl.created.type, "xlarge");
});

test("cloud up refuses a bad boat.source before it creates a boat or mints a key", async () => {
  const fake = fakeBoat();
  await assert.rejects(
    up(fake, (c) => {
      c.boat.source = "https://example.com/x.git; rm -rf ~";
    }),
    /boat\.source in the config.*must be an https:\/\/ or git@host:path address/,
  );
  assert.equal(fake.calls.some((c) => c.method === "POST" && c.path.endsWith("/sandboxes")), false);
  assert.deepEqual(fake.scopedKeys, []);
});

test("cloud up says clearly when the bundle upload fails, and deletes the half-made boat and its key", async () => {
  const cases: [string, FakeOptions, RegExp][] = [
    ["upload-url refused", { uploadUrlStatus: 404 }, /could not upload Flotilla to the cloud home boat flotilla-home: get an upload URL for \/home\/user\/\.flotilla\/bundle\.gz\.b64 on boat bx_home_\d+: HTTP 404.*Pass --source/],
    ["no url in the answer", { uploadUrlAnswer: { expiresAt: "soon" } }, /could not upload Flotilla.*has no url \(keys: expiresAt\)/],
    ["PUT refused", { putStatus: 403 }, /could not upload Flotilla.*upload \/home\/user\/\.flotilla\/bundle\.gz\.b64 to boat bx_home_\d+: HTTP 403 AccessDenied/],
    [
      "bundle did not arrive",
      { install: { exitCode: 1, tail: "the flotilla bundle uploaded to ~/.flotilla/bundle.gz.b64 did not arrive whole: expected 393360 bytes, found none" } },
      /failed to install Flotilla supervisor on flotilla-home: .*did not arrive whole: expected \d+ bytes, found none/,
    ],
  ];
  for (const [what, opts, error] of cases) {
    const fake = fakeBoat(opts);
    await assert.rejects(up(fake), error, what);
    assert.equal(fake.sandboxes.size, 0, `${what}: the half-made home boat is deleted`);
    assert.deepEqual(fake.revokedKeys, fake.scopedKeys, `${what}: its scoped key is revoked`);
  }
});

test("the install script unpacks the uploaded bundle, and stops when it is not there whole", () => {
  const home = mkdtempSync(join(tmpdir(), "flotilla-cloud-home-"));
  const stubs = join(home, "stubs");
  try {
    // No real sudo, npm, systemd or waiting: only the bundle handling runs for real.
    mkdirSync(stubs);
    for (const [cmd, body] of [["sudo", "exit 0"], ["npm", "exit 0"], ["systemctl", "exit 0"], ["seq", "echo 1"], ["sleep", "exit 0"]]) {
      writeFileSync(join(stubs, cmd), `#!/bin/sh\n${body}\n`);
      chmodSync(join(stubs, cmd), 0o755);
    }
    mkdirSync(join(home, ".flotilla"), { recursive: true });
    writeFileSync(join(home, ".flotilla/cloud-run.sh"), "#!/bin/sh\n");
    const run = (bundleBytes: number) =>
      spawnSync("bash", ["-c", cloudInstallSupervisorScript({ port: 4517, publicOrigin: "https://h-4517.on.boat.dev", bundleBytes })], {
        env: { ...process.env, HOME: home, PATH: `${stubs}:${dirname(process.execPath)}:${process.env.PATH}` },
        encoding: "utf8",
      });
    const bundle = bundleLocalFlotilla()!;

    // Not there at all: a clear error, nothing installed.
    const missing = run(bundle.content.length);
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, new RegExp(`did not arrive whole: expected ${bundle.content.length} bytes, found none`));
    assert.equal(existsSync(join(home, ".flotilla/src")), false);

    // Cut short: a clear error.
    writeFileSync(join(home, CLOUD_BUNDLE_FILE), bundle.content.slice(0, 1000));
    const short = run(bundle.content.length);
    assert.notEqual(short.status, 0);
    assert.match(short.stderr, new RegExp(`expected ${bundle.content.length} bytes, found 1000`));

    // Whole: unpacked into ~/.flotilla/src, and the upload is cleaned away.
    writeFileSync(join(home, CLOUD_BUNDLE_FILE), bundle.content);
    const whole = run(bundle.content.length);
    assert.equal(whole.status, 0, whole.stderr);
    assert.ok(existsSync(join(home, ".flotilla/src/bin/flotilla.mjs")));
    assert.equal(readFileSync(join(home, ".flotilla/src/src/cloud.ts"), "utf8"), readFileSync(new URL("../src/cloud.ts", import.meta.url), "utf8"));
    assert.equal(existsSync(join(home, CLOUD_BUNDLE_FILE)), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
