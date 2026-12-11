// Offline tests for config loading, MCP client, cache invariance, and custom catalog routing.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { McpClient, loadMcpServers } from '../mcp.mjs';
import { execFileSync } from 'node:child_process';
import { loadRuntime } from '../runtime.mjs';
import { runHarness, stableCorePrompt } from '../tau.mjs';

const fakeServer = {
  command: process.execPath,
  args: [path.resolve('test/fake-mcp-server.mjs')],
};

test('mcp client: initialize, list tools, call tool', async () => {
  const client = McpClient.start(fakeServer);
  const init = await client.initialize();
  assert.equal(init.serverInfo.name, 'fake');
  const tools = await client.listTools();
  assert.equal(tools.length, 1);
  assert.equal(tools[0].name, 'echo.repeat');
  const result = await client.callTool('echo.repeat', { text: 'hi', times: 3 });
  assert.equal(result.content[0].text, 'hi hi hi');
  client.close();
});

test('loadMcpServers adapts server tools into catalog entries', async () => {
  const runtime = await loadMcpServers({ fake: fakeServer });
  assert.equal(runtime.errors.length, 0);
  assert.equal(runtime.catalog.length, 1);
  assert.equal(runtime.catalog[0].id, 'mcp.fake.echo-repeat');
  assert.equal(runtime.catalog[0].kind, 'MCP tool');
  const toolName = runtime.catalog[0].tools[0];
  assert.equal(toolName, 'mcp.fake.echo-repeat');
  const result = await runtime.tools[toolName].run({ text: 'ab', times: 2 });
  assert.equal(result.content, 'ab ab');
  runtime.close();
});

test('loadMcpServers survives a broken server', async () => {
  const runtime = await loadMcpServers({ broken: { command: 'definitely-not-a-real-command-xyz' } });
  assert.equal(runtime.catalog.length, 0);
  assert.equal(runtime.errors.length, 1);
  runtime.close();
});

test('config file: custom skills and tools merge into the runtime', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tau-config-'));
  const configPath = path.join(dir, 'tau.config.mjs');
  await fs.writeFile(configPath, `
export default {
  catalog: [
    {
      id: 'skill.greeter',
      kind: 'skill',
      short: 'Greeting helper.',
      body: 'Use the greeter tool.',
      tools: ['greeter.hello'],
    },
  ],
  tools: {
    'greeter.hello': {
      description: 'Say hello.',
      schema: { type: 'object', properties: {} },
      async run() { return { hello: true }; },
    },
  },
  mcpServers: {
    fake: { command: ${JSON.stringify(process.execPath)}, args: [${JSON.stringify(path.resolve('test/fake-mcp-server.mjs'))}] },
  },
};
`);
  const runtime = await loadRuntime({ workspace: dir });
  try {
    const ids = runtime.catalog.map((entry) => entry.id);
    assert.ok(ids.includes('skill.greeter'), 'custom skill present');
    assert.ok(ids.includes('mcp.fake.echo-repeat'), 'mcp tool present');
    assert.ok(ids.indexOf('skill.greeter') < ids.indexOf('mcp.fake.echo-repeat'), 'deterministic order: config before mcp');
    assert.equal(typeof runtime.tools['greeter.hello'].run, 'function');
    assert.equal(typeof runtime.tools['mcp.fake.echo-repeat'].run, 'function');
    assert.equal(runtime.warnings.length, 0);
  } finally {
    runtime.close();
  }
});

function zeroUsage() {
  return { input: 10, output: 5, total: 15, cost: 0 };
}

test('cache invariance: system prompt is byte-identical and free of routed content', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tau-cache-'));
  const systemMessages = [];
  const transport = async (messages, label) => {
    if (!label.startsWith('router:') && messages[0]?.role === 'system') {
      systemMessages.push(messages[0].content);
    }
    if (label === 'router:batched') {
      return { text: '{"mcp.fake.echo-repeat":1}', usage: zeroUsage() };
    }
    if (label.startsWith('router:')) {
      return { text: 'YES', usage: zeroUsage() };
    }
    return { text: '{"type":"final","content":"ok"}', usage: zeroUsage() };
  };
  const runtime = await loadMcpServers({ fake: fakeServer });
  try {
    await runHarness('hello there', {
      transport,
      catalog: runtime.catalog,
      tools: runtime.tools,
      workspace: dir,
      writeTrace: false,
    });
    assert.ok(systemMessages.length >= 1);
    for (const content of systemMessages) {
      assert.equal(content, stableCorePrompt(), 'system prompt must never vary');
      assert.ok(!content.includes('echo.repeat'), 'routed content must never leak into the stable system prompt');
      assert.ok(!content.includes('mcp.fake'), 'catalog content must never leak into the stable system prompt');
    }
  } finally {
    runtime.close();
  }
});

test('end to end: routed mcp tool executes through the harness', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tau-mcp-e2e-'));
  const runtime = await loadMcpServers({ fake: fakeServer });
  const transport = async (messages, label) => {
    if (label === 'router:batched') {
      return { text: '{"mcp.fake.echo-repeat":1}', usage: zeroUsage() };
    }
    if (label.startsWith('router:')) {
      const prompt = messages[0].content;
      return { text: prompt.includes('mcp.fake') ? 'YES' : 'NO', usage: zeroUsage() };
    }
    const prompt = messages.map((message) => message.content).join('\n');
    if (prompt.includes('hi hi hi')) {
      return { text: '{"type":"final","content":"hi hi hi"}', usage: zeroUsage() };
    }
    return { text: '{"type":"tool_call","tool":"mcp.fake.echo-repeat","arguments":{"text":"hi","times":3}}', usage: zeroUsage() };
  };
  try {
    const trace = await runHarness('repeat hi three times using the echo tool', {
      transport,
      catalog: runtime.catalog,
      tools: runtime.tools,
      workspace: dir,
      writeTrace: false,
    });
    assert.equal(trace.final, 'hi hi hi');
    const toolResult = trace.events.find((event) => event.type === 'tool-result');
    assert.equal(toolResult.tool, 'mcp.fake.echo-repeat');
    assert.equal(toolResult.result.content, 'hi hi hi');
    const firstPrompt = trace.events.find((event) => event.type === 'assembled-prompt');
    assert.deepEqual(firstPrompt.loaded, ['mcp.fake.echo-repeat']);
  } finally {
    runtime.close();
  }
});

test('mcp cache: warm cache skips startup spawn, lazy spawns on first tool use', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tau-mcp-cache-'));
  const cachePath = path.join(dir, 'cache.json');
  const spawnLog = path.join(dir, 'spawns.txt');
  const server = {
    command: process.execPath,
    args: [path.resolve('test/spying-mcp-server.mjs')],
    env: { SPAWN_LOG: spawnLog },
  };

  const countSpawns = () => {
    try {
      return execFileSync('wc', ['-l', spawnLog], { encoding: 'utf8' }).trim().split(' ')[0];
    } catch {
      return '0';
    }
  };

  // cold cache: startup spawns once to learn tools
  const cold = await loadMcpServers({ spy: server }, { cachePath });
  assert.equal(countSpawns(), '1');
  cold.close();

  // warm cache: startup spawns nothing
  const warm = await loadMcpServers({ spy: server }, { cachePath });
  assert.equal(countSpawns(), '1', 'warm startup must not spawn');
  assert.ok(warm.catalog.length === 1, 'tools still registered from cache');

  // first actual tool use spawns lazily, and the call works
  const result = await warm.tools['mcp.spy.echo-repeat'].run({ text: 'yo', times: 2 });
  assert.equal(countSpawns(), '2', 'first tool use spawns the server');
  assert.equal(result.content, 'yo yo');

  // second use reuses the same client
  await warm.tools['mcp.spy.echo-repeat'].run({ text: 'yo', times: 1 });
  assert.equal(countSpawns(), '2', 'client is reused across calls');
  warm.close();
});
