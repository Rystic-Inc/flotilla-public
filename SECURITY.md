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
