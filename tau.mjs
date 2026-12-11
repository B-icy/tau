#!/usr/bin/env node
// tau — a minimal routed-context agent harness.
//
// A cheap system-1 router (one parallel YES/NO decision per candidate) selects
// which skills, plugins, MCP servers, and memories reach the main model's
// prompt. Excluded items stay out of context but remain reachable through the
// tool_search fallback. The harness owns tool execution; the model only emits
// JSON actions.
import fs from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { createTools, defaultCatalog } from './catalog.mjs';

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
        // Router decisions are classification, not reasoning: deepseek flash
        // otherwise burns ~170 hidden reasoning tokens per call.
        ...(label.startsWith('router') ? { reasoning: { enabled: false } } : {}),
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

function truncateResult(result, maxChars) {
  const serialized = JSON.stringify(result, null, 2);
  if (!maxChars || serialized.length <= maxChars) return serialized;
  const headChars = Math.floor(maxChars * 0.75);
  const tailChars = maxChars - headChars;
  const omitted = serialized.length - headChars - tailChars;
  return `${serialized.slice(0, headChars)}\n… [${omitted} chars truncated] …\n${serialized.slice(serialized.length - tailChars)}`;
}

function assemblePrompt(tools, userMessage, loadedItems, toolOutputs, harnessNotes, history, maxToolResultChars = 4000) {
  const routed = buildRoutedSection(tools, loadedItems);
  const outputText = toolOutputs.length === 0
    ? 'No tool outputs yet.'
    : toolOutputs.map((entry, index) => `${index + 1}. ${entry.tool}\n${truncateResult(entry.result, maxToolResultChars)}`).join('\n\n');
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

function extractFirstJsonObject(text) {
  const start = text.indexOf('{');
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const char = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

// Models sometimes emit several JSON objects with commentary in between.
// Only the first balanced object counts as the action; trailing text is ignored.
function parseModelAction(text) {
  let trimmed = text.trim();
  if (trimmed.startsWith('```')) {
    trimmed = trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  }
  const candidate = extractFirstJsonObject(trimmed);
  if (!candidate) {
    return { type: 'final', content: trimmed, malformed: true };
  }
  try {
    return JSON.parse(candidate);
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

async function routeBatched(config, context, candidates, passName, trace) {
  const started = Date.now();
  const listing = candidates
    .map((item) => `${item.id} | ${item.kind} | ${item.short}`)
    .join('\n');
  const prompt = [
    'You are the router for prompt sections in an agent harness.',
    'Score how directly useful each candidate section is for the user request or its required dependent work.',
    'You are routing prompt sections, not deciding whether a model could answer unaided.',
    'Score 0.8-1.0 only when the candidate is directly useful or required; 0.4-0.7 for plausibly relevant; 0-0.3 for speculative, incidental, overlapping-redundant, or unrelated sections.',
    'When several candidates overlap, prefer the most specific one and score redundant copies low.',
    `Answer with exactly one minified JSON object mapping candidate id to score, including ONLY candidates scoring ${config.threshold} or higher; omit everything below. If nothing qualifies, answer {}. No explanation.`,
    '',
    'Candidates (id | kind | description):',
    listing,
    '',
    `User/context:\n${context}`,
  ].join('\n');
  const result = await config.transport([{ role: 'user', content: prompt }], 'router:batched');
  let scores = {};
  try {
    const text = result.text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    scores = JSON.parse(text.slice(start, end + 1));
  } catch {
    scores = {};
  }
  const decisions = candidates.map((item) => {
    const raw = Number(scores[item.id]);
    const probability = Number.isFinite(raw) ? Math.max(0, Math.min(1, raw)) : 0;
    return {
      id: item.id,
      kind: item.kind,
      answer: String(scores[item.id] ?? 'unscored'),
      probability,
      selected: probability >= config.threshold,
      usage: { input: 0, output: 0, total: 0, cost: 0 },
    };
  });
  const elapsedMs = Date.now() - started;
  trace.events.push({
    type: 'route',
    pass: passName,
    batched: true,
    elapsedMs,
    decisions: decisions.map(({ usage: _usage, ...decision }) => decision),
  });
  addUsage(trace.usage, result.usage);
  return decisions;
}

async function routeParallel(config, context, candidates, passName, trace) {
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

function route(config, context, candidates, passName, trace) {
  if (config.routerMode === 'parallel') {
    return routeParallel(config, context, candidates, passName, trace);
  }
  return routeBatched(config, context, candidates, passName, trace);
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

export { createTools, defaultCatalog };

export async function runHarness(userMessage, options = {}) {
  const workspace = options.workspace ?? process.cwd();
  const config = {
    onEvent: options.onEvent,
    routerMode: options.routerMode ?? process.env.TAU_ROUTER ?? 'batched',
    reRoute: options.reRoute ?? process.env.TAU_REROUTE === '1',
    maxToolResultChars: options.maxToolResultChars ?? 4000,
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
    const prompt = assemblePrompt(tools, userMessage, loadedItems, toolOutputs, harnessNotes, history, config.maxToolResultChars);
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
      if (mode !== 'all-loaded' && config.reRoute && unloaded.length > 0) {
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

    const { loadRuntime } = await import('./runtime.mjs');
    const runtime = await loadRuntime({ workspace: process.cwd() });
    try {
      const trace = await runHarness(userMessage, {
        mode,
        catalog: runtime.catalog,
        tools: runtime.tools,
      });
      printTrace(trace);
      for (const warning of runtime.warnings) console.error(`warning: ${warning}`);
      for (const error of runtime.errors) console.error(`config/mcp error: ${error.server ?? error.source}: ${error.error}`);
    } catch (error) {
      console.error(error.stack || error.message);
      process.exit(1);
    } finally {
      runtime.close();
    }
  }
}
