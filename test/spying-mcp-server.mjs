#!/usr/bin/env node
// Fake MCP server wrapper that logs every spawn to the file in SPAWN_LOG,
// then behaves exactly like fake-mcp-server.mjs.
import fs from 'node:fs';
import { spawn } from 'node:child_process';

fs.appendFileSync(process.env.SPAWN_LOG, 'spawn\n');
const child = spawn(process.execPath, [new URL('./fake-mcp-server.mjs', import.meta.url).pathname], {
  stdio: ['pipe', 'pipe', 'inherit'],
});
process.stdin.pipe(child.stdin);
child.stdout.pipe(process.stdout);
child.on('exit', (code) => process.exit(code ?? 0));
