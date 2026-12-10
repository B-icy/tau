// Built-in tools and default capability catalog.
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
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

