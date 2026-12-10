#!/usr/bin/env node
// tau — a minimal routed-context agent harness.
//
// A cheap system-1 router (one parallel YES/NO decision per candidate) selects
// which skills, plugins, MCP servers, and memories reach the main model's
// prompt. Excluded items stay out of context but remain reachable through the
// tool_search fallback. The harness owns tool execution; the model only emits
// JSON actions.
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export function createTools(workspace) {
  function workspacePath(input = '.') {
    const resolved = path.resolve(workspace, input);
    if (resolved !== workspace && !resolved.startsWith(workspace + path.sep)) {
      throw new Error(`path escapes harness workspace: ${input}`);
    }
    return resolved;
  }

  return {
    'calculator.evaluate': {
      description: 'Evaluate an arithmetic expression exactly. Supports numbers, parentheses, +, -, *, /, %.',
      schema: {
        type: 'object',
        properties: { expression: { type: 'string' } },
        required: ['expression'],
      },
      async run({ expression }) {
        if (typeof expression !== 'string' || !/^[0-9+\-*/%().\s]+$/.test(expression)) {
          throw new Error('expression contains unsupported characters');
        }
        const value = Function(`"use strict"; return (${expression})`)();
        if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('expression did not produce a finite number');
        return { expression, value };
      },
    },
    'files.read': {
      description: 'Read a UTF-8 file inside the harness workspace.',
      schema: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
      },
      async run({ path: filePath }) {
        const content = await fs.readFile(workspacePath(filePath), 'utf8');
        return { path: filePath, content };
      },
    },
    'files.write': {
      description: 'Write a UTF-8 file inside the harness workspace, replacing it if it exists.',
      schema: {
        type: 'object',
        properties: { path: { type: 'string' }, content: { type: 'string' } },
        required: ['path', 'content'],
      },
      async run({ path: filePath, content }) {
        const target = workspacePath(filePath);
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(target, String(content), 'utf8');
        return { path: filePath, bytes: Buffer.byteLength(String(content)) };
      },
    },
    'files.list': {
      description: 'List files in a directory inside the harness workspace.',
      schema: {
        type: 'object',
        properties: { path: { type: 'string', default: '.' } },
      },
      async run({ path: dir = '.' }) {
        const entries = await fs.readdir(workspacePath(dir), { withFileTypes: true });
        return { path: dir, entries: entries.map((entry) => `${entry.isDirectory() ? 'dir' : 'file'}:${entry.name}`) };
      },
    },
    'git.status': {
      description: 'Show short git status for the harness workspace. Read-only.',
      schema: { type: 'object', properties: {} },
      async run() {
        try {
          const { stdout } = await execFileAsync('git', ['status', '--short'], { cwd: workspace });
          return { status: stdout.trim() || 'clean' };
        } catch (error) {
          return { status: `not a git repository: ${error.message}` };
        }
      },
    },
    'clock.now': {
      description: 'Get the current date and time from the local clock connector.',
      schema: { type: 'object', properties: {} },
      async run() {
        return { iso: new Date().toISOString() };
      },
    },
  };
}

export const defaultCatalog = [
  {
    id: 'memory.user-style',
    kind: 'memory',
    short: 'Relevant user preference: concise, direct final answers without filler.',
    body: 'Relevant memory: the user prefers concise, direct answers without filler.',
    tools: [],
  },
  {
    id: 'skill.arithmetic',
    kind: 'skill',
    short: 'Accurate arithmetic, multiplication, division, addition, subtraction, and numeric expression evaluation.',
    body: 'Arithmetic skill: for any non-trivial arithmetic, call calculator.evaluate instead of calculating mentally. Use the numeric result in the final answer.',
    tools: ['calculator.evaluate'],
  },
  {
    id: 'skill.local-files',
    kind: 'skill',
    short: 'Read, write, and list local files inside the harness workspace.',
    body: 'Local file skill: use files.read, files.write, or files.list for file operations. Perform one file operation at a time and inspect the tool result before deciding the next step.',
    tools: ['files.read', 'files.write', 'files.list'],
  },
  {
    id: 'skill.git-readonly',
    kind: 'skill',
    short: 'Inspect the repository with read-only git status.',
    body: 'Git skill: use git.status when the user asks about repository state. Do not mutate git state.',
    tools: ['git.status'],
  },
  {
    id: 'mcp.clock',
    kind: 'MCP server',
    short: 'Clock connector for current date and time lookups.',
    body: 'Clock MCP-like connector: use clock.now when the current date or time is needed.',
    tools: ['clock.now'],
  },
];

export function stableCorePrompt() {
  return `You are tau, a minimal harness-mediated assistant.

Stable rules:
- The harness, not the model, owns tool execution.
- You do not have direct access to tools. Request one tool at a time using JSON.
- Use only tools listed in the routed section.
- If the next required tool is not loaded, request tool_search.
- If the user explicitly asks to use a tool, never answer without using one.
- After a tool result is provided, continue the task.
- For multi-step requests, choose the earliest required action that lacks a successful tool output.
- Return final only after every requested action, side effect, and verification has a successful tool output.
- If the available tool output already satisfies the complete user request, return final immediately.
- Never repeat a tool call with the same tool and arguments; use the existing output.
- Output exactly one minified JSON object and nothing else.

Valid outputs:
{"type":"tool_call","tool":"tool.name","arguments":{}}
{"type":"tool_search","query":"what capability is needed"}
{"type":"final","content":"short final answer"}`;
}

function formatConversationHistory(history) {
  if (!history.length) return 'No prior conversation.';
  return history.map((entry) => `${entry.role}: ${entry.content}`).join('\n');
}

function usageZero() {
  return { input: 0, output: 0, total: 0, cost: 0 };
}

function addUsage(total, usage) {
  total.input += usage.input ?? 0;
  total.output += usage.output ?? 0;
  total.total += usage.total ?? 0;
  total.cost += usage.cost ?? 0;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Default transport: OpenRouter chat completions. Any function with the same
// shape works: async (messages, label) => { text, usage: { input, output, total, cost } }.
export function createOpenRouterTransport({ apiKey, model, retries = 3 } = {}) {
  const key = apiKey ?? process.env.OPENROUTER_API_KEY;
  const modelName = (model ?? 'openrouter/deepseek/deepseek-v4.1-flash-1017').replace(/^openrouter\//, '');

  async function call(messages, label, attempt = 0) {
    const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${key}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: modelName,
        temperature: 0,
        usage: { include: true },
        messages,
      }),
    });
    if ([429, 500, 502, 503].includes(response.status) && attempt < retries) {
      await sleep(800 * (attempt + 1));
      return call(messages, label, attempt + 1);
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(`${label}: OpenRouter error ${response.status}: ${data.error?.message ?? JSON.stringify(data)}`);
    }
    return {
      text: data.choices?.[0]?.message?.content ?? '',
      usage: {
        input: data.usage?.prompt_tokens ?? 0,
        output: data.usage?.completion_tokens ?? 0,
        total: data.usage?.total_tokens ?? 0,
        cost: data.usage?.cost ?? 0,
      },
    };
  }

  return call;
}

function jsonSchema(tools, toolName) {
  const tool = tools[toolName];
  return {
    name: toolName,
    description: tool.description,
    input_schema: tool.schema,
  };
}

export function buildRoutedSection(tools, items) {
  if (items.length === 0) return 'No routed items are loaded.';
  const sections = [];
  for (const item of items) {
    sections.push(`## ${item.id} (${item.kind})\n${item.body}`);
    for (const toolName of item.tools) {
      sections.push(`Tool schema:\n${JSON.stringify(jsonSchema(tools, toolName), null, 2)}`);
    }
  }
  return sections.join('\n\n');
}

function assemblePrompt(tools, userMessage, loadedItems, toolOutputs, harnessNotes, history) {
  const routed = buildRoutedSection(tools, loadedItems);
  const outputText = toolOutputs.length === 0
    ? 'No tool outputs yet.'
    : toolOutputs.map((entry, index) => `${index + 1}. ${entry.tool}\n${JSON.stringify(entry.result, null, 2)}`).join('\n\n');
  return `${stableCorePrompt()}

ROUTED SECTION
${routed}

CONVERSATION HISTORY
${formatConversationHistory(history)}

CURRENT USER MESSAGE
${userMessage}

TOOL OUTPUTS ALREADY PRODUCED
${outputText}

HARNESS VALIDATION NOTES
${harnessNotes.length ? harnessNotes.map((note, index) => `${index + 1}. ${note}`).join('\n') : 'None.'}

NEXT DECISION
Compare the user message with the completed tool outputs, then choose the next unfinished action or final.`;
}

function parseModelAction(text) {
  let trimmed = text.trim();
  if (trimmed.startsWith('```')) {
    trimmed = trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  }
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) {
    return { type: 'final', content: trimmed, malformed: true };
  }
  try {
    return JSON.parse(trimmed.slice(start, end + 1));
  } catch {
    return { type: 'final', content: trimmed, malformed: true };
  }
}

function loadedToolNames(items) {
  return new Set(items.flatMap((item) => item.tools));
}

function searchCatalog(catalog, query, alreadyLoaded) {
  const normalized = query.toLowerCase();
  const terms = normalized.split(/[^a-z0-9_.-]+/).filter((term) => term.length >= 3);
  const scored = catalog
    .filter((item) => !alreadyLoaded.has(item.id))
    .map((item) => {
      const haystack = `${item.id} ${item.kind} ${item.short} ${item.body} ${item.tools.join(' ')}`.toLowerCase();
      let score = haystack.includes(normalized) ? 4 : 0;
      for (const term of terms) if (haystack.includes(term)) score += 1;
      if (item.tools.some((toolName) => normalized.includes(toolName.toLowerCase()))) score += 6;
      return { item, score };
    })
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score);
  if (scored.length === 0 || scored[0].score < 2) return [];
  return scored.filter(({ score }) => score === scored[0].score).slice(0, 2).map(({ item }) => item);
}

function fallbackForTool(catalog, toolName, alreadyLoaded) {
  const exact = catalog.filter((item) => !alreadyLoaded.has(item.id) && item.tools.includes(toolName));
  if (exact.length > 0) return exact;
  return searchCatalog(catalog, toolName, alreadyLoaded);
}

function emit(config, trace, event) {
  trace.events.push(event);
  config.onEvent?.(event);
}

async function route(config, context, candidates, passName, trace) {
  const started = Date.now();
  const decisions = await Promise.all(candidates.map(async (item) => {
    const prompt = [
      'You are the router for prompt sections in an agent harness.',
      'You are routing prompt sections, not deciding whether a model could answer unaided.',
      'Choose YES only when the candidate is directly useful for the user request or required dependent work.',
      'Speculative, incidental, or unrelated sections must be NO.',
      'YES means inject this section before answering; NO means omit it.',
      'Answer exactly YES or NO. No punctuation. No explanation.',
      '',
      `Candidate id: ${item.id}`,
      `Candidate kind: ${item.kind}`,
      `Candidate short description: ${item.short}`,
      '',
      `User/context:\n${context}`,
    ].join('\n');
    const result = await config.transport([{ role: 'user', content: prompt }], `router:${item.id}`);
    const answer = result.text.trim().toUpperCase();
    const yes = answer.startsWith('YES');
    return {
      id: item.id,
      kind: item.kind,
      answer: result.text.trim(),
      probability: yes ? 1 : 0,
      selected: yes,
      usage: result.usage,
    };
  }));
  const elapsedMs = Date.now() - started;
  for (const decision of decisions) {
    decision.selected = decision.probability >= config.threshold;
  }
  emit(config, trace, {
    type: 'route',
    pass: passName,
    elapsedMs,
    decisions: decisions.map(({ usage: _usage, ...decision }) => decision),
  });
  for (const decision of decisions) addUsage(trace.usage, decision.usage);
  return decisions;
}

async function runMainCompletion(config, prompt) {
  const stable = stableCorePrompt();
  const variable = prompt.startsWith(stable)
    ? prompt.slice(stable.length).trimStart()
    : prompt;
  return config.transport([
    { role: 'system', content: stable },
    { role: 'user', content: variable },
  ], 'main');
}

export async function runHarness(userMessage, options = {}) {
  const workspace = options.workspace ?? process.cwd();
  const config = {
    onEvent: options.onEvent,
    transport: options.transport ?? createOpenRouterTransport({ model: options.model }),
    model: options.model ?? process.env.TAU_MODEL ?? 'openrouter/deepseek/deepseek-v4.1-flash-1017',
    threshold: options.threshold ?? Number(process.env.TAU_THRESHOLD ?? '0.5'),
    maxSteps: options.maxSteps ?? Number(process.env.TAU_MAX_STEPS ?? '6'),
  };
  const catalog = options.catalog ?? defaultCatalog;
  const tools = options.tools ?? createTools(workspace);
  const { history = [], mode = 'routed', writeTrace = true } = options;

  const trace = {
    userMessage,
    mode,
    model: config.model,
    threshold: config.threshold,
    events: [],
    usage: usageZero(),
  };
  const loaded = new Set();
  const routeContext = `${formatConversationHistory(history)}\n\nCurrent user message:\n${userMessage}`;
  if (mode === 'all-loaded') {
    for (const item of catalog) loaded.add(item.id);
    emit(config, trace, { type: 'all-loaded', count: catalog.length, loaded: [...loaded] });
  } else {
    const initialDecisions = await route(config, routeContext, catalog, 'initial', trace);
    for (const decision of initialDecisions) {
      if (decision.selected) loaded.add(decision.id);
    }
  }

  const findItem = (id) => catalog.find((item) => item.id === id);
  const toolOutputs = [];
  const harnessNotes = [];
  const executedCalls = new Set();
  let final = null;
  let malformed = false;

  for (let step = 1; step <= config.maxSteps; step += 1) {
    const loadedItems = [...loaded].map(findItem).filter(Boolean);
    const prompt = assemblePrompt(tools, userMessage, loadedItems, toolOutputs, harnessNotes, history);
    emit(config, trace, {
      type: 'assembled-prompt',
      step,
      chars: prompt.length,
      stableCoreChars: stableCorePrompt().length,
      routedChars: buildRoutedSection(tools, loadedItems).length,
      loaded: [...loaded],
      prompt,
    });

    const completion = await runMainCompletion(config, prompt);
    addUsage(trace.usage, completion.usage);
    const action = parseModelAction(completion.text);
    malformed = malformed || Boolean(action.malformed);
    emit(config, trace, { type: 'model-output', step, raw: completion.text, action, usage: completion.usage });

    if (action.type === 'final') {
      if (/\btool\b/i.test(userMessage) && toolOutputs.length === 0) {
        const note = 'Final rejected: the user explicitly asked to use a tool, but no tool output exists. Request tool_search or a loaded tool instead of answering directly.';
        harnessNotes.push(note);
        emit(config, trace, { type: 'validation-rejection', step, reason: note, attemptedFinal: action.content ?? '' });
        continue;
      }
      final = action.content ?? '';
      break;
    }

    if (action.type === 'tool_search') {
      const matches = searchCatalog(catalog, String(action.query ?? ''), loaded);
      for (const item of matches) loaded.add(item.id);
      emit(config, trace, {
        type: 'tool-search-fallback',
        step,
        query: action.query,
        loadedNow: matches.map((item) => item.id),
      });
      continue;
    }

    if (action.type === 'tool_call') {
      const toolName = String(action.tool ?? '');
      const available = loadedToolNames(loadedItems);
      if (!available.has(toolName)) {
        const matches = fallbackForTool(catalog, toolName, loaded);
        for (const item of matches) loaded.add(item.id);
        emit(config, trace, {
          type: 'tool-search-fallback',
          step,
          requestedTool: toolName,
          loadedNow: matches.map((item) => item.id),
        });
        continue;
      }

      const callKey = `${toolName}:${JSON.stringify(action.arguments ?? {})}`;
      let result;
      if (executedCalls.has(callKey)) {
        result = { error: 'duplicate tool call rejected by harness; use the existing tool output above' };
        emit(config, trace, { type: 'duplicate-tool-call-rejected', step, tool: toolName, arguments: action.arguments ?? {} });
      } else {
        executedCalls.add(callKey);
        try {
          result = await tools[toolName].run(action.arguments ?? {});
        } catch (error) {
          result = { error: error.message };
        }
      }
      toolOutputs.push({ tool: toolName, result });
      emit(config, trace, { type: 'tool-result', step, tool: toolName, result });

      const unloaded = catalog.filter((item) => !loaded.has(item.id));
      if (mode !== 'all-loaded' && unloaded.length > 0) {
        const rerouteContext = `${routeContext}\n\nTool outputs so far:\n${JSON.stringify(toolOutputs, null, 2)}`;
        const rerouteDecisions = await route(config, rerouteContext, unloaded, `after-tool-${step}`, trace);
        const newlyLoaded = [];
        for (const decision of rerouteDecisions) {
          if (decision.selected) {
            loaded.add(decision.id);
            newlyLoaded.push(decision.id);
          }
        }
        emit(config, trace, { type: 'reroute-applied', step, newlyLoaded });
      }
      continue;
    }

    final = completion.text.trim();
    break;
  }

  if (final === null) final = 'Stopped: maximum harness steps reached.';
  trace.final = final;
  trace.malformed = malformed;
  if (writeTrace) {
    await fs.writeFile(path.join(workspace, 'last-run.json'), JSON.stringify(trace, null, 2));
  }

  return trace;
}

export function printTrace(trace) {
  console.log(`model: ${trace.model}`);
  console.log(`mode: ${trace.mode}`);
  console.log(`threshold: ${trace.threshold}`);
  for (const event of trace.events) {
    if (event.type === 'route') {
      console.log(`\nrouter ${event.pass} (${event.elapsedMs}ms)`);
      for (const decision of event.decisions) {
        console.log(`  ${decision.selected ? 'selected' : 'excluded'} ${decision.id}: ${decision.answer || '(empty)'} p=${decision.probability}`);
      }
    } else if (event.type === 'all-loaded') {
      console.log(`\nall-loaded mode: ${event.count} items injected, no routing`);
    } else if (event.type === 'assembled-prompt') {
      console.log(`\nassembled prompt step ${event.step}: ${event.chars} chars (stable ${event.stableCoreChars}, routed ${event.routedChars})`);
      console.log(`  loaded: ${event.loaded.length ? event.loaded.join(', ') : '(none)'}`);
    } else if (event.type === 'model-output') {
      const compact = JSON.stringify(event.action);
      console.log(`model action step ${event.step}: ${compact.length > 240 ? compact.slice(0, 237) + '...' : compact}`);
    } else if (event.type === 'tool-search-fallback') {
      console.log(`tool_search fallback: ${event.query ?? event.requestedTool} -> ${event.loadedNow.join(', ') || 'no matches'}`);
    } else if (event.type === 'validation-rejection') {
      console.log(`validation rejected final step ${event.step}: ${event.attemptedFinal}`);
    } else if (event.type === 'duplicate-tool-call-rejected') {
      console.log(`duplicate tool call rejected: ${event.tool}`);
    } else if (event.type === 'tool-result') {
      console.log(`tool result: ${event.tool} -> ${JSON.stringify(event.result)}`);
    } else if (event.type === 'reroute-applied') {
      console.log(`re-route loaded: ${event.newlyLoaded.join(', ') || '(nothing new)'}`);
    }
  }
  console.log(`\nfinal: ${trace.final}`);
  console.log(`usage: ${trace.usage.total} tokens (${trace.usage.input} in / ${trace.usage.output} out), cost $${trace.usage.cost.toFixed(6)}`);
  console.log('trace: last-run.json');
}

const isMain = process.argv[1] && path.resolve(realpathSync(process.argv[1])) === fileURLToPath(import.meta.url);

if (isMain) {
  const args = process.argv.slice(2);
  const mode = args.includes('--all-loaded') ? 'all-loaded' : 'routed';
  const userMessage = args.filter((arg) => !arg.startsWith('--')).join(' ').trim();
  if (!userMessage) {
    const { startTui } = await import('./tui.mjs');
    if (!process.stdin.isTTY) {
      console.error('usage: tau [--all-loaded] "your request"');
      process.exit(2);
    }
    startTui();
  } else {
    if (!process.env.OPENROUTER_API_KEY) {
      console.error('OPENROUTER_API_KEY is required for the default OpenRouter transport.');
      process.exit(2);
    }

    try {
      const trace = await runHarness(userMessage, { mode });
      printTrace(trace);
    } catch (error) {
      console.error(error.stack || error.message);
      process.exit(1);
    }
  }
}
