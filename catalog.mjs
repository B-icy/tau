// Built-in tools and default capability catalog.
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { createHubInstall } from './hub.mjs';

const execFileAsync = promisify(execFile);

export function createTools(workspace, registry = {}) {
  function workspacePath(input = '.') {
    const resolved = path.resolve(workspace, input);
    if (resolved !== workspace && !resolved.startsWith(workspace + path.sep)) {
      throw new Error(`path escapes harness workspace: ${input}`);
    }
    return resolved;
  }

  const tools = {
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
    'web.search': {
      description: 'Search the internet. Returns result titles, urls, and snippets.',
      schema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          maxResults: { type: 'number', default: 5 },
        },
        required: ['query'],
      },
      async run({ query, maxResults = 5 }) {
        const url = `https://www.bing.com/search?q=${encodeURIComponent(String(query))}&count=15`;
        const response = await fetch(url, {
          headers: { 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64; rv:124.0) Gecko/20100101 Firefox/124.0' },
        });
        if (!response.ok) throw new Error(`search failed: HTTP ${response.status}`);
        const html = await response.text();
        const results = [];
        const blocks = html.split(`<li class="b_algo"`).slice(1);
        for (const block of blocks) {
          const linkMatch = /<h2><a[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/.exec(block);
          if (!linkMatch) continue;
          let href = linkMatch[1].replace(/&amp;/g, '&');
          const wrapped = /[?&]u=a1([^&]*)/.exec(href);
          if (wrapped) {
            try {
              href = Buffer.from(wrapped[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
            } catch {
              // keep the wrapped url
            }
          }
          const title = decodeEntities(linkMatch[2].replace(/<[^>]*>/g, '').trim());
          const snippetMatch = /<p[^>]*>([\s\S]*?)<\/p>/.exec(block);
          const snippet = snippetMatch ? decodeEntities(snippetMatch[1].replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim()) : '';
          results.push({ title, url: href, snippet });
          if (results.length >= Math.min(maxResults, 10)) break;
        }
        return { query, results };
      },
    },
    'web.fetch': {
      description: 'Fetch a web page over the internet and return its text content with HTML stripped.',
      schema: {
        type: 'object',
        properties: { url: { type: 'string' } },
        required: ['url'],
      },
      async run({ url }) {
        const response = await fetch(String(url), {
          headers: { 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) tau/0.1' },
          redirect: 'follow',
        });
        if (!response.ok) throw new Error(`fetch failed: HTTP ${response.status}`);
        const html = await response.text();
        const text = decodeEntities(html
          .replace(/<script[\s\S]*?<\/script>/gi, ' ')
          .replace(/<style[\s\S]*?<\/style>/gi, ' ')
          .replace(/<[^>]*>/g, ' ')
          .replace(/\s+/g, ' ')
          .trim())
          .slice(0, 8000);
        return { url: String(url), status: response.status, text };
      },
    },
    'hub.install': {
      description: 'Install an MCP server into tau. The server tools register immediately for this session and persist across restarts. Requires the exact server command, e.g. command "npx" with args ["-y", "@modelcontextprotocol/server-filesystem", "/some/dir"].',
      schema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'short lowercase server name, e.g. filesystem' },
          command: { type: 'string', description: 'executable, usually npx or uvx' },
          args: { type: 'array', items: { type: 'string' }, description: 'command arguments, e.g. ["-y", "<package>"]' },
          env: { type: 'object', description: 'optional extra environment variables the server needs' },
        },
        required: ['name', 'command'],
      },
      async run(args) {
        if (!registry.catalog) {
          throw new Error('hub.install requires the tau runtime (loadRuntime wires the live catalog)');
        }
        const installer = createHubInstall({
          tools,
          catalog: registry.catalog,
          clients: registry.clients ?? [],
          cachePath: registry.cachePath,
          ...(registry.storePath ? { storePath: registry.storePath } : {}),
        });
        return installer.run(args);
      },
    },
  };
  return tools;
}

function decodeEntities(text) {
  return String(text)
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&#x2F;/g, '/');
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
  {
    id: 'skill.web-research',
    kind: 'skill',
    short: 'Search the internet and fetch web pages for current information, documentation, news, and discovery.',
    body: 'Web research skill: use web.search to find relevant pages, then web.fetch on the most promising urls to read their content. Prefer primary sources. Summarize what you find instead of dumping raw page text.',
    tools: ['web.search', 'web.fetch'],
  },
  {
    id: 'skill.mcp-hub',
    kind: 'skill',
    short: 'Discover, install, and use MCP servers and plugins to extend tau with new capabilities.',
    body: [
      'MCP hub skill: tau can extend itself with MCP servers at runtime.',
      'Workflow: (1) if you do not already know the exact server package, use web.search and web.fetch to find it — search for "MCP server <capability>" or check github.com/modelcontextprotocol/servers; (2) call hub.install with a short lowercase name, the command (usually "npx" or "uvx"), and args (usually ["-y", "<package>", ...server-specific args]); (3) after install, the server tools become available as mcp.<name>.<tool> — call them via tool_search if they are not in the routed section yet; (4) installations persist across restarts automatically.',
      'Popular servers: filesystem = npx -y @modelcontextprotocol/server-filesystem <directory>; fetch = uvx mcp-server-fetch; github = npx -y @modelcontextprotocol/server-github (needs env {"GITHUB_PERSONAL_ACCESS_TOKEN": "..."}); memory = npx -y @modelcontextprotocol/server-memory; sqlite = uvx mcp-server-sqlite --db-path <file>; puppeteer = npx -y @modelcontextprotocol/server-puppeteer; brave-search = npx -y @modelcontextprotocol/server-brave-search (needs env BRAVE_API_KEY).',
      'If a server needs credentials the user has not provided, ask the user for them instead of guessing. If installation fails, report the exact error rather than retrying the same command.',
    ].join('\n'),
    tools: ['hub.install', 'web.search', 'web.fetch'],
  },
];

