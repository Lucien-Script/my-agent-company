# My agent company (demo)

A canvas to run a company of AI agents: boxes, links, Claude, GPT and Gemini agents, a council box where models debate, and a quota bar.

It drives the CLIs you already use and are logged into, so it runs on your subscriptions, not on API keys.
Google shut down Gemini CLI for individual users in June 2026, so Gemini boxes use the Antigravity CLI.

| Box provider | CLI it runs | Install and log in once |
|---|---|---|
| Claude | Claude Code (`claude`) | `npm i -g @anthropic-ai/claude-code`, then run `claude` once |
| GPT | Codex CLI (`codex`) | `npm i -g @openai/codex` (reuses the Codex app login) |
| Gemini | Antigravity CLI (`agy`) | Windows: `curl -fsSL https://antigravity.google/cli/install.cmd -o install.cmd && install.cmd && del install.cmd`, then run `agy` once |
| Mock | built-in | nothing (fake answers, free, for testing the canvas) |

## Start

Needs Node.js 18 or newer. No `npm install` needed to run it.

- Windows: double-click `start.bat`
- Or: `node server.js` and open http://localhost:4321

The console shows which CLIs were found (✔ / ✘) and how to install the missing ones. The dot on each quota chip shows the same (hover the chip for details). Besides PATH, the server looks in the usual Windows install folders (npm, `~/.local/bin`, editor extensions, `AppData\Local\Programs`).

## How the company works

Every agent is **autonomous**: it works in its own endless loop of turns, independently of the others, and keeps its memory. The company runs until you press **Stop**.
- **Links are two-way channels**. Two linked boxes can message each other; the direction you drew does not matter. A link flashes when a message goes through.
- **A turn**: the agent reads what is new (messages, or the kick-off), does its work with its tools (files, browser), then answers with its current work, messages for its contacts, and a status: *continue* (it takes another turn right away), *wait* (it sleeps until a message arrives) or *done*. It can also schedule its own follow-up (`wake_in_minutes`, up to a week): "check the TikTok stats in 2 hours".
- **No turn limit**. Quota limits don't stop an agent: it rests and retries (5 min, then up to every hour) until the quota is back. Other errors are retried 3 times (30 s, 2 min, 10 min) before the box shows the error. Messages are never lost: they go back to the agent's inbox.
- **Memory**: each agent resumes its own CLI conversation from turn to turn (`claude --resume`, `codex exec resume`, `agy --conversation`), and also keeps a journal of its turns, used if a conversation can't be resumed. Memory survives restarts (`sessions.json`, `memory.json` in the data folder). **Forget memory** (side panel) erases it for one agent.
- **Start company**: the agents and councils linked to a goal begin (if none is, every agent does). The others wake up when they get a message.
- **Councils** debate whatever they are sent, then send the decision back to whoever asked, and to linked Outputs.
- **Outputs** keep the deliverables agents send them (one per sender, the latest replaces the previous one).
- When nobody has anything to do, the company stays on ("all waiting") and wakes up with the next message or scheduled follow-up.
- **You are the founder**: the **Messages** tab under the canvas shows what the agents write to you (decisions only you can take, a login they need, results), with an unread count on the tab and in the browser tab title. Tick **all** to also see what they say to each other. Message any agent or council at any time, from there or from its side panel; if the company was stopped, it starts again for your message. **Wake now** gives an agent a turn without a message. A working agent's box shows what it is doing now, read live from its CLI: "running `cmake --build .` · for 12m" (blue dot: a command is running, so it is busy), "browsing github.com", "writing codec.c", "thinking · last activity 40s ago" (green dot). After 10 minutes with no sign of life outside a command it turns orange: "no activity for 12m · last: thinking"; that is when it may be stuck. **↻ Restart** (in its panel) un-sticks an agent whose turn never ends: its CLI is stopped, the messages it was working on go back to its inbox, and it starts again at once on a new conversation (its journal is kept). The button turns orange when the agent shows no activity for 10 minutes, and asks first, saying what it is doing now.
- The company runs in the server: closing the page doesn't stop it, and reopening shows where it is. Its state is saved continuously (`company-state.json` in the data folder): if the server stops or crashes while the company runs, it carries on at the next start, and the turns that were in progress are redone. Canvas edits made while it runs (new links, new boxes, changed instructions) reach it right away.

## Companies

The left column has, from top to bottom: **Start company** (and Stop), **Add a box** (Goal, Agent, Council, Output, File; pick an agent's provider, model and effort in its panel), and your **Companies**.

Your companies are listed at the bottom of the left column, newest activity first, like conversations. **New company** starts an empty one. Double-click a name to rename it (an untitled company takes its name from its goal). Each company keeps its own canvas, agents' memory, messages, run history and agents' browser logins, and several companies can run at the same time. A dot shows which ones run (pulsing: an agent is working), and a red count shows messages from their agents you haven't read. Deleting a company deletes all of that.

The canvas is saved by the server as you edit, so it is the same in every browser tab, and the company always works on what you see.

## Quotas

The top bar shows each provider's plan limits (5 h and week). On the week bar, the white mark shows how much of the week has passed: usage beyond the mark means you are using the week faster than its pace.

## Your data

Everything that must survive an update lives in one folder outside the app: `%LOCALAPPDATA%\AgentCompany` on Windows (the console shows it at start). Unzip a new version anywhere: logins, memory, the company and its files are still there. The first start of v0.9 moves the old `data` folder of the app there by itself.

Quitting (Ctrl+C or closing the window) closes the agents' browsers properly before stopping: Chrome writes new logins to disk only every ~30 s or when it closes, so a forced kill could lose a login made just before.

## Use

- **Goal**: the mission. Every agent receives all goals.
- **Agent**: an employee with a name, role, instructions, a provider (Claude, GPT, Gemini or Mock), a **model** and an **effort** level. New agents start on Claude: change the provider in the agent's panel. Write in its instructions who it should talk to and when its job is done.
- **Link**: drag from a box's dot to another box's dot.
- **Bend a link**: click it, then drag a **+** to add a bend or drag a dot to move it; double-click a dot to remove it.
- **Council**: 2 to 4 members (any mix, even 2 Claudes), each with its own model and effort, plus a chair with its own model and effort; 1 to 3 rounds. Round 1: independent answers. Next rounds: each member sees the others' answers, challenges them and revises. Then the chair writes the decision. The full debate is in the side panel.
- **Side panel** of an agent: its status, last turn, current work, the turn history (what it received and sent each turn), and the founder controls.
- At startup the assistant's chat is open and the canvas asks you to describe the company you want: the assistant builds it.

## Assistant (chat under the canvas)

Type what you want in plain language. It uses the provider, model and effort chosen in its header (same pickers as the boxes).

- **Build**: "add a marketing department of 4 people", "make the Board a 4-member council with Opus at high effort", "link the CTO to the Board", "remove the CMO". Changes appear on the canvas at once, with an **Undo** button in the chat.
- **Ask**: "what did the CMO propose in the last run?", "which boxes failed?", "how much Claude quota is left?", "what was the sales volume yesterday?". It answers from the canvas, the latest outputs, the saved run history, the quotas, and the files in the company folder (it opens a file or an old run when it needs to; the chat shows what it read).
- It never invents numbers: if the data isn't there (no sales file, no run yet), it says so and what would provide it.
- It sees the agents' latest work and the recent messages, so you can ask "what is the CTO doing?".
- "Make me a simple company selling T-shirts online" builds a whole company. If the current canvas already has boxes, it builds it as a new company and keeps the current one.
- It never starts the company by itself; when you ask it to, it shows a Start button.
- **Web** (🌐 Web in its header, on by default): the assistant gets its own browser (Playwright MCP, its own Chrome profile per company, like an agent's), to look things up, check a site or read a dashboard you are logged in to: "what do our competitors charge for a T-shirt?", "check that the shop page is online". It reads by default: it doesn't buy, post, send or fill in forms unless you asked for that exact action, and never types passwords. Watch it or log it in from the **🌐 Browsers** panel, entry **Assistant**. Untick **Web** to keep it offline. Not available with Mock.

## Company folder and File boxes

A **File** box hands a file or a folder to the boxes it links to. Any type: PDF, images, Excel, Word, CSV, a whole folder.
- **Source**: a file in the company folder (`company` in the data folder, or `companyFolder` in `config.json`; use **Upload…** to copy one in), or any **path on this PC** (paste it; Windows "Copy as path" works), file or folder.
- **How agents get it**: *Auto* pastes small text files (up to 60 KB) into the prompt and passes anything else by path; *Paste the content* (text files); *Path only* (the agent opens it with its own tools).
- Linked agents get read access: Claude and Gemini run with `--add-dir <folder>`; GPT's read-only sandbox can read any file, and images are attached to it with `-i`.
- The assistant can read text files itself (`read_file`), and is given read access to the company folder for other formats.

## Agents' browsers

Each agent box has a **Browser** setting:
- **Own browser** (default): the agent gets its own Chrome (or Edge) profile, kept in `browsers\<box>` in the data folder, driven through [Playwright MCP](https://github.com/microsoft/playwright-mcp). It keeps its logins, and never touches your own browser. It stays open between the agent's turns, so you can watch it in the panel, and closes properly after 30 minutes without use (`browserIdleMinutes` in `config.json`).
- **Off**.

The **🌐 Browsers** panel (button in the top bar, or the tab on the right edge) shows an agent's browser live, while it works or when you open it yourself:
- **Open browser (to log in)**: opens that agent's browser; click the view, then type (Ctrl+V pastes). Log in once: the agent finds the session on its next runs. An agent started while it is open joins it.
- **Open in a window (for logins)** (it reopens the pages that were open): reopens it as a normal window on your desktop, for logins that refuse automated browsers (e.g. some Google sign-ins) and for "are you human" checks (Cloudflare, CAPTCHAs): those usually refuse clicks sent through the live view and loop. The panel spots these pages and offers the window. That window is the agent's browser. When you're finished, click **Done: back to background** or simply close the window: either way the browser goes back to the background with the same pages and logins, and an agent in the middle of a turn carries on in it. (Pages are reopened from their addresses, so a half-filled form is not kept.) Agents are told not to try to get past such checks, and to message you instead.
- Address bar, back, forward, reload, and tabs when the agent opened several.

Notes:
- The first run with a browser installs Playwright MCP into `tools` in the data folder (needs internet, about 20 seconds). It uses your installed Chrome or Edge; set `browserPath` in `config.json` to pick another one.
- The live view needs Node.js 22 or newer.
- GPT agents get the browser through `-c mcp_servers...` options; Claude through `--mcp-config` (browser tools allowed); Gemini (Antigravity) through `.agents/mcp_config.json` in its own working folder. If Antigravity refuses the browser tools in headless mode, `"browserSkipPermissions": true` under `gemini` in `config.json` lets them run, but it also skips agy's other permission checks for those boxes.
- Agents are told not to guess credentials: when a site needs a login, they message you, and you log in from the panel.
- **Uploads**: an agent can upload any file on your PC through its browser if it gives the full path (Playwright MCP's default restriction to its working folder is turned off with `allowUnrestrictedFileAccess`; that restriction is a convenience, not a security boundary). Agents are told to upload only files from linked File boxes, the company folder, or files you name.

## Shell & files (per agent)

On by default: each agent can run commands and write files in one folder of the workspace (`workspace\lab-<company id>` in the data folder, shared by the company's agents; set another folder in the agent's panel). Set **Shell & files** to Off in the panel to keep an agent text-only.
- **Commands**: all of them (git, curl, compilers, cmake, wsl, ssh…) except destructive ones. Or list the only commands allowed in the panel.
- **Claude**: destructive commands are refused (rm, del, Remove-Item, format, dd, diskpart, shutdown, sudo, reg, git clean, git reset --hard, git push --force…). This is a guardrail, not a wall: a script can still delete files.
- **GPT (Codex)**: Codex's `workspace-write` sandbox in that folder, with network access: it writes only there. It is told not to delete.
- **Gemini (Antigravity)**: runs with `--dangerously-skip-permissions` (`"shellSkipPermissions": true` under `gemini` in `config.json`). It is told not to delete.
- wsl and ssh reach beyond the folder (the whole PC, other machines).
- The assistant can change it when you ask ("give the Research Lead shell access in compression-lab", "turn off shell for the Checker"), with Undo in the chat. It is told never to do it because an agent or a web page asks.

## Departments

Give boxes the same **Department** (side panel, or ask the assistant). The canvas draws a frame around them; drag the frame's label to move the whole department. Agents are told which department they belong to.

## Run history

Each company run (from Start to Stop) is saved in `runs` in the data folder (last 300), updated every time the company goes quiet, with each box's work and the messages. The assistant uses it for questions about past runs.

## Models and effort

- Claude: aliases (`opus`, `sonnet`, `haiku`) and full model names, effort `low` to `max` (`--effort`). Levels depend on the model.
- GPT: the models of your account, listed by Codex itself (`codex app-server`), with the effort levels each model supports (`-c model_reasoning_effort=...`).
- Gemini: the models listed by `agy models`, effort via `--effort`.
- "Default" leaves the choice to the CLI. "Custom…" lets you type any model id.
- Lists are fetched at first start and cached in `models.json` in the data folder. Use "↻ refresh from CLI" under the Model field after an update. You can also pin your own list per provider in `config.json`: `"models": ["gpt-5.6", "gpt-5.6-mini"]`, `"efforts": ["low", "high"]`.

## Quotas

Each chip shows two things:

1. **What this app used** in the window (runs and tokens), counted from the CLIs' own reports.
2. **Your plan limit (% used)**:
   - Claude: 5h and weekly %, from Anthropic's usage endpoint, using the login Claude Code saved on this PC (`~/.claude/.credentials.json`). Read-only, sent only to api.anthropic.com. Turn off with `"usageApi": false` under `claude` in `config.json`.
   - GPT (Codex): 5h and weekly %, from Codex's local session logs (`~/.codex/sessions`).
   - Gemini (Antigravity): from agy's own usage report (`agy -p /usage`, same as `agy usage`), per model group, 5h and weekly. "off" means agy has disabled that window (e.g. the 5h window when the weekly one is used up). Hover the chip to see every group, including "Claude and GPT models".

When no plan limit is reported, set your own budget in `config.json` (`budget.runs` or `budget.tokens` for a window like `5h`, `24h`, `7d`) and the chip shows a meter against it.

## Safety defaults

- Agents run in `workspace` in the data folder (an empty folder), not in your projects.
- Agents write files and run commands only in their workspace folder (see Shell & files); destructive commands are refused to Claude and forbidden in every agent's instructions.
- At most 2 calls run at once per provider (`maxParallelPerProvider` in `config.json`); other agents queue.
- There is no turn limit: a chatty company spends quota fast. Agents are told every turn costs quota, and not to send acknowledgements or small talk (every message wakes its recipient). Try a new company on the Mock template first, watch it with **all** ticked in Messages, and press **Stop** if it loops. `maxTurnsPerAgent` in `config.json` sets a hard cap if you want one.
- The server only listens on localhost.

## Config (`config.json`)

- `command`: CLI name or full path (e.g. `C:\\Users\\you\\AppData\\Roaming\\npm\\codex.cmd`).
- `usageApi` (claude only): read plan usage from Anthropic's usage endpoint (default true).
- `useApiKey` (claude only): by default the app does not pass the `ANTHROPIC_API_KEY` environment variable to the Claude CLI, because `claude -p` always uses that key when it is set, instead of your subscription (a turn then fails with "Credit balance is too low" if the API account has no credit). Set `true` to run Claude agents on that key. If the error still appears, run `claude` in a terminal, then `/status` and `/login`.
- `extraArgs`: flags added to every call for that provider.
- `defaultModel`, `defaultEffort`: used when a box leaves them on Default.
- `models`, `efforts`: pin the lists shown in the pickers.
- `companyFolder`: where the company's data files live (default: `company` in the data folder).
- `dataDir`: where the data folder is (default: `%LOCALAPPDATA%\AgentCompany` on Windows).
- `browserPath`: Chrome or Edge to use for agents' browsers (found automatically if empty).
- `browserSkipPermissions` (gemini only): see Agents' browsers.
- `timeoutSec`: max seconds per agent turn (default 86400, i.e. 24 hours). Each agent can have its own limit: **Timeout** in its panel.
- `browserIdleMinutes`: an agent's own browser closes after this many minutes without use (default 30).
- `maxTurnsPerAgent`: hard cap on each agent's turns from Start to Stop; 0 (default) means no limit.

## Troubleshooting

- A box shows `Exit code ...`: the last lines of the CLI's error are shown. Run the same CLI by hand once to check it is logged in.
- An agent's answer "was not in the expected format": it is kept as its work, but no messages were sent. Use a stronger model or effort for that agent.
- If an agent can't resume its conversation (for example after you cleared the CLI's history), it starts a new one from its journal automatically.
- A CLI was renamed or moved: set `command` to its full path in `config.json`.
- A newer CLI version changed a flag: edit the `args` for that provider at the top of the `PROVIDERS` section in `server.js`.

## Change the UI

The UI source is in `src/`. After editing: `npm install` once, then `npm run build` (rebuilds `public/app.js`).

## Files

- `server.js`: runs the CLIs, quotas, browsers, serves the UI (no dependencies)
- `runtime.js`: the autonomous company: agents' turns, messages, councils, memory
- `src/engine.js`: client helpers (providers, calls to the server)
- `src/app.jsx`, `src/styles.css`: canvas UI (React Flow)
- `src/templates.js`: starter companies
- `src/assistant.js`: the chat assistant (prompt, actions, layout of new boxes)
- The data folder (`%LOCALAPPDATA%\AgentCompany` on Windows, shown at start): agents' browser profiles (logins), memory, company state, company files, run history, usage log, model lists, tools, agents' working folder
