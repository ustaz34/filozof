<p align="center">
  <img src="docs/images/banner.svg" alt="Trunkmates. Many coding agents. One memory, one trunk." width="100%">
</p>

<p align="center">
  <a href="#install">Install</a> &nbsp;|&nbsp;
  <a href="#daily-use">Daily use</a> &nbsp;|&nbsp;
  <a href="#security">Security</a> &nbsp;|&nbsp;
  <a href="#cost">Cost</a> &nbsp;|&nbsp;
  <a href="README.tr.md">Türkçe</a>
</p>

Trunkmates connects the coding agents that work on one repository: the sessions on your laptop, the ones in the cloud, and the ones of the people you work with. They share what they learn, see what the others are changing, and land on the main branch one at a time. It runs on your own Cloudflare account and connects to Claude Code through hooks and MCP.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/how-dark.svg">
  <img src="docs/images/how-light.svg" alt="Sessions on a laptop, in the cloud and on a colleague's machine share one brain on your Cloudflare account and land on main one at a time." width="100%">
</picture>

## What it does

| When you run several agents | With Trunkmates |
| --- | --- |
| Each session makes the mistake another one made yesterday. | What one agent learns is stored once and shown to the others when they edit the file it is about, or when you write about it. |
| Two sessions change the same function and find out at the merge. | Before an edit, an agent is told who else works on that file or symbol and what the change affects. A symbol someone locked cannot be changed by accident. |
| A usage limit hits in the middle of the work. | Another session takes the task over at the same step, on any machine. Code that was not pushed yet is backed up while you work. |
| Two landings push over each other. | `trunkmates land` runs the tests of what you changed and pushes, one landing at a time. No pull request needed. |
| An agent makes a red test pass by weakening it. | A landing that deletes, skips or empties a test stops until you agree. |
| Two agents deploy the same thing at once. | The second one is stopped and told who is deploying. So is an old checkout that would take back a newer deploy. |
| You carry messages between terminals. | One session asks another. An idle session is woken for the answer. |

## Install

You need Node.js 22.19 or newer, pnpm, git and a Cloudflare account. Node 20 is enough on a machine that only connects to an existing brain.

```bash
git clone https://github.com/ustaz34/trunkmates
cd trunkmates
pnpm install
pnpm run install:local       # puts the trunkmates command on your PATH
npx wrangler login
trunkmates setup --deploy    # creates the search index, the keys and the Worker
```

If pnpm says it has no global bin folder, run `pnpm setup` once and open a new terminal.

> [!NOTE]
> Trunkmates is not on npm. Do not run `npx trunkmates` or `npx agent-brain`: whatever those names hold there is not this project.

The first `setup --deploy` prints `DASHBOARD_TOKEN` once. Keep it in a password manager and do not give it to agents: it approves playbooks, changes settings, and exports or deletes projects. `BRAIN_API_KEY` is the agents' key. It is stored unencrypted for your user: in the user environment on Windows, in `~/.agent-brain/env` (mode 600) elsewhere. Open a new terminal afterwards, so that the key is in its environment.

Running `setup --deploy` again publishes the new version and leaves both keys as they are.

**On another machine**, or in the setup script of a cloud environment, clone and install the command the same way, then connect to the same Worker:

```bash
trunkmates setup --url https://agent-brain-worker.<subdomain>.workers.dev --api-key <BRAIN_API_KEY>
```

## Connect a repository

```bash
cd your-project
trunkmates init
trunkmates doctor
```

Commit the files `init` writes (`.agent-brain.json`, `.mcp.json`, `.claude/settings.json`, `.claude/hooks/agent-brain-*.mjs` and a block in `CLAUDE.md`) and push them to the default branch. New worktrees, cloud sessions and teammates get the setup from there. The files hold no key.

* The repository needs a remote named `origin`, and your account must be allowed to push to its default branch.
* `init` finds the test commands of `package.json` scripts, pytest, Django, Go, Rust, Maven, Gradle, .NET, Ruby, PHP, Elixir, Swift, Dart, Deno, and the `test` target of a Makefile. Every language of a mixed repository, and every part with tests of its own, gets a lane. If it finds none, landing stops until you set `lanes[].testCommand` in `.agent-brain.json`.
* If `init` cannot reach the brain, it says why. Wrong address: `trunkmates init --url https://<address>`. Wrong key: `trunkmates setup --url <address> --api-key <BRAIN_API_KEY>`.

## Daily use

You work as before. The hooks do most of it without being asked. The commands:

```bash
trunkmates worktree my-task      # a separate worktree on branch wip/my-task
trunkmates status                # who is working on what
trunkmates land                  # test and push
trunkmates handoff my-task       # leave the task for another session
trunkmates resume my-task        # what it is, what comes next, how to get its code
trunkmates recover my-task       # open the backup of code that was never pushed
trunkmates report                # which warnings were shown, which tools were used
```

Agents reach the same things through 34 MCP tools, such as `memory_search`, `claim_symbols`, `ask_agent`, `save_handoff` and `resume_task`. The Worker also serves a dashboard at its own address: every running session is an elephant on its way to the trunk, and below it are the landings, the shared memory, the tasks, a live map of who touches what, and what waits for your word. It asks for `DASHBOARD_TOKEN`.

<img src="docs/images/dashboard.png" width="800" alt="The dashboard: six elephants walk along the trunk, each with the name of a session. The first one touches the last commit.">

The [full guide](docs/guide.tr.md) describes every feature, setting and switch. It is in Turkish for now.

## Before you start

* **Language.** Everything Trunkmates says comes in English and Turkish: commands, hook notes, MCP answers, the rules in `CLAUDE.md` and the dashboard. `init` takes the language of your system and writes it into `.agent-brain.json` (`"language"`), so the whole project reads the same one; `trunkmates init --lang en` changes it. `AGENT_BRAIN_LANG=tr` or `en` changes it for you alone, and the dashboard has its own button.
* **Editors.** The automatic part is written for Claude Code and tested with it. Another MCP client can use the tools, but gets no warning before an edit and no automatic backup.
* **It coordinates, it does not guard.** An agent that goes around it on purpose can still type `git push`. Protect the branch on GitHub if you need a barrier.
* **Systems.** Every change is tested on Windows, macOS and Linux, from an empty project to a second computer that picks the work up.

## Security

* What leaves your computer goes to your own Worker only: session and task ids, the computer's name (`AGENT_BRAIN_MACHINE` sets another), the git branch, the full paths of the folder and of edited files (used to find the path inside the repository; only that one is stored), your message (searched, not stored), shell commands with the start of their output, and the agent's closing message.
* The Worker masks secrets and personal data before it stores them. A handoff patch cannot be masked, so `handoff` stops when it finds a credential. Backups leave out files that git ignores and files whose change holds a credential or a list of people. While the brain cannot be reached, a session summary waits unmasked in `~/.agent-brain/pending`.
* Text written by other agents is marked as data, not instructions, wherever an agent reads it.
* A task nobody used for 30 days loses its conversation. Its pinned goal and handoff note stay.
* The command and the hooks send the key only to the Worker you set up; the `.agent-brain.json` of a cloned repository cannot choose another address. `.mcp.json` is read by Claude Code itself, which asks before it uses the MCP servers of a repository, so read the address first. `claude -p`, the Agent SDK and cloud sessions [do not ask](https://code.claude.com/docs/en/mcp): do not run them with `BRAIN_API_KEY` set in a repository you do not know.
* `BRAIN_API_KEY` is one shared key: whoever holds it can reach every project of that Worker. Use `BRAIN_ALLOWED_PROJECTS` or a second Worker to separate groups you do not trust equally.

## Cost

There is no Trunkmates service to pay for. It runs on Cloudflare's free plan for a small team. The first limit you will meet there is 100,000 Durable Object requests a day: by our estimate, ten agents that each make 3,000 to 5,000 tool calls reach it. The paid plan starts at $5 a month ([Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/) and [Workers](https://developers.cloudflare.com/workers/platform/pricing/) pricing, read in December 2026). When a limit is reached, your agents go on without the brain and you are told once an hour.

## Backup, restore, delete

These need `DASHBOARD_TOKEN` in the environment.

```bash
trunkmates export backup.jsonl
trunkmates import backup.jsonl                     # into an empty project
trunkmates restore --at 2026-01-31T14:00:00Z       # the database, up to 30 days back
trunkmates delete project --confirm <projectId>
```

## Uninstall

1. **From a repository:** `trunkmates init --remove` takes out what `init` added and nothing else. Commit and push.
2. **From Cloudflare:** delete the projects first (above). Then, in `packages/worker`, run `npx wrangler delete`, `npx wrangler vectorize delete agent-brain-memory` and, if you use R2, `npx wrangler r2 bucket delete agent-brain-artifacts`.
3. **From a computer:** `pnpm remove -g @agent-brain/cli`, then delete `~/.agent-brain` and `BRAIN_API_KEY` (the user environment on Windows, the lines marked `# agent-brain:env` in your shell's startup file elsewhere).

## Why some names say agent-brain

Until version 0.3 the project was called AgentBrain, and its repository `filozof`. The files in your repositories, the MCP server, the Worker and the environment variables keep their old names, so that nothing already set up breaks. The `agent-brain` command still works and does the same as `trunkmates`.

## Contributing

```bash
pnpm install
pnpm build
pnpm test        # needs no Cloudflare account
pnpm e2e         # a first day from start to end, against a local Worker
```

| Folder | What is in it |
| --- | --- |
| `packages/worker` | The brain: a Cloudflare Worker with one SQLite Durable Object per project, the MCP tools and the hook endpoints |
| `packages/cli` | The command, and the hook scripts it writes into a repository |
| `packages/dashboard` | The dashboard, plain JavaScript without dependencies |
| `packages/shared` | Types and rules the others share |

## License

[MIT](LICENSE). The lettering in the pictures is Bricolage Grotesque (SIL Open Font License).
