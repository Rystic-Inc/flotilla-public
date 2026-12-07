# Bug report for Boat: steers at a turn's end are dropped, and can leave a Claude Code conversation failing every turn

**Component:** the Boat agent server on each sandbox (`/opt/ascii-agent/ascii-agents-server`), its Claude Code adapter, and how it uses `@anthropic-ai/claude-agent-sdk`'s `query()`.
**Seen on:** Boat sandboxes on 2026-12-01, with the `claude` harness on `claude-fable-5-2` and `opus-5-5`. The line numbers below are from the server bundle as Prettier formats it. The same build is shipped as `ascii-agents-server-linux-x64`, where `kZ` ("Operation aborted") sits at line 1128, column ~47437 of the minified file.
**Reporter:** Flotilla (Rystic). Flotilla delivers agent-to-agent messages into running turns with `POST /sandboxes/{id}/steer`.

The agent server has three defects. Each loses messages that `POST /steer` accepted with HTTP 200. The first also leaves the conversation unusable until something interrupts it.

## 1. A steer accepted while a turn is closing aborts the conversation's shared `AbortController` for good

### What happens

1. On the turn's `result` message, `ClaudeAdapter.processMessage` logs `EXIT … outcome=completed` and `break`s out of `for await (const P of this.currentQuery)`. Breaking awaits `Query.return()`, which runs `cleanup()`. That closes the CLI transport and waits up to 2 s for the `claude` process to exit (`Promise.race([transport.waitForExit(), Pn(2000)])`).
2. For those ~2 s, `_isProcessing` is still `true`, `currentQuery` is still set and `inputClosed` is still `false`. `ClaudeAdapter.steer()` checks exactly those three fields (`if (!this._isProcessing || !this.currentQuery || this.inputClosed) return false`). So it accepts the steer, logs `[steer] pushed into the live turn (N chars)`, and `/steer` answers `native` and 200.
3. The `liveInput()` generator yields the steer to the SDK's `Query.streamInput()`. That calls `transport.write()` on a transport that is already closed, which throws `Error("ProcessTransport is not ready for writing")`, or "Cannot write to terminated process". `streamInput` re-throws anything that is not the SDK's abort class.
4. The SDK wires `query()` as `streamInput(...).catch((e) => abortController.abort(e))`, using the `abortController` the caller passed in `options`. The adapter passes `this.abortController`, which is one controller for the adapter's whole life. The adapter replaces it only in `abortProcessing()`, which runs on `/interrupt`, on a provider switch, or on the steer fallback.
5. So every later `processMessage` builds its options with an **already aborted** controller. `ProcessTransport.initialize()` sees `signal.aborted` and closes at once, and the first write throws `kZ()` = `Operation aborted`. Cleanup waits up to 2 s for the process to exit, so the turn fails about 2 s after `ENTER`. The adapter logs `[processMessage] ERROR call=… {"telemetryMessage":"Operation aborted","errorClass":"aborted"}`, followed by `[prompt] conv=… FATAL: Operation aborted … at kZ (…:1128:47437)`. `Qn` treats it as FATAL, not as an interrupt, because the message does not contain "aborted by user".
6. This repeats for every prompt, continuation round and `steer-late` turn on that conversation until `/interrupt` for it runs `abortProcessing()`, or a new conversation is used. The steer that triggered it is lost too: `steersThisTurn` was emptied at `result`, so it is never continued.

`dumpAllAdapters` printing `processing=true` during the later failures is expected: it runs in the `catch`, before the `finally` resets `_isProcessing`.

### Repro (about one try in two)

1. Prompt a conversation: ``Run `sleep 8; echo ok` in the foreground, then reply with exactly the word: done``.
2. Stream its events. As soon as the `response` event with text `done` arrives, `POST /sandboxes/{id}/steer` with any message on that conversation.
3. In the boat's journal (`journalctl --user -t ascii-agents-server`), when it hits:
   ```
   [processMessage] EXIT call=6755f7 outcome=completed tool_uses=1 (Bash=1) text_chars=4
   [steer] pushed into the live turn (85 chars)
   [steer] conv=eae292da native (claude-code)
   [processMessage] query completed … call=6755f7
   [prompt] conv=eae292da completed, generation=1
   ```
   No `accepted but not provably acted on` or `continuing` line follows, so the steer is gone.
4. Prompt the same conversation with `Reply with exactly: alive`. It fails with `Operation aborted` within ~3 s, and so does every prompt after it.
5. `POST /sandboxes/{id}/interrupt` with that conversation, then prompt again: it works, with the conversation's context intact.

A trickle of steers that spans turn boundaries hits the window every time. We sent 45 steers 0.7 s apart into a turn of six `sleep 6` steps. That poisoned the conversation on both `claude-fable-5-2` and `opus-5-5` in every run (4 of 4). The first failure is the continuation round right after a steer was accepted between `EXIT` and `query completed`.

### Suggested fixes

- Give each `processMessage` call its own `AbortController`, or replace `this.abortController` whenever it is found aborted at the start of `processMessage`. One SDK call failing must not poison the next.
- Stop accepting steers once `result` has been seen. Set `inputClosed = true` (or clear `currentQuery`) before `break`, so a steer in that window goes the `turn already finished` / `steer-late` way instead.
- Make `liveInput()` per call (capture a local queue and closed flag) instead of sharing `this.inputQueue`, `this.inputClosed` and `this.inputWake` across queries.

## 2. Steers still unacted after three continuation rounds are dropped silently

`Qn` continues unacted steers in at most `x0$ = 3` rounds (`while (f.length > 0 && H.generation === a && i < x0$)`). Steers left unacted after round 3 are logged as `N/N steer(s) accepted but not provably acted on …; they will be continued`. Then the turn logs `completed`, and they are never continued or reported.

Repro: prompt a turn of seven `sleep 14` steps, and steer once ~4 s into each `sleep`. Rounds 1–3 run (`continuing 1 unacted steer(s) (round 3)`). Round 3 logs `… they will be continued` and then `[prompt] conv=… completed`. The model acknowledged only 2 of the 4 steers.

Also seen: a continuation round that receives a new `priority: "now"` steer at its very start often ends with `tool_uses=0 text_chars=0`. The model never acts on the continued message, which burns a round.

Suggested fix: when the cap is reached, run the remaining steers as a `steer-late` turn, or at least report them to the backend (for example in `/claudeState`) so Boat can say they were not delivered.

## 3. The steer fallback can run two `processMessage` calls on one adapter

When `adapter.steer()` returns false and the conversation is still `processing`, `/steer` takes the `fallback` path. That is the case between continuation rounds, and during a turn's start before `currentQuery` is set. The fallback calls `abortProcessing()`, bumps `generation`, and starts an independent waiter. The waiter polls `isProcessing()` for up to 30 s, then calls `Qn(…, "steer-fallback")` anyway. Two fallback steers in one gap start two waiters. `processMessage` serializes on `await this.processingComplete`, which is not a mutex: two callers awaiting the same resolved promise both proceed. The second overwrites `currentQuery`, `inputQueue`, `inputWake` and `resolveProcessingComplete`. The first one's `finally` then closes the second one's query and input stream.

This path can produce issue 1, and it can leave a waiter on a `processingComplete` promise that is never resolved. We did not isolate a hang from it.

Suggested fix: serialize turns per conversation with a real queue or mutex, and coalesce fallback steers instead of starting one waiter per steer.

## Workarounds Flotilla ships

Flotilla ships these workarounds:

- Relay messages for one boat are coalesced: a burst becomes one steer, and steers to a boat are at least 10 s apart.
- After steering, Flotilla watches the turn. If it ends with a steer after the agent's last response, or with `Operation aborted`, Flotilla calls `/interrupt` on the conversation (which installs a fresh `AbortController`) and sends the dropped messages again as a new turn.
- `Fleet.prompt` checks whether the conversation's last turn failed with `Operation aborted`. If it did, it interrupts first and tells the agent its last turn was cut off.
- A cloud coordinator is prompted and steered by Flotilla's page. The page steers its turn at most every 10 s. When the turn fails with `Operation aborted`, the page calls `/interrupt` and prompts again, once, with the prompt (when the agent had not answered it) and the messages steered in during the last 30 s.

These lower the odds and repair the damage. Only the server can close the window.
