# tau

A minimal routed-context agent harness, in one dependency-free JavaScript file.

Instead of loading every skill, plugin, MCP server, and memory into every prompt, tau indexes short descriptions of each capability and asks a cheap system-1 router — one parallel YES/NO decision per candidate — which ones this turn actually needs. Only selected items are injected into the main model's prompt. Excluded items stay reachable through a `tool_search` fallback, and after each tool result the remaining candidates are re-routed against the new evidence.

```
user message
    │
    ▼
capability index ──► parallel router ──► selected ──► assembled prompt ──► main model
                          │                                (stable core     │ JSON action
                          └── excluded (not loaded)          + routed only)  ▼
                                      ▲                               harness-owned tools
                                      └──────── re-route ◄──────────────┘
```

## Why

Agent context explosion: a pi-style harness with many plugins and MCP servers pays for all of them in every prompt, whether or not the turn uses them. Routing cuts main-model tokens roughly 4× in our benchmarks. Because routing decisions run on a cheap flash-class model while the main model is expensive, this wins on cost as soon as the main model is ~2–3× pricier than the router — even though the router fanout is large in raw token count. The tradeoff is latency: router passes serialize around each main-model call.

## Install

```sh
git clone https://github.com/B-icy/tau.git
cd tau
npm install   # nothing to install — zero dependencies, npm just links the bin
```

Or install the CLI globally:

```sh
npm install -g github:B-icy/tau
tau
```

Plain `npm install` (without `-g`) does not put `tau` on your PATH — use `-g` for the command, or run it as `npx tau` inside a project that depends on it.

Requires Node.js ≥ 20. No dependencies.

## Test

```sh
npm test
```

The test suite runs fully offline against a scripted fake model transport — no API key needed.

## Run

```sh
tau                       # interactive TUI
```

On first run the TUI asks for an OpenRouter API key — the only credential it accepts — and stores it in `~/.config/tau/config.json` (mode 0600). `OPENROUTER_API_KEY` in the environment takes priority. The TUI is a single input box and a scrollback: no status bars, no extra text. `ctrl+c` or `ctrl+d` exits.

One-shot print mode:

```sh
export OPENROUTER_API_KEY=...
npm run demo          # arithmetic through the calculator tool
npm run demo:files    # multi-step: calculate → write file → read back
node tau.mjs "What time is it? Use the right connector."
node tau.mjs --all-loaded "..."   # pi-style: everything injected, no routing
```

Every run writes a full event trace to `last-run.json`: routing decisions, assembled prompts, model actions, tool results, and token usage.

## Use as a library

```js
import { runHarness } from 'tau';

const trace = await runHarness('What is 23847 * 19? Use the right tool.', {
  mode: 'routed',           // or 'all-loaded'
  history: [],              // prior [{role, content}] turns
  // transport: custom model transport (see below)
  // catalog: your own capability catalog
  // workspace: tool sandbox root (defaults to cwd)
});
console.log(trace.final, trace.usage);
```

### Custom catalog

```js
const catalog = [
  {
    id: 'mcp.github',
    kind: 'MCP server',
    short: 'GitHub connector for issues and pull requests.',
    body: 'GitHub connector: use github.list_issues for repository issues.',
    tools: ['github.list_issues'],
  },
];
```

`short` is what the router sees in the index; `body` plus tool schemas are what get injected when selected.

### Custom transport

Any function `async (messages, label) => ({ text, usage })` works — router and main model share it, so point the two at different models by inspecting `label` (`router:*` vs `main`):

```js
import { runHarness, createOpenRouterTransport } from 'tau';

const cheap = createOpenRouterTransport({ model: 'openrouter/deepseek/deepseek-v4.1-flash-1017' });
const smart = createOpenRouterTransport({ model: 'openrouter/deepseek/deepseek-v3.2' });
const transport = (messages, label) => (label === 'main' ? smart : cheap)(messages, label);

await runHarness('...', { transport });
```

This split is the intended production shape: expensive main model, cheap system-1 router.

## Custom skills, tools, and MCP servers

Create `tau.config.mjs` in your project directory (or `~/.config/tau/tau.config.mjs` for global use). The CLI and TUI load it automatically:

```js
export default {
  // plain skills and tools
  catalog: [
    {
      id: 'skill.deploy',
      kind: 'skill',           // 'skill', 'plugin', 'MCP server', or 'memory'
      short: 'Deploy helper.',  // what the router sees in the index
      body: 'Use deploy.run for deployments.',  // what gets injected when selected
      tools: ['deploy.run'],
    },
  ],
  tools: {
    'deploy.run': {
      description: 'Run a deployment.',
      schema: { type: 'object', properties: { env: { type: 'string' } }, required: ['env'] },
      async run({ env }) {
        return { deployed: env };
      },
    },
  },
  // real MCP servers over stdio
  mcpServers: {
    everything: {
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-everything'],
    },
  },
};
```

Popular servers that are tested working:

```js
mcpServers: {
  filesystem: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '.'] },
  fetch: { command: 'uvx', args: ['mcp-server-fetch'] },
  github: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'] },
  // github reads GITHUB_PERSONAL_ACCESS_TOKEN from the environment
}
```

MCP servers spawn lazily: tool listings are cached in `~/.config/tau/mcp-tools-cache.json`, so after the first run nothing spawns until a tool is actually invoked. Each tool becomes its own routable catalog entry (`mcp.<server>.<tool>`). A server that fails to start is skipped with a warning rather than killing the harness.

**Routing invariant:** nothing from your config — skills, tools, or MCP servers — ever enters the model's prompt directly. The router alone decides what gets injected, and the stable core system prompt is byte-identical across every call and conversation, so provider prompt caching keeps working. Entries appear in a deterministic order (built-ins, then config entries, then MCP servers) so unchanged prefixes stay unchanged.

## Environment

- `TAU_MODEL` — default model (default `openrouter/deepseek/deepseek-v4.1-flash-1017`)
- `TAU_THRESHOLD` — router selection threshold (default `0.5`)
- `TAU_MAX_STEPS` — max harness loop iterations per turn (default `6`)
- `TAU_ROUTER` — `batched` (default) or `parallel` for per-candidate YES/NO calls
- `TAU_REROUTE` — set to `1` to re-route remaining candidates after every tool result (off by default)
- `OPENROUTER_API_KEY` — required for the default transport

## Self-extension: web research and the MCP hub

Tau comes preinstalled with internet access and can extend itself at runtime:

- `web.search` / `web.fetch` — search the internet and read pages (no API key needed)
- `hub.install` — install any MCP server mid-conversation: the server's tools hot-register immediately and become usable in the same session via the router or `tool_search`, and persist to `~/.config/tau/installed-mcp.json` so they reload on every future start
- `skill.web-research` and `skill.mcp-hub` — built-in routed skills teaching the model the discovery → verify → install → use workflow, including the package names of popular servers

Everything still enters the model's context exclusively through the router — newly installed tools are no exception. Example, verified live:

```
tau "find an MCP server online for fetching web pages as markdown, install it, and use it to fetch example.com"
```

The model searched the web, read the server README on GitHub to confirm the exact package, ran `hub.install` with `uvx mcp-server-fetch`, loaded the fresh tool through `tool_search`, and fetched the page — one continuous run, no restart.

To remove an installed server, delete its entry in `~/.config/tau/installed-mcp.json` and the matching key in `~/.config/tau/mcp-tools-cache.json`.

## Architecture notes

Hard-won lessons, each verified by measurement:

1. **Route at tool granularity, not server granularity.** A server-level catalog entry injects every schema the server exposes when selected — the official github server carries ~26. Per-tool entries mean a selected capability costs exactly one schema.
2. **Batched comparative scoring beats independent binary decisions.** One router call scores all candidates together (JSON, 0-1), so overlapping candidates compete in the same context and redundant copies score lower. It also collapses N parallel calls into one.
3. **Sparse output and no hidden reasoning.** The router emits only scores at or above threshold. deepseek-flash is secretly a reasoning model — ~170 invisible reasoning tokens per call until `reasoning:{enabled:false}` — router decisions are classification, not reasoning.
4. **Re-routing after every tool result is waste.** Across all testing it never once loaded a new capability; the `tool_search` fallback is the correct recovery mechanism. Off by default, `TAU_REROUTE=1` re-enables.
5. **Truncate tool outputs.** Large MCP responses (github commit objects, fetched pages) otherwise compound into every subsequent prompt. Head+tail truncation at 4000 chars.

Measured on the same multi-step task in a workspace with filesystem+fetch+github MCP servers loaded (before → after all fixes):

| metric | before | after |
|---|---|---|
| tokens | 31,289 | 9,538 |
| cost | $0.0045 | $0.0011 |
| latency | 27.9s | 2-4s |
| main-call input | ~5,000/step | ~1,100/step |

## Known limitations

- Router input still scales linearly with catalog size; past ~100 candidates an embedding prefilter becomes necessary.
- Score quality depends on the router model following JSON-only instructions; unscored candidates count as zero.
- MCP tool listings are cached indefinitely; delete `~/.config/tau/mcp-tools-cache.json` after upgrading a server (or run once with `TAU_MCP_CACHE=0`).

## License

MIT
