#!/usr/bin/env node
// Minimal fake MCP server for tests: newline-delimited JSON-RPC over stdio.
// Exposes one tool: echo.repeat, which repeats text n times.
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin });

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

rl.on('line', (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: message.id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'fake', version: '1.0.0' },
      },
    });
    return;
  }
  if (message.method === 'notifications/initialized') return;
  if (message.method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id: message.id,
      result: {
        tools: [
          {
            name: 'echo.repeat',
            description: 'Repeat a text n times, joined by spaces.',
            inputSchema: {
              type: 'object',
              properties: {
                text: { type: 'string' },
                times: { type: 'number' },
              },
              required: ['text', 'times'],
            },
          },
        ],
      },
    });
    return;
  }
  if (message.method === 'tools/call') {
    const { name, arguments: args } = message.params ?? {};
    if (name !== 'echo.repeat') {
      send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'unknown tool' } });
      return;
    }
    const text = Array.from({ length: args.times }, () => args.text).join(' ');
    send({
      jsonrpc: '2.0',
      id: message.id,
      result: { content: [{ type: 'text', text }] },
    });
    return;
  }
});
