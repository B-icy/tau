#!/usr/bin/env node
// tau interactive terminal UI. Zero dependencies, raw ANSI.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const MODEL = process.env.TAU_MODEL ?? 'openrouter/deepseek/deepseek-v4.1-flash-1017';

function configPath() {
  const base = process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), '.config');
  return path.join(base, 'tau', 'config.json');
}

function loadStoredKey() {
  try {
    const data = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
    return typeof data.openrouter_api_key === 'string' ? data.openrouter_api_key : null;
  } catch {
    return null;
  }
}

function storeKey(key) {
  const file = configPath();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify({ openrouter_api_key: key }), { mode: 0o600 });
}

function resolveKey() {
  return process.env.OPENROUTER_API_KEY ?? loadStoredKey();
}

const ESC = '\x1b[';
const DIM = `${ESC}2m`;
const RESET = `${ESC}0m`;

function wrapText(text, width) {
  const rows = [];
  for (const rawLine of String(text).split('\n')) {
    let line = rawLine;
    if (line.length === 0) {
      rows.push('');
      continue;
    }
    while (line.length > width) {
      rows.push(line.slice(0, width));
      line = line.slice(width);
    }
    rows.push(line);
  }
  return rows;
}

export function startTui() {
  const stdout = process.stdout;
  const stdin = process.stdin;

  const state = {
    entries: [{ kind: 'assistant', text: "hi, i'm tau. let's get started." }],
    input: '',
    cursor: 0,
    busy: false,
    spinnerFrame: 0,
    history: [],
    apiKey: resolveKey(),
    needsKey: !resolveKey(),
    spinnerTimer: null,
    pasteBuffer: null,
  };

  const spinnerFrames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

  function width() {
    return stdout.columns || 80;
  }

  function height() {
    return stdout.rows || 24;
  }

  function inputRows() {
    const inner = width() - 4;
    const rows = wrapText(state.input || '', inner);
    return rows.length === 0 ? [''] : rows;
  }

  function boxHeight() {
    return Math.min(inputRows().length, 8) + 2;
  }

  function renderEntries() {
    const lines = [];
    const w = width() - 1;
    for (const entry of state.entries) {
      if (entry.kind === 'user') {
        lines.push('');
        for (const row of wrapText(entry.text, w - 2)) lines.push(`${DIM}>${RESET} ${row}`);
        lines.push('');
      } else if (entry.kind === 'activity') {
        for (const row of wrapText(entry.text, w - 2)) lines.push(`  ${DIM}${row}${RESET}`);
      } else if (entry.kind === 'error') {
        for (const row of wrapText(entry.text, w)) lines.push(`${ESC}31m${row}${RESET}`);
      } else {
        for (const row of wrapText(entry.text, w)) lines.push(row);
        lines.push('');
      }
    }
    if (state.busy) {
      lines.push(`  ${DIM}${spinnerFrames[state.spinnerFrame % spinnerFrames.length]}${RESET}`);
    }
    return lines;
  }

  function render() {
    const w = width();
    const h = height();
    const bh = boxHeight();
    const entryLines = renderEntries();
    const visibleEntries = entryLines.slice(Math.max(0, entryLines.length - (h - bh - (state.needsKey ? 1 : 0))));

    let out = `${ESC}2J${ESC}H`;
    out += visibleEntries.join('\n');

    const boxTop = h - bh;
    out += `${ESC}${boxTop};1H`;
    if (state.needsKey) {
      out += `${ESC}${boxTop - 1};1H${DIM}openrouter api key${RESET}${ESC}${boxTop};1H`;
    }
    out += `┌${'─'.repeat(w - 2)}┐`;
    const rows = inputRows();
    const inner = w - 4;
    const visibleRows = rows.slice(Math.max(0, rows.length - (bh - 2)));
    for (let i = 0; i < bh - 2; i += 1) {
      const content = (visibleRows[i] ?? '').padEnd(inner).slice(0, inner);
      out += `${ESC}${boxTop + 1 + i};1H│ ${content} │`;
    }
    out += `${ESC}${boxTop + bh - 1};1H└${'─'.repeat(w - 2)}┘`;

    // cursor placement inside the input box
    const beforeCursor = state.input.slice(0, state.cursor);
    const cursorRows = wrapText(beforeCursor, inner);
    const cursorRow = cursorRows.length - 1 - Math.max(0, rows.length - (bh - 2));
    const cursorCol = (cursorRows[cursorRows.length - 1] ?? '').length;
    const row = boxTop + 1 + Math.max(0, cursorRow);
    const col = 3 + Math.min(cursorCol, inner - 1);
    out += `${ESC}${row};${col}H${ESC}?25h`;

    stdout.write(out);
  }

  function push(kind, text) {
    state.entries.push({ kind, text });
  }

  async function submit() {
    const text = state.input.trim();
    if (!text) return;
    state.input = '';
    state.cursor = 0;

    if (state.needsKey) {
      storeKey(text);
      state.apiKey = text;
      state.needsKey = false;
      render();
      return;
    }

    push('user', text);
    state.busy = true;
    render();

    const { createOpenRouterTransport, runHarness } = await import('./tau.mjs');
    const transport = createOpenRouterTransport({ apiKey: state.apiKey, model: MODEL });
    const runtime = await state.runtimePromise;
    try {
      const trace = await runHarness(text, {
        transport,
        catalog: runtime.catalog,
        tools: runtime.tools,
        history: state.history,
        workspace: process.cwd(),
        writeTrace: false,
        onEvent(event) {
          if (event.type === 'tool-result') {
            push('activity', event.tool);
            render();
          } else if (event.type === 'tool-search-fallback') {
            push('activity', 'tool_search');
            render();
          }
        },
      });
      state.busy = false;
      push('assistant', trace.final);
      state.history.push({ role: 'user', content: text });
      state.history.push({ role: 'assistant', content: trace.final });
    } catch (error) {
      state.busy = false;
      push('error', error.message ?? String(error));
    }
    render();
  }

  function insertText(text) {
    const cleaned = text.replace(/\r/g, '');
    state.input = state.input.slice(0, state.cursor) + cleaned + state.input.slice(state.cursor);
    state.cursor += cleaned.length;
  }

  function onKeypress(key) {
    if (state.pasteBuffer !== null) {
      if (key.sequence === '\x1b[201~') {
        insertText(state.pasteBuffer);
        state.pasteBuffer = null;
      } else {
        state.pasteBuffer += key.sequence;
      }
      render();
      return;
    }
    if (key.sequence === '\x1b[200~') {
      state.pasteBuffer = '';
      return;
    }
    if (key.ctrl && key.name === 'c') {
      quit();
      return;
    }
    if (key.ctrl && key.name === 'd' && state.input.length === 0) {
      quit();
      return;
    }
    if (key.name === 'return') {
      if (!state.busy) void submit();
      else render();
      return;
    }
    if (state.busy) return;
    if (key.name === 'backspace') {
      if (state.cursor > 0) {
        state.input = state.input.slice(0, state.cursor - 1) + state.input.slice(state.cursor);
        state.cursor -= 1;
      }
    } else if (key.name === 'delete') {
      state.input = state.input.slice(0, state.cursor) + state.input.slice(state.cursor + 1);
    } else if (key.name === 'left') {
      state.cursor = Math.max(0, state.cursor - 1);
    } else if (key.name === 'right') {
      state.cursor = Math.min(state.input.length, state.cursor + 1);
    } else if (key.name === 'home' || (key.ctrl && key.name === 'a')) {
      state.cursor = 0;
    } else if (key.name === 'end' || (key.ctrl && key.name === 'e')) {
      state.cursor = state.input.length;
    } else if (key.sequence && key.sequence.length >= 1 && !key.ctrl && !key.meta && key.sequence >= ' ') {
      insertText(key.sequence);
    }
    render();
  }

  function quit() {
    state.runtimePromise?.then((runtime) => runtime.close()).finally(() => {
      stdout.write(`${ESC}?25h${ESC}?1049l`);
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 500).unref();
  }

  state.runtimePromise = import('./runtime.mjs').then(({ loadRuntime }) => loadRuntime({ workspace: process.cwd() }));
  state.runtimePromise.then((runtime) => {
    for (const error of runtime.errors) {
      push('error', `${error.server ?? error.source}: ${error.error}`);
      render();
    }
  });

  readline.emitKeypressEvents(stdin);
  if (stdin.isTTY) stdin.setRawMode(true);
  stdout.write(`${ESC}?1049h${ESC}?2004h`);
  stdin.on('keypress', (str, key) => {
    onKeypress(key ?? { sequence: str, name: str });
  });
  stdout.on('resize', render);
  state.spinnerTimer = setInterval(() => {
    if (state.busy) {
      state.spinnerFrame += 1;
      render();
    }
  }, 90);
  render();
}

const isMain = process.argv[1] && path.resolve(fs.realpathSync(process.argv[1])) === fileURLToPath(import.meta.url);
if (isMain) {
  if (!process.stdin.isTTY) {
    console.error('tau interactive mode requires a terminal');
    process.exit(2);
  }
  startTui();
}
