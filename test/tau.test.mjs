// Offline tests: a scripted fake transport plays both the router and the main
// model, so no API key or network is needed.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runHarness } from '../tau.mjs';

function zeroUsage() {
  return { input: 10, output: 5, total: 15, cost: 0 };
}

// A transport fake. routerYes(candidateId, context) decides router answers.
// mainAction(prompt) returns the next JSON action for the main model.
function createFakeTransport({ routerYes = () => false, mainAction }) {
  const calls = [];
  const transport = async (messages, label) => {
    calls.push({ label, messages });
    if (label === 'router:batched') {
      const prompt = messages[0].content;
      const context = /User\/context:\n([\s\S]*)$/.exec(prompt)?.[1] ?? '';
      const scores = {};
      for (const line of prompt.split('\n')) {
        const match = /^(\S+) \| [^|]+ \| /.exec(line);
        if (match) scores[match[1]] = routerYes(match[1], context) ? 1 : 0;
      }
      return { text: JSON.stringify(scores), usage: zeroUsage() };
    }
    if (label.startsWith('router:')) {
      const prompt = messages[0].content;
      const candidateId = /Candidate id: (\S+)/.exec(prompt)?.[1] ?? '';
      const context = /User\/context:\n([\s\S]*)$/.exec(prompt)?.[1] ?? '';
      return { text: routerYes(candidateId, context) ? 'YES' : 'NO', usage: zeroUsage() };
    }
    const prompt = messages.map((message) => message.content).join('\n');
    const action = await mainAction(prompt);
    return { text: typeof action === 'string' ? action : JSON.stringify(action), usage: zeroUsage() };
  };
  transport.calls = calls;
  return transport;
}

function calculatorMain(prompt) {
  if (!prompt.includes('"name": "calculator.evaluate"')) {
    return { type: 'final', content: 'no calculator available' };
  }
  if (/"value":\s*30/.test(prompt)) {
    return { type: 'final', content: '30' };
  }
  return { type: 'tool_call', tool: 'calculator.evaluate', arguments: { expression: '5 * 6' } };
}

async function tempWorkspace() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'tau-test-'));
}

test('routed arithmetic: router loads arithmetic, harness runs the calculator', async () => {
  const workspace = await tempWorkspace();
  const transport = createFakeTransport({
    routerYes: (id) => id === 'skill.arithmetic',
    mainAction: calculatorMain,
  });
  const trace = await runHarness('What is 5 * 6? Use the right tool, then answer briefly.', {
    transport,
    workspace,
    writeTrace: false,
  });
  assert.equal(trace.final, '30');
  const toolResults = trace.events.filter((event) => event.type === 'tool-result');
  assert.equal(toolResults.length, 1);
  assert.equal(toolResults[0].result.value, 30);
  const firstPrompt = trace.events.find((event) => event.type === 'assembled-prompt');
  assert.deepEqual(firstPrompt.loaded, ['skill.arithmetic']);
});

test('all-loaded mode skips routing entirely', async () => {
  const workspace = await tempWorkspace();
  const transport = createFakeTransport({
    routerYes: () => {
      throw new Error('router must not be called in all-loaded mode');
    },
    mainAction: calculatorMain,
  });
  const trace = await runHarness('What is 5 * 6? Use the right tool, then answer briefly.', {
    transport,
    workspace,
    mode: 'all-loaded',
    writeTrace: false,
  });
  assert.equal(trace.final, '30');
  assert.equal(transport.calls.filter((call) => call.label.startsWith('router:')).length, 0);
  const firstPrompt = trace.events.find((event) => event.type === 'assembled-prompt');
  assert.equal(firstPrompt.loaded.length, 7);
});

test('fallback: when routing loads nothing, tool_search recovers the capability', async () => {
  const workspace = await tempWorkspace();
  const transport = createFakeTransport({
    routerYes: () => false,
    mainAction(prompt) {
      if (prompt.includes('"name": "calculator.evaluate"')) {
        return calculatorMain(prompt);
      }
      return { type: 'tool_search', query: 'arithmetic multiplication calculator' };
    },
  });
  const trace = await runHarness('What is 5 * 6? Use the right tool, then answer briefly.', {
    transport,
    workspace,
    writeTrace: false,
  });
  assert.equal(trace.final, '30');
  const fallback = trace.events.find((event) => event.type === 'tool-search-fallback');
  assert.deepEqual(fallback.loadedNow, ['skill.arithmetic']);
});

test('premature final is rejected when the user asked for a tool', async () => {
  const workspace = await tempWorkspace();
  let calls = 0;
  const transport = createFakeTransport({
    routerYes: (id) => id === 'skill.arithmetic',
    mainAction(prompt) {
      calls += 1;
      if (calls === 1) return { type: 'final', content: '30' };
      return calculatorMain(prompt);
    },
  });
  const trace = await runHarness('What is 5 * 6? Use the right tool, then answer briefly.', {
    transport,
    workspace,
    writeTrace: false,
  });
  assert.equal(trace.final, '30');
  const rejection = trace.events.find((event) => event.type === 'validation-rejection');
  assert.ok(rejection, 'expected a validation rejection');
});

test('duplicate tool calls are rejected by the harness', async () => {
  const workspace = await tempWorkspace();
  let calls = 0;
  const transport = createFakeTransport({
    routerYes: (id) => id === 'skill.arithmetic',
    mainAction() {
      calls += 1;
      if (calls >= 4) {
        return { type: 'final', content: '30' };
      }
      return { type: 'tool_call', tool: 'calculator.evaluate', arguments: { expression: '5 * 6' } };
    },
  });
  const trace = await runHarness('What is 5 * 6? Use the right tool, then answer briefly.', {
    transport,
    workspace,
    writeTrace: false,
    maxSteps: 6,
  });
  const duplicates = trace.events.filter((event) => event.type === 'duplicate-tool-call-rejected');
  assert.ok(duplicates.length >= 1, 'expected at least one duplicate rejection');
  const results = trace.events.filter((event) => event.type === 'tool-result' && !event.result.error);
  assert.equal(results.length, 1, 'calculator should run exactly once');
});

test('file chain: calculate, write, read back, final', async () => {
  const workspace = await tempWorkspace();
  const transport = createFakeTransport({
    routerYes: (id) => id === 'skill.arithmetic' || id === 'skill.local-files',
    mainAction(prompt) {
      if (/"content":\s*"306"/.test(prompt)) {
        return { type: 'final', content: 'wrote 306 and read it back' };
      }
      if (/"bytes":/.test(prompt)) {
        return { type: 'tool_call', tool: 'files.read', arguments: { path: 'result.txt' } };
      }
      if (/"value":\s*306/.test(prompt)) {
        return { type: 'tool_call', tool: 'files.write', arguments: { path: 'result.txt', content: '306' } };
      }
      return { type: 'tool_call', tool: 'calculator.evaluate', arguments: { expression: '18 * 17' } };
    },
  });
  const trace = await runHarness('Calculate 18 * 17, write the result to result.txt, then read it back and tell me what you wrote.', {
    transport,
    workspace,
    writeTrace: false,
  });
  assert.equal(trace.final, 'wrote 306 and read it back');
  assert.equal(await fs.readFile(path.join(workspace, 'result.txt'), 'utf8'), '306');
  const tools = trace.events.filter((event) => event.type === 'tool-result').map((event) => event.tool);
  assert.deepEqual(tools, ['calculator.evaluate', 'files.write', 'files.read']);
});

test('workspace confinement: file tools cannot escape the workspace', async () => {
  const workspace = await tempWorkspace();
  const transport = createFakeTransport({
    routerYes: (id) => id === 'skill.local-files',
    mainAction(prompt) {
      if (prompt.includes('No tool outputs yet.')) {
        return { type: 'tool_call', tool: 'files.write', arguments: { path: '../escape.txt', content: 'nope' } };
      }
      return { type: 'final', content: 'done' };
    },
  });
  const trace = await runHarness('Write a file.', {
    transport,
    workspace,
    writeTrace: false,
  });
  const result = trace.events.find((event) => event.type === 'tool-result');
  assert.match(result.result.error, /escapes harness workspace/);
});

test('usage is aggregated across router and main calls', async () => {
  const workspace = await tempWorkspace();
  const transport = createFakeTransport({
    routerYes: (id) => id === 'skill.arithmetic',
    mainAction: calculatorMain,
  });
  const trace = await runHarness('What is 5 * 6? Use the right tool, then answer briefly.', {
    transport,
    workspace,
    writeTrace: false,
  });
  assert.equal(trace.usage.total, transport.calls.length * 15);
});
