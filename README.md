# My agent company

Run a company of AI agents on a canvas. Claude, GPT and Gemini agents work on their own, message each other, and report to you.

It uses the CLIs you are already logged into, so it runs on your subscriptions, not on API keys.

![A company on the canvas, with the quota bar at the top and an agent's settings on the right](docs/screenshot.png)
*Quota values in the screenshot are demo data.*

## Start

1. Install [Node.js](https://nodejs.org) 22 or newer, unless you already have it. The app itself runs on it.
2. Install at least one of these CLIs and log in once:

   | Agent | Install | Log in |
   |---|---|---|
   | Claude | `npm i -g @anthropic-ai/claude-code` | run `claude` |
   | GPT | `npm i -g @openai/codex` | run `codex` |
   | Gemini | `curl -fsSL https://antigravity.google/cli/install.cmd -o install.cmd && install.cmd && del install.cmd` (Windows) | run `agy` |

   Already have the desktop app? You still need the CLI, but some steps are optional:

   | You have | Install the CLI | Log in |
   |---|---|---|
   | Claude Desktop | Required | Required |
   | Codex app | Required | Optional (shared) |
   | Codex extension for VS Code, Cursor or Windsurf | Optional (its CLI is found automatically) | Optional (shared) |
   | Antigravity | Required | Optional (shared) |

3. Download [my-agent-company.zip](https://github.com/Lucien-Script/my-agent-company/releases/latest) and unzip it.
4. Double-click `start.bat`, or run `node server.js` and open http://localhost:4321. The dot next to each provider at the top turns green when its CLI is found.

There is nothing else to install. Tested on Windows only.

To try it without using any quota, set the agents' provider to **Mock** (fake answers).

## Use

1. **Describe your company** to the assistant under the canvas ("a small team that finds and sells vintage cameras online"), or add boxes from the left and link them.
2. **Press Start company.** Agents linked to a goal begin. The others wake up when they get a message.
3. **Follow along in Messages.** Agents write to you when they need a decision or a login. You can message any of them at any time.
4. **Press Stop** when you are done. Closing the page does not stop the company.

| Box | What it does |
|---|---|
| Goal | The mission, sent to every agent |
| Agent | An autonomous worker with its own memory, browser and instructions |
| Council | 2 to 4 models debate a question, then one writes the decision |
| Output | Keeps the results agents send it |
| File | Gives linked boxes access to a file or folder |

Links work both ways: two linked boxes can message each other. Click an agent to change its model, effort, timeout, browser or shell access, or to restart it.

## Before you run it

- **Agents can run commands and write files on your PC.** This is on by default, in one workspace folder. Destructive commands are refused to Claude, GPT runs in Codex's sandbox, and Gemini runs without permission checks. These are guardrails, not a wall. Set **Shell & files** to Off in an agent's panel to turn it off.
- **Agents with a browser can upload any file they have the path of.** They are told to use only the files you give them. Set **Browser** to Off for agents that don't need the web.
- **Agents use your quota until you press Stop.** There is no turn limit by default, and one turn can last up to 24 hours.
- **The server only listens on localhost.** To show your Claude quota, it reads the login saved by Claude Code and sends it only to Anthropic (`"usageApi": false` under `claude` in `config.json` turns this off).

## Settings

Edit `config.json`, then restart the server. The most useful ones:

| Setting | Default | Meaning |
|---|---|---|
| `timeoutSec` | 86400 (24 h) | Longest turn. Each agent can have its own in its panel |
| `maxTurnsPerAgent` | 0 (no limit) | Turns per agent between Start and Stop |
| `maxParallelPerProvider` | 2 | Agents working at the same time, per provider |

Your companies, logins and files are kept in `%LOCALAPPDATA%\AgentCompany`, outside the app, so they survive updates.

## More

- [Guide](docs/guide.md): how agents, councils, browsers, shell access and quotas work, all settings, troubleshooting
- To change the UI, edit `src/`, then run `npm install` once and `npm run build`
- [MIT license](LICENSE)
