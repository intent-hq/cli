# Intent CLI (`@intent-hq/cli`)

Command-line interface for working with local and remote [Intent](https://intentapp.dev) daemons (`intentd`) — workspaces, agents, specs, notes, tasks, scripts, and attention triage.

## Requirements

- Node.js `>= 20`
- A running local `intentd` daemon (for `--host local`) or a paired remote `intentd` over pinned WSS

## Install (local development)

```sh
npm pack
npm install -g ./intent-hq-cli-*.tgz
intent --version
```

## Quick start

```sh
# Guided workspace creation from any directory (worktree, in-place, or plain folder)
intent new

# Overview of the current workspace (inferred from cwd or INTENT_WORKSPACE)
intent status

# Cross-workspace triage: pending questions, blockers, proposals, and active streams
intent inbox

# Start an agent and wait for completion (surfaces pending questions/blockers)
intent agent start "Summarize failing tests" --wait

# Follow up, inspect logs, or stop a running agent
intent agent send <AGENT_ID> "Include the root cause" --wait
intent agent logs <AGENT_ID> --tools
intent agent stop <AGENT_ID>

# Notes, tasks, scripts, and full-text search
intent spec
intent note add spec "## Findings\n..."
intent task list
intent script list
intent search "sqlite migration"
```

## Remote `intentd` hosts

On the remote machine, run `intentd pair` to generate an `intent://pair?...` URI, then pair from your terminal:

```sh
# Interactive masked prompt (never pass tokens in CLI arguments)
intent host pair studio --use

# Or pipe via stdin
printf '%s\n' "$PAIR_URI" | intent host pair studio --stdin --use

# Inspect, target, switch, or remove hosts
intent host list
intent --host studio workspace list --active
intent --host studio new
intent host use local
intent host remove studio
```

Remote connections verify the peer's TLS SHA-256 certificate fingerprint before sending the HTTP Upgrade or `Authorization: Bearer` header. Credentials are stored in the OS keychain (`security` on macOS, `secret-tool` on Linux) with a `0600` file fallback.

## JSON output & exit codes

Pass `--json` to any command for a single versioned JSON object (`{"schemaVersion":1,"host":...,"data":...}` or `{"schemaVersion":1,"host":...,"error":...}`):

| Exit code | Meaning |
|---|---|
| `0` | Success |
| `1` | Operation failure (or turn failure / wait timeout) |
| `2` | Usage or argument error |
| `3` | Authentication, certificate mismatch, or permission denied |
| `4` | Transport unavailable |
| `130` | Cancelled interactively (`Ctrl-C` / `Esc`) |

## Testing

```sh
npm test
```

Runs `test-e2e.mjs` against in-process mock UDS and self-signed EC P-256 TLS/WSS daemons (19 end-to-end scenarios).
