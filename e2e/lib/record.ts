// A screen recording of the live /tree page: headless Chrome over the DevTools protocol
// takes a screenshot every few seconds, and ffmpeg makes them a WebM.
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

const CHROMES = ["google-chrome", "chromium", "chromium-browser", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"];

async function findChrome(): Promise<string | null> {
  for (const c of CHROMES) {
    try {
      if (c.startsWith("/")) {
        if (existsSync(c)) return c;
        continue;
      }
      await run("which", [c]);
      return c;
    } catch {
      /* try the next */
    }
  }
  return null;
}

export interface Recorder {
  stop: () => Promise<{ file?: string; frames: number; note?: string }>;
}

export async function startRecording(url: string, dir: string, everyMs = 5000): Promise<Recorder> {
  const chrome = await findChrome();
  if (!chrome) return { stop: async () => ({ frames: 0, note: "no Chrome on this machine; no recording" }) };
  const frames = join(dir, "frames");
  const profile = join(dir, "chrome-profile");
  mkdirSync(frames, { recursive: true });
  mkdirSync(profile, { recursive: true });
  const child: ChildProcess = spawn(
    chrome,
    ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", `--user-data-dir=${profile}`, "--remote-debugging-port=0", "--window-size=1280,900", url],
    { stdio: "ignore" },
  );
  let ws: WebSocket | undefined;
  let n = 0;
  let id = 0;
  let timer: NodeJS.Timeout | undefined;
  const pending = new Map<number, (v: any) => void>();
  const send = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<any>((res) => {
      const i = ++id;
      pending.set(i, res);
      ws?.send(JSON.stringify({ id: i, method, params }));
    });
  try {
    const portFile = join(profile, "DevToolsActivePort");
    const until = Date.now() + 15_000;
    while (!existsSync(portFile) && Date.now() < until) await new Promise((r) => setTimeout(r, 200));
    const port = readFileSync(portFile, "utf8").split("\n")[0].trim();
    let target: any;
    for (let i = 0; i < 25 && !target; i++) {
      const list = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as any[];
      target = list.find((t) => t.type === "page");
      if (!target) await new Promise((r) => setTimeout(r, 200));
    }
    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise<void>((res, rej) => {
      ws!.onopen = () => res();
      ws!.onerror = () => rej(new Error("DevTools socket failed"));
    });
    ws.onmessage = (m) => {
      const d = JSON.parse(String(m.data));
      if (d.id && pending.has(d.id)) {
        pending.get(d.id)!(d.result);
        pending.delete(d.id);
      }
    };
    await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    const shoot = async () => {
      try {
        const r = await send("Page.captureScreenshot", { format: "jpeg", quality: 60 });
        if (r?.data) writeFileSync(join(frames, `f${String(++n).padStart(5, "0")}.jpg`), Buffer.from(r.data, "base64"));
      } catch {
        /* a missed frame is fine */
      }
    };
    await shoot();
    timer = setInterval(shoot, everyMs);
  } catch (e) {
    child.kill("SIGKILL");
    return { stop: async () => ({ frames: 0, note: `recording did not start: ${(e as Error).message}` }) };
  }
  return {
    stop: async () => {
      if (timer) clearInterval(timer);
      try {
        await send("Page.reload");
      } catch {
        /* closing anyway */
      }
      ws?.close();
      const exited = new Promise<void>((res) => (child.exitCode != null || child.signalCode != null ? res() : child.once("exit", () => res())));
      child.kill("SIGTERM");
      await Promise.race([exited, new Promise((r) => setTimeout(r, 10_000))]);
      if (child.exitCode == null && child.signalCode == null) child.kill("SIGKILL");
      rmSync(profile, { recursive: true, force: true });
      if (!n) return { frames: 0, note: "no frames were captured" };
      const file = join(dir, "tree-recording.webm");
      try {
        // Each frame is a few seconds of real time; play them at 4 per second.
        await run("ffmpeg", ["-y", "-loglevel", "error", "-framerate", "4", "-i", join(frames, "f%05d.jpg"), "-c:v", "libvpx-vp9", "-b:v", "0", "-crf", "45", "-pix_fmt", "yuv420p", file], { timeout: 300_000 });
        rmSync(frames, { recursive: true, force: true });
        return { file, frames: n, note: `${n} frames, one every ${everyMs / 1000}s, played at 4 per second (${Math.round(statSync(file).size / 1024)} KB)` };
      } catch (e) {
        return { frames: n, note: `ffmpeg failed: ${(e as Error).message}; frames kept in ${frames}` };
      }
    },
  };
}
