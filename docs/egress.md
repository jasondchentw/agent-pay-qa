# Egress control (Jason 2026-10-15: both layers)

**Layer 1: in-code allowlist** (`src/egress/allowlist.ts`)
- Allows only `https://api.anthropic.com:443`. base-sepolia is not allowed until the chain mode exists.
- The Anthropic adapter uses `guardedFetch`, which checks the host and refuses redirects.
- L1 rounds also install a process-wide guard on `fetch` and `http(s).request/get`, so a stray library call is blocked before any socket opens.

**Layer 2: container/host firewall** (`scripts/firewall/`)
- `agent-pay-qa.nft` adds one nftables table, `inet agent_pay_qa`. It filters only:
  - processes of the unix user `apqa` (host mode), or
  - the docker bridge `br-apqa` (container mode).
- Those may reach loopback, DNS to the system resolvers, and TCP 443 to Anthropic's published inbound ranges `160.79.104.0/23` and `2607:6bc0::/48` (https://docs.anthropic.com/en/api/ip-addresses, checked 2026-10-15). Everything else is dropped and logged.
- `apply.sh [host|docker]` does the following, as root:
  1. checks the rules with `nft -c`,
  2. loads the table,
  3. creates the `apqa` user or the `apqa` docker network if missing,
  4. writes `/run/agent-pay-qa/firewall.json`, including the ruleset sha256.
- `rollback.sh` removes the table and the state file. `status.sh` is read-only.

**Preflight** (`src/egress/preflight.ts`). An L1 round with a real LLM refuses to start (exit code 5) unless all of these hold:
1. The state file exists, `applied=true`, its hosts equal the in-code allowlist, and its ruleset hash matches the checked-in `.nft` file (no drift).
2. The process is inside the filtered scope: uid equals `apqa` in host mode, or it runs inside the apqa container (`/.dockerenv` and `APQA_IN_CONTAINER=1`).
3. A negative probe fails: a TCP connect to `1.1.1.1:443`, which is not on the allowlist.

Scripted (non-LLM) runs are not affected.

**Status on the box: NOT applied** (Jason: do not apply yet). L1 is therefore refused on the box today.

## What applying needs
1. Jason's approval of a machine-level change: one nftables table, one system user, or one docker network.
2. Root (`sudo`) on the target machine, plus `nftables` installed (`apt-get install nftables`). Host mode also needs `useradd`; docker mode needs Docker.
3. The kernel must allow nftables in that environment. Many sandboxes and containers lack `CAP_NET_ADMIN`; if so, apply on the host, or use docker mode on a host where Docker works.
4. Run L1 as the filtered identity:
   - host mode: `sudo -u apqa env ANTHROPIC_API_KEY=… node dist/cli.js round --adapter anthropic:…`
     - The repo and `.agent-pay-qa/` must be readable and writable by `apqa`.
     - The key is passed through the environment and is never written to disk.
   - docker mode: `docker run --network apqa -e APQA_IN_CONTAINER=1 …`.
5. Re-run `apply.sh` whenever `agent-pay-qa.nft` changes. Otherwise the preflight reports drift.
6. Anthropic's IP ranges can change. Re-check the docs page before applying.
