import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { SDKUserMessage, query } from "@anthropic-ai/claude-agent-sdk";
import { defaultConfig } from "../src/config.ts";
import {
  Coordinator,
  CoordinatorStore,
  MAX_IMAGE_BYTES,
  MAX_IMAGES_PER_MESSAGE,
  buildUserContent,
  parseImageAttachments,
  type ImageAttachment,
} from "../src/coordinator.ts";
import type { Fleet } from "../src/fleet.ts";
import { RemoteClient } from "../src/remote.ts";
import type { FleetTool } from "../src/tools.ts";
import { CoordinatorChannel, serveUi, type ChatEvent } from "../src/ui/server.ts";

// Minimal valid binary headers for each allowed image format.
const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
const GIF_BYTES = Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00;", "binary");
const WEBP_BYTES = Buffer.from("RIFF\x1a\x00\x00\x00WEBPVP8 \x0e\x00\x00\x00\x30\x01\x00\x9d\x01\x2a\x01\x00\x01\x00", "binary");

const pngAttachment = (): ImageAttachment => ({ mediaType: "image/png", data: PNG_BYTES.toString("base64") });
const jpegAttachment = (): ImageAttachment => ({ mediaType: "image/jpeg", data: JPEG_BYTES.toString("base64") });
const gifAttachment = (): ImageAttachment => ({ mediaType: "image/gif", data: GIF_BYTES.toString("base64") });
const webpAttachment = (): ImageAttachment => ({ mediaType: "image/webp", data: WEBP_BYTES.toString("base64") });

function rawHttp(
  url: string,
  opts: { method?: string; path: string; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }> {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const req = request(
      { hostname: u.hostname, port: Number(u.port), method: opts.method ?? "GET", path: opts.path, headers: opts.headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c as Buffer));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
      },
    );
    req.on("error", reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

function stubFleet() {
  const config = { ...defaultConfig(), coordinator: { apiKey: { fromCommand: "echo k" } } };
  return {
    config,
    hooks: {},
    list: async () => [],
    catalog: async () => [],
    accountProblem: () => undefined,
    freeName: async (s: string) => s,
    release: async () => [],
    claim: async () => [],
  } as unknown as Fleet;
}

/** Collects SSE events until `stop(events)` returns true. */
async function readSse(url: string, headers: Record<string, string>, stop: (events: ChatEvent[]) => boolean): Promise<ChatEvent[]> {
  const ac = new AbortController();
  const res = await fetch(url, { headers, signal: ac.signal });
  assert.equal(res.status, 200);
  const events: ChatEvent[] = [];
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      for (;;) {
        const idx = buf.indexOf("\n\n");
        if (idx < 0) break;
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const line = frame.split("\n").find((l) => l.startsWith("data: "));
        if (!line) continue;
        events.push(JSON.parse(line.slice(6)) as ChatEvent);
        if (stop(events)) {
          ac.abort();
          return events;
        }
      }
    }
  } catch (e) {
    if (!ac.signal.aborted) throw e;
  }
  return events;
}

test("parseImageAttachments validates type, size, count, base64, and magic bytes", () => {
  // Accepts all four allowed image types and data URLs.
  const ok = parseImageAttachments([
    pngAttachment(),
    jpegAttachment(),
    gifAttachment(),
    webpAttachment(),
    { data: `data:image/png;base64,${PNG_BYTES.toString("base64")}` },
  ]);
  assert.equal(ok.attachments.length, 5);
  assert.deepEqual(
    ok.attachments.map((a) => a.mediaType),
    ["image/png", "image/jpeg", "image/gif", "image/webp", "image/png"],
  );
  assert.deepEqual(ok.buffers[0], PNG_BYTES);

  // Rejects unsupported MIME types.
  assert.throws(
    () => parseImageAttachments([{ mediaType: "image/svg+xml", data: Buffer.from("<svg/>").toString("base64") }]),
    /Unsupported image type/,
  );
  assert.throws(
    () => parseImageAttachments([{ mediaType: "image/bmp", data: Buffer.from("BM123456").toString("base64") }]),
    /Unsupported image type/,
  );

  // Rejects spoofed magic bytes (e.g. HTML pretending to be PNG).
  assert.throws(
    () => parseImageAttachments([{ mediaType: "image/png", data: Buffer.from("<html>evil</html>").toString("base64") }]),
    /does not match its declared type/,
  );

  // Rejects > 5 images per message.
  assert.throws(
    () => parseImageAttachments(Array.from({ length: MAX_IMAGES_PER_MESSAGE + 1 }, () => pngAttachment())),
    /at most 5 images/,
  );

  // Rejects images over 5 MB.
  const oversize = Buffer.concat([PNG_BYTES, Buffer.alloc(MAX_IMAGE_BYTES - PNG_BYTES.length + 1, 0)]);
  assert.throws(
    () => parseImageAttachments([{ mediaType: "image/png", data: oversize.toString("base64") }]),
    /too large/,
  );

  // Accepts an image right at the 5 MB boundary.
  const exact = Buffer.concat([PNG_BYTES, Buffer.alloc(MAX_IMAGE_BYTES - PNG_BYTES.length, 0)]);
  assert.equal(parseImageAttachments([{ mediaType: "image/png", data: exact.toString("base64") }]).buffers[0].length, MAX_IMAGE_BYTES);
});

test("Coordinator sends image content blocks on initial turn, image-only messages, and mid-turn steer", async () => {
  const seenMessages: SDKUserMessage[] = [];
  let onWaitStarted: (() => void) | undefined;
  let waitSignalAborted = false;

  const waitTool: FleetTool = {
    name: "fleet_wait",
    description: "wait",
    shape: {},
    run: (_fleet, _args, ctx) =>
      new Promise((resolve) => {
        onWaitStarted?.();
        ctx?.signal?.addEventListener(
          "abort",
          () => {
            waitSignalAborted = true;
            resolve({ status: "still running" });
          },
          { once: true },
        );
      }),
  };

  const fakeRun = (({ prompt }: { prompt: AsyncIterable<SDKUserMessage> }) =>
    (async function* () {
      const iter = prompt[Symbol.asyncIterator]();
      const first = await iter.next();
      assert.equal(first.done, false);
      seenMessages.push(first.value);

      // Simulate the coordinator waiting on a boat while the person sends an image mid-turn.
      await coordinator.runTool(waitTool, {});

      const second = await iter.next();
      assert.equal(second.done, false);
      seenMessages.push(second.value);

      yield { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "I see both images." } } };
      yield { type: "result", subtype: "success", total_cost_usd: 0.01 };
    })()) as unknown as typeof query;

  const coordinator = new Coordinator(stubFleet(), [waitTool], fakeRun);

  const waitStarted = new Promise<void>((r) => (onWaitStarted = r));
  const events: unknown[] = [];
  const turn = (async () => {
    for await (const e of coordinator.send("What is in this screenshot?", undefined, { images: [pngAttachment()] })) {
      events.push(e);
    }
  })();

  await waitStarted;
  // Send a second image-only message mid-turn (write-while-working path).
  assert.equal(coordinator.steer("", [jpegAttachment()]), true);
  await turn;

  assert.equal(waitSignalAborted, true, "mid-turn steer with image should end the active wait");
  assert.equal(seenMessages.length, 2);

  // First turn: image block + text block.
  assert.deepEqual(seenMessages[0].message.content, [
    { type: "image", source: { type: "base64", media_type: "image/png", data: PNG_BYTES.toString("base64") } },
    { type: "text", text: "What is in this screenshot?" },
  ]);

  // Mid-turn steer: priority="next", image-only content block (no empty text block).
  assert.equal(seenMessages[1].priority, "next");
  assert.deepEqual(seenMessages[1].message.content, [
    { type: "image", source: { type: "base64", media_type: "image/jpeg", data: JPEG_BYTES.toString("base64") } },
  ]);

  // Text-only messages stay plain strings for backwards compatibility.
  assert.equal(buildUserContent("hello"), "hello");
});

test("CoordinatorChannel queues image attachments when steer cannot take them", async () => {
  const received: { text: string; images?: ImageAttachment[] }[] = [];
  let release: (() => void) | undefined;
  const channel = new CoordinatorChannel(async function* (text, opts) {
    received.push({ text, images: opts?.images });
    if (received.length === 1) await new Promise<void>((r) => (release = r));
    yield { kind: "done" };
  });
  // No steer hook attached, so second ask queues behind the first.
  channel.ask("first");
  await new Promise((r) => setTimeout(r, 15));
  channel.ask("", { images: [webpAttachment()], storedImages: [{ id: "0123456789abcdef.webp", mediaType: "image/webp", size: WEBP_BYTES.length }] });
  release?.();
  await new Promise((r) => setTimeout(r, 25));

  assert.equal(received.length, 2);
  assert.equal(received[1].text, "");
  assert.deepEqual(received[1].images, [webpAttachment()]);
  const userEv = channel.history.filter((e) => e.kind === "user");
  assert.equal(userEv.length, 2);
  assert.equal(userEv[1].kind === "user" && userEv[1].images?.[0].id, "0123456789abcdef.webp");
});

test("server validates images, stores them as files under state dir (not inlined in JSON), replays across reload, and cleans up on close", async () => {
  const coordsDir = join(mkdtempSync(join(tmpdir(), "flotilla-img-")), "coordinators");
  const sdkInputs: SDKUserMessage[] = [];
  const fakeRun = (({ prompt }: { prompt: AsyncIterable<SDKUserMessage> }) =>
    (async function* () {
      for await (const m of prompt) {
        sdkInputs.push(m);
        yield { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Looks like a 1x1 red PNG." } } };
        yield { type: "result", subtype: "success", total_cost_usd: 0 };
        break;
      }
    })()) as unknown as typeof query;

  const ui1 = await serveUi(stubFleet(), { port: 0, coordinators: coordsDir, runCoordinator: fakeRun, saveConfig: () => {} });
  const host1 = new URL(ui1.url).host;
  let coordId = "";
  let imageId = "";
  try {
    const listRes = await rawHttp(ui1.url, { path: "/api/coordinators", headers: { host: host1, "x-flotilla": ui1.token } });
    const initialCoord = JSON.parse(listRes.body.toString("utf8")).coordinators[0];
    coordId = initialCoord.id;

    // Empty message (no text, no images) -> 400.
    const empty = await rawHttp(ui1.url, {
      method: "POST",
      path: `/api/coordinators/${coordId}/ask`,
      headers: { host: host1, "x-flotilla": ui1.token, "content-type": "application/json" },
      body: JSON.stringify({ text: "   ", images: [] }),
    });
    assert.equal(empty.status, 400);

    // Unsupported type -> 400.
    const badType = await rawHttp(ui1.url, {
      method: "POST",
      path: `/api/coordinators/${coordId}/ask`,
      headers: { host: host1, "x-flotilla": ui1.token, "content-type": "application/json" },
      body: JSON.stringify({ text: "hi", images: [{ mediaType: "image/svg+xml", data: Buffer.from("<svg/>").toString("base64") }] }),
    });
    assert.equal(badType.status, 400);

    // Too many images -> 400.
    const tooMany = await rawHttp(ui1.url, {
      method: "POST",
      path: `/api/coordinators/${coordId}/ask`,
      headers: { host: host1, "x-flotilla": ui1.token, "content-type": "application/json" },
      body: JSON.stringify({ text: "", images: Array.from({ length: 6 }, () => pngAttachment()) }),
    });
    assert.equal(tooMany.status, 400);

    // Image-only message (no text) succeeds and preserves the coordinator's concise name.
    const ok = await rawHttp(ui1.url, {
      method: "POST",
      path: `/api/coordinators/${coordId}/ask`,
      headers: { host: host1, "x-flotilla": ui1.token, "content-type": "application/json" },
      body: JSON.stringify({ text: "", images: [pngAttachment()] }),
    });
    assert.equal(ok.status, 200);
    assert.equal(JSON.parse(ok.body.toString("utf8")).name, initialCoord.name);

    const events = await readSse(`${ui1.url}/api/coordinators/${coordId}/stream`, { host: host1, "x-flotilla": ui1.token }, (ev) =>
      ev.some((e) => e.kind === "busy" && !e.busy),
    );
    const userEvent = events.find((e) => e.kind === "user");
    assert.ok(userEvent && userEvent.kind === "user" && userEvent.images?.length === 1);
    imageId = userEvent.images[0].id;
    assert.equal(userEvent.images[0].mediaType, "image/png");
    assert.equal(userEvent.images[0].size, PNG_BYTES.length);

    // Verify the coordinator received the image block.
    assert.equal(sdkInputs.length, 1);
    assert.deepEqual(sdkInputs[0].message.content, [
      { type: "image", source: { type: "base64", media_type: "image/png", data: PNG_BYTES.toString("base64") } },
    ]);

    // Verify image is stored as a file under coordsDir/<id>/images/<imageId>, NOT inlined as base64 in <id>.json.
    const jsonRaw = readFileSync(join(coordsDir, `${coordId}.json`), "utf8");
    assert.ok(!jsonRaw.includes(PNG_BYTES.toString("base64")), "base64 image payload must not be inlined in JSON");
    assert.ok(existsSync(join(coordsDir, coordId, "images", imageId)), "image file should exist on disk");

    // Verify image route serves exact bytes with security headers.
    const fetched = await rawHttp(ui1.url, { path: `/api/coordinators/${coordId}/images/${imageId}`, headers: { host: host1, "x-flotilla": ui1.token } });
    assert.equal(fetched.status, 200);
    assert.equal(fetched.headers["content-type"], "image/png");
    assert.equal(fetched.headers["x-content-type-options"], "nosniff");
    assert.equal(fetched.headers["content-security-policy"], "default-src 'none'");
    assert.deepEqual(fetched.body, PNG_BYTES);

    // Path traversal / malformed image id is rejected.
    const traversal = await rawHttp(ui1.url, { path: `/api/coordinators/${coordId}/images/..%2F${coordId}.json`, headers: { host: host1, "x-flotilla": ui1.token } });
    assert.equal(traversal.status, 404);
  } finally {
    await ui1.close();
  }

  // Restart server on the same state directory: history keeps the image reference and still serves the file.
  const ui2 = await serveUi(stubFleet(), { port: 0, coordinators: coordsDir, runCoordinator: fakeRun, saveConfig: () => {} });
  const host2 = new URL(ui2.url).host;
  try {
    // An event stream cannot send a header, so the page passes the token in the URL.
    const replayed = await readSse(`${ui2.url}/api/coordinators/${coordId}/stream?token=${encodeURIComponent(ui2.token)}`, { host: host2 }, (ev) =>
      ev.some((e) => e.kind === "user"),
    );
    const userEvent = replayed.find((e) => e.kind === "user");
    assert.ok(userEvent && userEvent.kind === "user" && userEvent.images?.[0].id === imageId);

    const fetched = await rawHttp(ui2.url, { path: `/api/coordinators/${coordId}/images/${imageId}`, headers: { host: host2, "x-flotilla": ui2.token } });
    assert.equal(fetched.status, 200);
    assert.deepEqual(fetched.body, PNG_BYTES);

    // Closing the coordinator deletes both its JSON file and its stored images.
    const closed = await rawHttp(ui2.url, {
      method: "POST",
      path: `/api/coordinators/${coordId}/close`,
      headers: { host: host2, "x-flotilla": ui2.token },
      body: "{}",
    });
    assert.equal(closed.status, 200);
    assert.equal(existsSync(join(coordsDir, `${coordId}.json`)), false);
    assert.equal(existsSync(join(coordsDir, coordId)), false);
  } finally {
    await ui2.close();
  }
});

test("cloud/remote auth, Origin, and CSRF checks protect coordinator image upload and download", async () => {
  const coordsDir = join(mkdtempSync(join(tmpdir(), "flotilla-img-cloud-")), "coordinators");
  const authToken = "cloud-secret-token-for-images";
  const publicOrigin = "https://home-4517.on.boat.dev";
  const publicHost = "home-4517.on.boat.dev";

  const fakeRun = (({ prompt }: { prompt: AsyncIterable<SDKUserMessage> }) =>
    (async function* () {
      for await (const _ of prompt) {
        yield { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "seen" } } };
        yield { type: "result", subtype: "success", total_cost_usd: 0 };
        break;
      }
    })()) as unknown as typeof query;

  const ui = await serveUi(stubFleet(), {
    port: 0,
    coordinators: coordsDir,
    authToken,
    publicOrigin,
    runCoordinator: fakeRun,
    saveConfig: () => {},
  });
  try {
    const remote = new RemoteClient({ url: ui.url, authToken });
    const { coordinators } = await remote.coordinators();
    const coordId = coordinators[0].id;

    // Unauthenticated ask -> 401.
    const unauthAsk = await rawHttp(ui.url, {
      method: "POST",
      path: `/api/coordinators/${coordId}/ask`,
      headers: { host: publicHost, origin: publicOrigin, "x-flotilla": "1", "content-type": "application/json" },
      body: JSON.stringify({ text: "hi", images: [pngAttachment()] }),
    });
    assert.equal(unauthAsk.status, 401);

    // Missing x-flotilla CSRF header -> 403.
    const noCsrf = await rawHttp(ui.url, {
      method: "POST",
      path: `/api/coordinators/${coordId}/ask`,
      headers: { host: publicHost, origin: publicOrigin, authorization: `Bearer ${authToken}`, "content-type": "application/json" },
      body: JSON.stringify({ text: "hi", images: [pngAttachment()] }),
    });
    assert.equal(noCsrf.status, 403);

    // Cross-origin ask -> 403.
    const badOrigin = await rawHttp(ui.url, {
      method: "POST",
      path: `/api/coordinators/${coordId}/ask`,
      headers: { host: publicHost, origin: "https://evil.example", "x-flotilla": "1", authorization: `Bearer ${authToken}`, "content-type": "application/json" },
      body: JSON.stringify({ text: "hi", images: [pngAttachment()] }),
    });
    assert.equal(badOrigin.status, 403);

    // Authenticated RemoteClient.askCoordinator with image succeeds.
    await remote.askCoordinator(coordId, "check this", [pngAttachment()]);
    const events = await readSse(`${ui.url}/api/coordinators/${coordId}/stream`, { authorization: `Bearer ${authToken}` }, (ev) =>
      ev.some((e) => e.kind === "busy" && !e.busy),
    );
    const userEvent = events.find((e) => e.kind === "user");
    assert.ok(userEvent && userEvent.kind === "user" && userEvent.images?.length === 1);
    const imageId = userEvent.images[0].id;

    // Unauthenticated image GET -> 401.
    const unauthImg = await rawHttp(ui.url, {
      path: `/api/coordinators/${coordId}/images/${imageId}`,
      headers: { host: publicHost },
    });
    assert.equal(unauthImg.status, 401);

    // Authenticated via RemoteClient (Bearer) -> 200.
    const viaBearer = await remote.coordinatorImage(coordId, imageId);
    assert.equal(viaBearer.mediaType, "image/png");
    assert.deepEqual(viaBearer.bytes, PNG_BYTES);

    // Authenticated via HttpOnly session cookie (browser in `flotilla cloud open`) -> 200.
    const login = await rawHttp(ui.url, {
      method: "POST",
      path: "/api/auth/login",
      headers: { host: publicHost, origin: publicOrigin, "x-flotilla": "1", "content-type": "application/json" },
      body: JSON.stringify({ token: authToken }),
    });
    assert.equal(login.status, 200);
    const setCookie = Array.isArray(login.headers["set-cookie"]) ? login.headers["set-cookie"][0] : String(login.headers["set-cookie"] ?? "");
    const cookie = setCookie.split(";")[0];
    const viaCookie = await rawHttp(ui.url, {
      path: `/api/coordinators/${coordId}/images/${imageId}`,
      headers: { host: publicHost, cookie, "sec-fetch-site": "same-origin" },
    });
    assert.equal(viaCookie.status, 200);
    assert.deepEqual(viaCookie.body, PNG_BYTES);

    // CoordinatorStore readImage rejects invalid ids directly.
    const store = new CoordinatorStore(coordsDir);
    assert.equal(store.readImage(coordId, "../bad.png"), undefined);
  } finally {
    await ui.close();
  }
});
