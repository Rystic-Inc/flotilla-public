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

- `config.json` can run code. A `fromCommand` secret runs on the operator's machine, and a pack's `setup` and `prepare` run in boats with the operator's credentials. Only use a config file you would run as a script.
- Boats that can launch boats hold the relay workspace key and a launch-scoped Boat key. A compromised one can impersonate other agents on the relay, and can launch boats beyond `boat.maxBoats` and `boat.maxDepth`, which are checked only by the launching flotilla.
- Coordinators that act on boat output (relay wakes, check-ins) keep their fleet tools. Boat output can try to steer them into launching, stopping or running commands on boats.
- There are no hard spend caps. Usage figures are estimates, and token counts are read from files the boats write.
- The loopback UI trusts any local process that sends its `x-flotilla` header.
- A read-only tree link (`flotilla cloud open --read-only`) shows the work tree to anyone who has it: goals, coordinator and item names, branches and pull request links, redacted as on the page. It changes nothing and reads nothing else, and it lasts until the home boat's access token is replaced.
- A home boat keeps the scoped Boat keys `cloud up` replaced (so it can delete the boats they made) until they expire or `cloud down --delete` revokes them.
- A home boat's scoped Boat key can also set its boats' outbound network (`network.write`), so a coordinator on it can launch a boat with any allow-list, or with open network. Boats it launches that may launch boats get keys without `network.write`.
