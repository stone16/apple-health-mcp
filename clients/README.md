# Connect an AI client

Use your own Worker’s direct HTTPS URL ending in `/mcp`. The bearer credential
is the same `API_TOKEN` used for ingest. It grants access to reads and writes at
the Worker. Hiding a tool in a client limits what the client exposes, while the
credential retains its original scope. Choose which agent, model provider and
workspace may process your exported health rows, and keep the connection out
of shared configurations. Local MCP transport can still send tool results to
the model provider during a conversation.

## Credentials

For native local clients and the local bridge, inject `HEALTH_MCP_TOKEN` into
the process that starts the agent. Use a trusted secret manager launcher or
enter your own token in a hidden terminal prompt. This example uses Bash
with tracing disabled. Launch the chosen CLI from this shell.

```bash
set +x
read -r -s -p 'Worker API token: ' HEALTH_MCP_TOKEN
printf '\n'
export HEALTH_MCP_TOKEN
```

Enter only the token value. Config files and command lines contain variable
references or names. Desktop apps started elsewhere may have a different
environment. On HTTP 401, check that the process received the variable and
that it matches the configured Worker. Close the shell or unset the variable
after use. WorkBuddy and the optional ChatGPT Action use their own credential
forms as described below.

## Compatibility and evidence

CLI checks used synthetic data and isolated configs. No desktop or web UI,
model-driven health conversation or live Worker connection was exercised.

| Client | Verified surface | Setup |
| --- | --- | --- |
| Claude Code 2.1.345 | CLI connected over Streamable HTTP with a variable reference | [Claude Code](#claude-code) |
| Codex CLI 0.172.0 | Initialize and discover tools over Streamable HTTP | [Codex](#codex) |
| Cursor CLI 2026.11.22-e9042b2 | Tool discovery with a variable reference, approval command exercised | [Cursor](#cursor) |
| Orca | CLI config inspection, transport follows selected agent | [Orca](#orca) |
| Antigravity CLI 1.5.29 | Direct header reference returned 401. CLI registers the stdio entry and the bridge passed an independent HTTPS smoke test | [Antigravity](#antigravity) |
| WorkBuddy 4.23.0+ | Official connector token-form schema, app untested | [WorkBuddy](#workbuddy) |
| MiniMax Code | Official Streamable HTTP schema and env example, client untested | [MiniMax Code](#minimax-code) |
| ChatGPT web | Custom MCP incompatible with static Bearer. Private GPT Action candidate where editor and Bearer are available | [ChatGPT](#chatgpt) |

## Install the analysis Skill

Copy the entire [apple-health-analysis](../skills/apple-health-analysis/)
directory to your client's skill directory, including `references/`. For
Codex and Cursor, from this repository:

```sh
mkdir -p ~/.agents/skills
cp -R skills/apple-health-analysis ~/.agents/skills/
```

For Claude Code use `~/.claude/skills`. For Antigravity use the workspace's
`.agents/skills` or the CLI's `~/.gemini/config/skills`. Orca uses the agent's
skill directory. WorkBuddy uses the connector's `skills/` directory. For
MiniMax Code, use the product's Skill import if available or attach the
instructions and reference to your private task. ChatGPT's optional Action
has its own scope and can use the metrics reference as an instruction aid.
[Claude Code skills](https://code.claude.com/docs/en/skills)
· [Codex skills](https://developers.openai.com/codex/skills)
· [Cursor skills](https://cursor.com/docs/skills)
· [Antigravity skills](https://antigravity.google/docs/skills/)
· [WorkBuddy connector skills](https://open.workbuddy.cn/docs/connector)
· [MiniMax Code skills](https://code.minimax.io/docs/code/agents/skills)

## Claude Code

Use the root [mcp.json](../mcp.json) as the common `mcpServers` example. Its
entry uses **Claude Code's** Streamable HTTP syntax. The other clients need
the adapter-specific examples below. Merge the entry into a trusted
workspace's `.mcp.json` and approve it when prompted, or add it to your user
config with the following command. Change the example URL. Single quotes
preserve the variable reference for Claude Code to resolve.

```sh
claude mcp add-json --scope user apple-health '{"type":"http","url":"https://health.example.com/mcp","headers":{"Authorization":"Bearer ${HEALTH_MCP_TOKEN}"}}'
claude mcp list
```

[Claude Code MCP scopes, approval and environment expansion](https://code.claude.com/docs/en/mcp#environment-variable-expansion-in-mcp-json)

## Codex

Merge [codex.mcp.toml](codex.mcp.toml) into `~/.codex/config.toml` (or into a
trusted project's `.codex/config.toml`). The CLI can add the user entry:

```sh
codex mcp add apple-health --url https://health.example.com/mcp --bearer-token-env-var HEALTH_MCP_TOKEN
codex mcp list
```

In an active CLI session, use `/mcp` to inspect the server and tools.
[Codex MCP configuration and authentication](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)

## Cursor

Merge [cursor.mcp.json](cursor.mcp.json) into `~/.cursor/mcp.json` or the
trusted workspace's `.cursor/mcp.json`. Approve the entry with the environment
set, then list its tools.

```sh
cursor-agent mcp enable apple-health
cursor-agent mcp list-tools apple-health
```

Newer Cursor documentation may refer to Grok Build. Match the command and
config path to the installed surface.
[Cursor MCP configuration and interpolation](https://cursor.com/docs/mcp)

## Orca

Use the configuration for the agent actually selected in Orca, on the host
and with the profile that starts that agent. For example a Codex session reads
its active `config.toml`, which can live in an account-specific `CODEX_HOME`.
Inject the credential into that agent's launch environment and start a new
session. Use the agent's discovery command to check the connection. Orca's
`orca mcp list --json` lists Orca-managed entries. The behavior of environment
placeholders entered via **Settings → MCP servers** was untested.
[Orca MCP servers](https://orca.dev/docs/agents/mcp-servers)
· [Orca environment variables and secrets](https://orca.dev/docs/model/secrets-and-environment)

## Antigravity

The CLI's remote `headers` field sent an unresolved `${HEALTH_MCP_TOKEN}` in
the local test. Use a local stdio adapter and give it a single direct HTTPS
`/mcp` URL you approve. Install the tested proxy and SDK versions with uv, then
use absolute paths for Python, this checkout's launcher, and the installed
`mcp-proxy` (find the executable directory with `uv tool dir --bin`).

```sh
uv tool install --with 'mcp==1.30.0' 'mcp-proxy==0.15.2'
agy mcp add apple-health -- /absolute/path/to/python3 -I /absolute/path/to/apple-health-mcp/clients/antigravity/bridge.py /absolute/path/to/mcp-proxy https://health.example.com/mcp
agy mcp list
```

The CLI stores `command` and `args` in `~/.gemini/config/mcp_config.json`.
The workspace equivalent is `.agents/mcp_config.json`. The launcher validates
the endpoint and token format, passes the credential only as the bridge
process's `API_ACCESS_TOKEN`, leaves proxy variables out of that process, and
suppresses its diagnostics. The adapter verifies TLS. The pinned MCP SDK can
follow method-preserving redirects on the same HTTPS origin. It blocks redirects
to another origin or to HTTP. Use the exact Worker endpoint to avoid redirects.
The launcher starts no listening service. Only run a launcher and config you
have reviewed. If the host fails to pass the token into the stdio child, use a
verified native client above.

The bridge was exercised directly over local HTTPS with synthetic credentials.
Antigravity CLI registration is separate from in-session tool execution.
[Antigravity MCP configuration and CLI](https://antigravity.google/docs/mcp/)
· [mcp-proxy v0.15.2 upstream source and usage](https://github.com/sparfenyuk/mcp-proxy/tree/v0.15.2)
· [Upstream HTTP transport behavior](https://github.com/sparfenyuk/mcp-proxy/blob/v0.15.2/src/mcp_proxy/httpx_client.py)

## WorkBuddy

Use the official connector `auth_mode: "token"` form in WorkBuddy 4.23.0+.
The [connector source templates](workbuddy/) specify `streamableHttp`, a
password field for the token, and a text field for the user's direct HTTPS
`/mcp` URL. If packaging via your organization's approved WorkBuddy connector
channel, include the three JSON files, a package icon, and optionally the
`skills/apple-health-analysis/` directory. No market listing is required by this
repository or supplied here.

For an installed connector that presents this form, go to **专家·技能·连接器 →
连接器**, add the connector and verify the destination before choosing to trust
it. Enter your own URL and bare token in that form. WorkBuddy injects the
submitted values into `url` and `headers`. If your client only offers the
raw custom-MCP JSON editor without the connector credential form, use a native
client above. Shell environment expansion in WorkBuddy's personal MCP config
is unverified.
[WorkBuddy connector token form and packaging](https://open.workbuddy.cn/docs/connector)
· [WorkBuddy app connector entry and authorization](https://www.workbuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/Connector)

## MiniMax Code

Merge [minimax.mcp.json](minimax.mcp.json) into `~/.minimax/mcp.json`, or use
**Plugin management → MCP Servers → JSON** with the same template. It uses
the documented `streamable-http` type and `${HEALTH_MCP_TOKEN}` reference.
Start the app with the credential in its environment, then use the app's
connection test or the CLI with MiniMax Code running.

```sh
mcode mcp list --human
mcode mcp tools apple-health
```

[MiniMax Code MCP configuration, env example and CLI checks](https://code.minimax.io/docs/code/agents/mcp)

## ChatGPT

**Custom MCP on web.** The documented authentication choices are OAuth,
unauthenticated, or mixed. Static OAuth client credentials in this UI are
for OAuth client registration. The Worker requires a fixed Bearer for
discovery and tool calls. Keep authentication enabled.
[OpenAI custom MCP authentication](https://developers.openai.com/api/docs/guides/custom-mcp-server)
· [OpenAI plugin submission authentication requirements](https://developers.openai.com/plugins/deploy/submission#authentication-limitations)

**Optional private GPT Action.** OpenAI documents **API Key → Bearer** for
actions where the GPT editor is available. Workspace action domain rules may
restrict access. Custom GPT retirement affects some workspaces, and the
documentation lists applicable dates. This repository has verified the REST
endpoint with synthetic data, with the action editor and live action call
untested.
[OpenAI GPT Action authentication, workspace controls and retirement](https://help.openai.com/en/articles/9442513-configuring-actions-in-gpts)

1. Confirm you can keep the GPT private (**Only me** / **Invite-only** with
   only yourself). The Action runs with the configured credential wherever
   the GPT is accessible. Choose this path only if you want OpenAI to
   receive that credential and the returned rows, which can include notes and
   raw sleep text.
2. In the GPT editor enable a model that supports actions. Go to **Actions →
   Create new action** and paste [the OpenAPI template](chatgpt-action.openapi.json)
   after replacing `servers[0].url` with your own HTTPS origin, without
   `/mcp` or `/ingest`. Set **Authentication → API Key → Bearer** and enter
   your own bare token only in its encrypted credential field.
3. The schema exposes just `GET /api/latest.json`, with a 1–90 calendar-day
   window, and requests confirmation on each call. Keep sharing private and
   use an instance with synthetic rows to verify setup. If the editor,
   scheme, or private visibility is unavailable, use [local Codex](#codex)
   and its MCP setup.
   [OpenAI GPT sharing options](https://help.openai.com/en/articles/8798878-sharing-and-publishing-gpts)

## Repeat the local checks

Use a disposable checkout, isolated user config directories and a synthetic
bearer in a loopback run. Use the same synthetic value in the client env.

```sh
npm ci
npx wrangler d1 migrations apply DB --local
npx wrangler dev --ip 127.0.0.1 --port 18787 --var API_TOKEN:synthetic-loopback-smoke-token-not-a-secret-0001
```

Set the local client templates' URL to `http://127.0.0.1:18787/mcp` for
this smoke run only. Use `claude mcp list` and Cursor's approval and tool
list commands above. With the tested Codex version, `codex debug prompt-input
'Local MCP discovery smoke'` verifies discovery without invoking a model.
`npm test` covers direct read tool calls, invalid input, authentication and
Origin handling against local Worker/D1.
