# local-a2a

An experiment in agent-to-agent delegation on a local network. A Claude Code session on one Mac
(the **orchestrator**) hands tasks to a Claude Code session on another Mac on the same WiFi (the
**worker**) and follows them live. The worker runs each task as a headless `claude` session in a
repository you choose and streams every step back.

It speaks [A2A v1.0](https://a2a-protocol.org) (JSON-RPC + SSE) over HTTPS, so any A2A client can
talk to the worker. On the orchestrator side, an MCP server exposes the protocol as tools, so a
Claude session can delegate work the way it would call any other tool.

> **Status: experiment.** Built for a trusted home or lab network. It is not hardened for shared,
> office or public networks.

```
 orchestrator Mac                                   worker Mac
┌──────────────────────────┐   HTTPS, LAN only     ┌────────────────────────────────────┐
│ Claude Code              │   pinned cert + token │ a2a-worker daemon (192.168.1.x)    │
│  └─ a2a-mcp (MCP tools) ─┼──────────────────────▶│  └─ claude -p  (cwd: your repo)    │
│ a2a-orchestrator (CLI)   │◀──── SSE progress ────┤      stream-json in / out          │
└──────────────────────────┘                       └────────────────────────────────────┘
```

## What a delegated task can do

- **Stream progress live**: each tool call (`Read src/index.ts`, `Bash: git log -5`) and each
  message from Claude arrives as an A2A status update.
- **Steer mid-flight**: a message sent to a running task is written into the live Claude session,
  and Claude picks it up at its next step.
- **Ask a question**: if the worker is truly blocked, it ends with `NEEDS_INPUT: <question>`. The
  task moves to `input-required`, and the reply resumes the same Claude session.
- **Follow up**: a new task in the same `context_id` resumes the earlier Claude session, so the
  worker remembers what it did.
- **Cancel**: SIGINT to Claude, then SIGTERM and SIGKILL to its process group. Nothing is left running.
- **Queue**: one task runs at a time by default. Later tasks wait in `submitted` and report their
  place in the queue.

## Requirements

- Node.js 22 or newer on both Macs.
- On the worker: the `claude` CLI, logged in, and `openssl` (the macOS built-in one works).
- Both Macs on the same WiFi or LAN subnet, and a network that lets devices reach each other
  (see [Troubleshooting](#troubleshooting)).

## Install (both Macs)

```sh
git clone https://github.com/canhtoanptit/a2a.git
cd a2a
npm install
npm run build
npm link        # puts a2a-worker, a2a-orchestrator and a2a-mcp on PATH
```

## Worker

```sh
cd ~/code/some-repo                           # the repo tasks should run in (or pass --repo)
a2a-worker start --model opus --effort high   # runs in the background
a2a-worker status                             # address, model, running and queued tasks
a2a-worker logs -f
a2a-worker stop                               # running tasks are canceled
```

`start` saves its options to `~/.a2a/worker.json`, so a later `a2a-worker start` or `restart`
reuses them, including the repo. `--model default` or `--effort default` clears a saved value, and
Claude Code's own default applies.

| Option | Default | |
|---|---|---|
| `--repo <path>` | the current directory | where tasks run |
| `--model <m>` | Claude Code default | `opus`, `sonnet`, `haiku`, `fable`, or a full model id |
| `--effort <e>` | Claude Code default | `low` `medium` `high` `xhigh` `max` |
| `--max-concurrent <n>` | 1 | tasks run at once; above 1 they share the same checkout |
| `--task-timeout <min>` | 60 | per task; ends it `failed` |
| `--max-budget-usd <n>` | none | spend cap per Claude session |
| `--permission-mode <m>` | `auto` | `bypassPermissions` is refused |
| `--port`, `--interface` | 41241, en0 | |
| `--allow-mcp` | off | load the repo's MCP servers and claude.ai connectors. Not saved: pass it on every start |
| `--allow-overrides` | off | let the orchestrator choose model and effort per task. Not saved |
| `--foreground` | | run in this terminal |

Pairing:

```sh
a2a-worker pair           # prints a2a://192.168.1.x:41241/?name=…&token=…&fp=sha256:…
a2a-worker rotate-token   # revokes every paired orchestrator; pair them again
```

The pairing string contains the token. Treat it like a password and move it to the other Mac
over a channel you trust (AirDrop, a password manager). Never commit it or paste it anywhere
public.

## Orchestrator

```sh
a2a-orchestrator add worker 'a2a://192.168.1.x:41241/?name=…&token=…&fp=sha256:…'
a2a-orchestrator workers --discover
```

`add` connects, checks the certificate fingerprint and the token, and only then saves the peer to
`~/.a2a/peers.json`.

### From Claude Code (MCP)

```sh
claude mcp add --scope user a2a -- a2a-mcp
```

Then ask Claude something like *"Delegate to the worker: find where the HTTP client is
configured and summarise its retry policy."* The tools:

| Tool | |
|---|---|
| `list_workers` | paired workers (online, repo, model, load) plus unpaired ones advertising on the LAN |
| `delegate_task` | start a task. Returns the task id at once; with `wait_seconds` it waits up to that long for the outcome |
| `get_task_updates` | progress since the last call, then the result. Long-polls with `wait_seconds` |
| `send_message` | answer `input-required`, steer a running task, or follow up on a finished one |
| `cancel_task` | stop a queued or running task |
| `list_tasks` | tasks from this session, or a worker's recent tasks |

A task keeps streaming in the background between tool calls, so the orchestrator can do other
work and check back. When the MCP client sends a progress token, live steps also arrive as
`notifications/progress`.

### From a terminal

```sh
a2a-orchestrator ask worker "List the top-level folders of this repo"   # streams live; Ctrl-C cancels
a2a-orchestrator ask worker -c <context-id> "Which of those holds the tests?"
a2a-orchestrator reply worker <task-id> "Use staging"    # answers a question, or steers a running task
a2a-orchestrator cancel worker <task-id>
a2a-orchestrator task worker <task-id> --history 50
a2a-orchestrator tasks worker
```

## Security model

The worker runs Claude in your repo with your login. Anyone holding the pairing string can make
it do whatever that Claude session is allowed to do. These layers limit who can reach it and
what it can do:

- **LAN only.** The server binds to the LAN interface's own IPv4 address, never `0.0.0.0`, so
  VPN tunnels (`utun*`) and loopback can't reach it. Connections from outside that interface's
  subnet are dropped before the TLS handshake.
- **Pinned TLS.** The worker creates a self-signed EC P-256 certificate on first start
  (`~/.a2a/tls/`). The orchestrator pins its SHA-256 fingerprint from the pairing string. There
  is no CA involved, and a man-in-the-middle on the WiFi fails the pin.
- **Bearer token.** 32 random bytes, compared in constant time. Every route needs it except
  `/healthz` and the agent card. Failures go to the audit log. `rotate-token` revokes it.
- **mDNS carries no secrets.** It advertises the name, address and fingerprint only. Discovery
  lets the orchestrator follow a paired worker to a new DHCP address, and it only does so when
  the fingerprint matches.
- **No prompts, no hangs.** Claude runs with `--permission-mode auto --permission-prompts none`.
  Actions the auto-mode classifier allows run, and anything that would need a human is denied.
- **MCP off by default.** Sessions run with `--strict-mcp-config`, which keeps out the repo's MCP
  servers (some may reach production systems) and the claude.ai connectors. The session line at
  the start of every task reads `no MCP servers`. `--allow-mcp` turns them back on, and only for
  that run of the worker.
- **No commits or pushes by default.** The worker's system prompt tells Claude not to commit,
  push or open PRs unless the task asks it to. This is an instruction, not something the worker
  enforces.
- **Audit log.** `~/.a2a/logs/audit.jsonl` records every task (peer IP, prompt, model, outcome,
  cost), every cancel, and every auth failure.

Files under `~/.a2a` are created `0600` in a `0700` directory. Nothing secret lives in this
repository: tokens, certificates and peers are created at runtime under `~/.a2a`.

This setup does not protect against a compromised orchestrator Mac, someone on the same WiFi who
has the pairing string, or prompt injection through files the worker reads.

## Troubleshooting

- **The orchestrator times out connecting.** On first start, macOS may ask whether `node` may
  accept incoming connections: allow it. You can also check *System Settings → Network →
  Firewall → Options*.
- **Discovery finds nothing, or connections fail on guest or office WiFi.** Some networks
  isolate clients or block multicast. Pair with the string instead of discovery. If devices can't
  reach each other at all, use a different network.
- **The worker's IP changed.** The server stays bound to the address it started with, so run
  `a2a-worker restart`. Orchestrators pick up the new address automatically through discovery
  (`a2a-orchestrator workers --discover`, or `list_workers`), or you can pair again.
- **`401` / "rejected token".** The token was rotated. Run `a2a-worker pair` and
  `a2a-orchestrator add` again.
- **"TLS fingerprint mismatch".** The worker's certificate changed (`~/.a2a/tls` was deleted) or
  something is intercepting traffic. Pair again only if you know why it changed.
- **A task fails at once.** Run `a2a-worker logs`. When Claude exits without a result, the
  failure note includes the tail of its stderr, which usually shows a login or model problem.

## Development

```sh
npm test            # unit tests, plus a real daemon on the LAN interface driven by a fake `claude`
npm run typecheck
```

The integration tests start the worker on a random port and run `test/fixtures/fake-claude.mjs` in
place of `claude`. They cover streaming, steering, questions and replies, resume, cancel,
queueing, mDNS, auth, the certificate pin, and the MCP tools. `test/fixtures/*.jsonl` are
stream-json recordings from real `claude` runs in a scratch directory (identifiers replaced), used
to test the event mapping.

State lives in `~/.a2a` (or `$A2A_HOME`): `worker.json`, `peers.json`, `contexts.json`
(context → Claude session), `tls/`, and `logs/`.
