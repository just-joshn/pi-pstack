# Remote Pi workers

`pstack_delegate` can run read-only workers on a host you provision, at one pinned commit of your repository. Pass `remote: "<target>"`. A request that cannot run remotely fails. It never runs locally instead.

This is a transport for real Pi workers. A remote worker is the same `pi --mode json` process a local worker is, started by a small runner on your host. pstack reads the same JSON event stream, applies the same model check, and adds one requirement: the run succeeds only if the runner first reports that it checked out the exact commit pstack dispatched.

## What you provision

Pstack does not provision the host. Configure only the credentials the remote worker is allowed to use.

1. **A host** with `git`, Node.js and Pi. Treat it as the isolation boundary. Pi's `read` tool can read anything the runner's user can, so use a dedicated machine, VM or user that holds only credentials a worker may use.
2. **The runner.** Copy `src/jobs/remote-runner.mjs`, one file with no dependencies, to the host.
3. **Provisioning on the host**, as environment variables for the runner:

   | Variable | Meaning |
   | --- | --- |
   | `PSTACK_REMOTE_ALLOWED_REPOS` | Required. Whitespace-separated repository URLs the host may fetch. Empty means the host runs nothing. |
   | `PSTACK_REMOTE_PI_BIN` | Pi executable. Default `pi`. |
   | `PSTACK_REMOTE_WORK_ROOT` | Parent of the per-run scratch directory. Default the system temp directory. |
   | `PSTACK_REMOTE_MAX_RUNTIME_MS` | Longest run the host accepts. Default 14400000. |
   | `PSTACK_REMOTE_RETAIN` | `1` keeps the scratch directory and its Pi session. Default removes it. |

   Give the host its own model-provider credentials and a read-only deploy key for the repository.
4. **A transport.** Either ssh, or any executable that starts the runner and connects its stdin and stdout.

## Configure it

The operator writes `~/.pi/agent/pstack/remote-workers.json`, under `$PI_CODING_AGENT_DIR` if set. pstack reads this file and nothing else. It does not read project files, and the model cannot supply a destination. The file must belong to you and must not be writable by group or others.

```json
{
  "version": 1,
  "targets": {
    "review-vm": {
      "transport": { "type": "ssh", "host": "review-vm", "user": "pstack", "runner": "/opt/pstack/bin/run-remote-runner" },
      "repo": "git@github.com:org/repo.git",
      "environment": { "id": "review-vm", "isolation": "vm", "description": "Dedicated VM, no other tenants" },
      "timeoutMs": 1800000,
      "passEnv": ["SSH_AUTH_SOCK"]
    },
    "lab": {
      "transport": { "type": "exec", "command": ["/usr/local/bin/launch-runner", "lab"] },
      "repo": "git@github.com:org/repo.git",
      "environment": { "id": "lab", "isolation": "shared" }
    }
  }
}
```

- Unknown keys are errors, so a typo cannot weaken a target.
- `isolation` is your declaration: `machine`, `vm`, `container` or `shared`. Only `machine` and `vm` count as machine isolation, and pstack cannot verify either.
- `ssh` runs `ssh -T` with fixed options: batch mode, strict host keys, no forwarding, no agent, no local command, a 15 second connect timeout. The host must already be in `known_hosts`. `runner` is one absolute path of letters, digits and `._/+-`, because ssh hands it to the remote shell.
- The request, including the worker brief, travels on stdin. It is never an argument.
- The transport process gets `PATH`, `HOME`, `USER`, `LOGNAME`, `LANG`, `LC_ALL`, `LC_CTYPE`, `TMPDIR` and `TZ`, plus the names in `passEnv`. Provider keys and tokens in Pi's environment do not reach it.
- `timeoutMs` bounds every worker, background workers included. It defaults to 30 minutes and ranges from 1 second to 4 hours.

A wrapper such as `/opt/pstack/bin/run-remote-runner` provisions the host and starts the runner. Restrict the ssh key to it with `command="/opt/pstack/bin/run-remote-runner",no-port-forwarding,no-agent-forwarding,no-X11-forwarding,no-pty` in `authorized_keys`. The forced command ignores what the client asked for, so the wrapper maps a probe request itself:

```sh
#!/bin/sh
export PSTACK_REMOTE_ALLOWED_REPOS="git@github.com:org/repo.git"
export PSTACK_REMOTE_PI_BIN="/usr/local/bin/pi"
case "$SSH_ORIGINAL_COMMAND" in
  *--probe) exec node /opt/pstack/remote-runner.mjs --probe ;;
esac
exec node /opt/pstack/remote-runner.mjs
```

## Check readiness

Run `--probe` on the configured runner to check which repositories it can fetch and which Pi version it sees. Then dispatch a read-only task against a known commit to check the transport, the model, and the checkout receipt. The runner's report does not establish machine isolation.

## What a run proves

Before any local checkout, process or transfer, pstack checks that the configuration exists and parses, the target exists, the mode is `single` or `swarm`, the request is read-only, the transport executable resolves, this repository's `origin` is the target's repository, and the pinned commit is on `origin`. Any failure stops the request.

The pinned commit is `base`, or `HEAD`, resolved to a full commit id. The runner fetches that one commit from the allowed repository, answers with a receipt, then starts Pi. pstack accepts the stream only if the receipt comes first and names this worker, this repository and this exact commit, and the checkout's `HEAD` equals it. Anything else ends the run and kills the transport.

Each worker's session directory keeps `remote-request.json` and `remote-receipt.json`. The request record excludes the prompt. The receipt file records the target, the declared isolation, the dispatched commit, the runner's receipt, whether it verified, and the outcome. The `pstack_delegate` result carries the same summary as `remote`.

## Limits

- The receipt is self-reported by your runner. It shows which commit the runner says it checked out. It does not prove where the worker ran or that the host is isolated. A target declared `shared` or `container` is not machine isolation, and the result says so.
- Remote Pi receives `read`, `grep`, `find`, and `ls`, with no Bash or MCP. The shell-enabled CI watcher role stays local. The host still needs an isolation boundary. Remote write-back is not implemented.
- A remote worker cannot be resumed. Its Pi session stays on the host and is removed after the run unless `PSTACK_REMOTE_RETAIN=1`.
- A remote worker has no local transcript. Pstack keeps only its final message, capped at 65,536 characters. A longer report points to the runner's retention setting instead of a local transcript.
- Only `single` and `swarm` run remotely. Arena and interrogate need local worktrees.
- The remote worker sees the brief only. Local skill and playbook files named by absolute path in the brief do not exist there.
- The runner fetches full history of the pinned commit. Large repositories take time.
- Models must be available to Pi on the host. A model the host lacks fails the run.
- pstack reads the runner's stdout as JSON lines. A remote login shell that prints anything else for a non-interactive command fails the run.
- The ssh options are checked against the OpenSSH client with `ssh -G`. A live ssh session needs a host you provision. Windows is not tested.
