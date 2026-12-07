# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in Flotilla, please report it privately to the maintainers (via GitHub Security Advisories on `Rystic-Inc/flotilla-public`) rather than opening a public issue. Include reproduction steps and the affected commit or version.

---

## Security Model Overview

Flotilla runs on an operator's machine and launches cloud sandboxes ("boats") via the Boat API, each holding one or more real credentials (model API keys, subscriptions, GitHub tokens, or pack `envFiles`). The local web UI (`flotilla ui`) embeds one or more Claude coordinators that can launch, inspect, steer, and execute commands on boats.

Key trust boundaries:
- **Untrusted:** Repositories, PRs, issues, web pages, dependencies, and outputs produced by agents running inside boats (including relay messages, tool logs, and command output).
- **Semi-trusted / sandboxed:** Boats themselves (disposable Linux sandboxes, but holding credentials assigned to them).
- **Trusted:** The operator's machine, `~/.config/flotilla/config.json`, local secret store/keychain, and the `flotilla ui` process.

## Known Limitations

- The fleet limits (`boat.maxBoats`, `boat.maxDepth`) are enforced from the operator's machine, which sees only boats carrying flotilla's labels. A compromised boat that holds a launch key can call the Boat API with that key directly and create unlabelled sandboxes that these checks do not see, and Boat has no per-key quota to stop it. Revoking the boat's launch key (stopping the boat does this) ends it.
- Spend estimates, and the daily budget that relies on them, are best-effort: token usage is read from files on the boats, and an agent on a boat can change those files.
- The loopback UI's page token keeps other websites and casual local callers out, not other programs running as the same OS user. Such a program can already read flotilla's config, secret files and process memory.
- A cloud coordinator's limits on turns the person did not start are enforced by `flotilla mcp` on its own boat. They stop the coordinator's fleet tools, but an agent there with a shell could work around them.
