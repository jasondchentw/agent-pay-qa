# Egress control (Jason 2026-10-15: both layers)

**Layer 2 is Leonard's network-namespace + proxy guard** (Jason, 2026-10-15). It was ported from `/workspace/agent-pay-harness` @ `7270b48` (`packages/guard`, `scripts/egress-proxy.mjs`, `sandbox.sh`, `firewall-up/down.sh`). It replaces the earlier nftables plan, which has been removed.

## Layer 1: in-code allowlist (`src/egress/allowlist.ts`, unchanged)
- Only `https://api.anthropic.com:443` is allowed. base-sepolia is not, until the chain mode exists.
- The adapter checks every URL before it sends anything.
- L1 rounds also wrap `fetch` and `http(s).request/get` for the whole process.

## Layer 2: netns + proxy guard
| Piece | File | What it does |
|---|---|---|
| Sandbox | `scripts/sandbox.sh` (`npm run sandbox -- <cmd>`) | Runs `<cmd>` under `unshare --user --map-root-user --net`: an unprivileged user and network namespace that has **only loopback**, with `APQA_SANDBOX=1`. The namespace disappears when the command exits. |
| Proxy | `src/egress/proxy.ts`, started via `dist/egress/proxy-main.js` | Runs on the normal network, outside the sandbox. It listens **only on a unix socket** (`/tmp/agent-pay-qa-egress.sock`) and opens no TCP port. It accepts `CONNECT api.anthropic.com:443` and answers everything else with 403. Every decision is logged to `.agent-pay-qa/egress-proxy.log`. |
| Client | `src/egress/tunnel.ts` | Inside the sandbox the Anthropic adapter uses `proxiedHttpClient`: in-code allowlist check, then the CONNECT tunnel through the socket, then TLS to the real host. This adds no new npm dependency (B used `undici`). |
| Up | `npm run firewall:up` | Starts the proxy and writes `.agent-pay-qa/egress-guard.state.json`. |
| Down | `npm run firewall:down` | Teardown, described below. |
| Live check | `npm run egress:check` | Makes real network connections, so it needs approval. Inside the sandbox, direct connections must fail, the proxy must deny example.com and port 80, and it must allow api.anthropic.com:443. It sends CONNECT only: no HTTP request and no API call. |

Differences from B:
- The allowlist is `api.anthropic.com` only. B also allowed two base-sepolia RPC hosts.
- A different socket and state path, so it does not collide with B's guard.
- The preflight is stricter (below).

## L1 preflight (`src/egress/preflight.ts`)
A real-LLM `round` refuses to start (exit code 5) unless all of these hold:
1. The state file exists, with `applied=true`, `method=netns-proxy`, hosts equal to the in-code allowlist, and ports `[443]`.
2. `APQA_SANDBOX=1`, **and** `os.networkInterfaces()` shows nothing but `lo`. The real namespace is checked, not just the environment flag.
3. The proxy socket exists.
4. A direct TCP probe to `1.1.1.1:443` fails.

Scripted (non-LLM) runs are not affected. Example:
`npm run firewall:up && npm run sandbox -- node dist/cli.js round --adapter anthropic:<model>`

**Status on the box: NOT brought up** (Jason: do not bring it up yet). L1 is therefore refused today. Tests use only mocks: a temporary unix socket with a fake upstream, a dummy process for the teardown test, and injected checks.

## What bringing it up needs
- **No root, no sudo, no packages to install, no system network changes.** It needs:
  - `unshare` (util-linux; 2.41.5 on the box) and `ip` (iproute2; present);
  - Node 20 (present);
  - a built repo (`npm run build`).
- The kernel must allow **unprivileged user namespaces**. On the box `user.max_user_namespaces` is 63991, and there is no AppArmor userns restriction file. That looks fine, but it was not tried: I did not create a namespace.
- The proxy itself makes outbound connections from the box's normal network to api.anthropic.com:443.
- Then run `npm run egress:check` once, with approval, before the first L1 round.

## Teardown fully reverts
`npm run firewall:down`:
- stops the proxy (SIGTERM, then SIGKILL after 5 s);
- deletes the pid file, the socket and the state file.

There is nothing else to revert:
- No system setting is changed at any point.
- Each sandbox namespace ends with its command.
- Only the audit logs `.agent-pay-qa/egress-proxy.log` and `.out` remain (git-ignored). Delete them by hand if wanted.

Running it again when nothing is up is safe. A test checks the kill, the file removal, and that only the log remains.

## Note: Leonard's own guard is already running on the box
`agent-pay-harness` has its own proxy running on the box (pid in `runs/egress-proxy.pid`, socket `/tmp/agent-pay-harness-egress.sock`, up since 2026-10-14 21:24). Its state file says `applied: true`. I did not touch it. Its teardown is `npm run firewall:down` in that repo.

## Env scrubbing and credential destination (2026-10-16)
- `npm run sandbox -- <cmd>` now runs `<cmd>` with `env -i` and an allowlist. Set `APQA_SANDBOX_ADAPTER=1` only for the agent-pay-qa CLI that hosts the LLM adapter; that is the only case where it receives `ANTHROPIC_API_KEY` and `ANTHROPIC_WORKSPACE_ID`. Example: `APQA_SANDBOX_ADAPTER=1 npm run sandbox -- node dist/cli.js round …`.
- The proxy started by `firewall:up` gets no `ANTHROPIC_*` variables.
- On top of the egress allowlist, `assertKeyDestination` refuses to attach the key to any URL other than `https://api.anthropic.com:443`. See docs/security.md.
