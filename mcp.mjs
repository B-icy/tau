// Minimal MCP stdio client: newline-delimited JSON-RPC 2.0 over child stdio.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export class McpClient {
  constructor(child) {
    this.child = child;
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = '';
    child.stdout.on('data', (chunk) => this.#onData(chunk));
    child.on('error', () => this.#failAll(new Error('mcp server process error')));
    child.on('exit', () => this.#failAll(new Error('mcp server exited')));
  }

  static start({ command, args = [], env }) {
    const child = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'inherit'],
      env: env ? { ...process.env, ...env } : process.env,
    });
    return new McpClient(child);
  }

  #onData(chunk) {
    this.buffer += chunk.toString('utf8');
    let newline = this.buffer.indexOf('\n');
    while (newline !== -1) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      newline = this.buffer.indexOf('\n');
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (message.id !== undefined && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) reject(new Error(message.error.message ?? JSON.stringify(message.error)));
        else resolve(message.result);
      }
    }
  }

  #failAll(error) {
    for (const { reject } of this.pending.values()) reject(error);
    this.pending.clear();
  }

  request(method, params, timeoutMs = 15000) {
    const id = this.nextId;
    this.nextId += 1;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`mcp request timed out: ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.child.stdin.write(payload);
    });
  }

  notify(method, params) {
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  async initialize() {
    const result = await this.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'tau', version: '0.1.0' },
    });
    this.notify('notifications/initialized', {});
    return result;
  }

  async listTools() {
    const result = await this.request('tools/list', {});
    return result.tools ?? [];
  }

  async callTool(name, args) {
    return this.request('tools/call', { name, arguments: args });
  }

  close() {
    try {
      this.child.kill();
    } catch {
      // already dead
    }
  }
}

function sanitize(name) {
  return String(name).replace(/[^a-zA-Z0-9_-]/g, '-');
}

// Spawn strategy: tool listings are cached in a JSON file keyed by server
// command+args. A warm cache means zero spawns at startup — the server only
// starts when one of its tools is actually invoked, then stays alive for the
// session. Cold-cache servers spawn eagerly once (in parallel) to learn
// their tools. Set TAU_MCP_CACHE=0 to disable the cache.
function cacheKey(serverName, serverConfig) {
  return `${serverName}:${serverConfig.command} ${(serverConfig.args ?? []).join(' ')}`;
}

function readCache(cachePath) {
  if (!cachePath) return {};
  try {
    return JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  } catch {
    return {};
  }
}

function writeCache(cachePath, cache) {
  if (!cachePath) return;
  try {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.writeFileSync(cachePath, JSON.stringify(cache, null, 2));
  } catch {
    // cache is best-effort
  }
}

function registerTools(tools, catalog, serverName, mcpTools, ensureClient) {
  const safe = sanitize(serverName);
  const names = [];
  for (const mcpTool of mcpTools) {
    const toolName = `mcp.${safe}.${sanitize(mcpTool.name)}`;
    names.push(toolName);
    tools[toolName] = {
      description: mcpTool.description ?? `MCP tool ${mcpTool.name} from ${serverName}`,
      schema: mcpTool.inputSchema ?? { type: 'object', properties: {} },
      async run(args) {
        const client = await ensureClient();
        const result = await client.callTool(mcpTool.name, args);
        if (result?.isError) {
          return { error: extractText(result) };
        }
        return { content: extractText(result), raw: result?.structuredContent };
      },
    };
    catalog.push({
      id: toolName,
      kind: 'MCP tool',
      short: `${mcpTool.description ?? mcpTool.name} (from the ${serverName} MCP server)`,
      body: `This tool is provided by the ${serverName} MCP server.`,
      tools: [toolName],
    });
  }
  return names;
}

// Eagerly spawn one server, learn its tools, and hot-register them into live
// tools/catalog objects. Used by the hub installer mid-session; returns the
// registered tool names.
export async function registerMcpServer(serverName, serverConfig, { tools, catalog, clients = [], cachePath } = {}) {
  const client = McpClient.start(serverConfig);
  clients.push(client);
  try {
    await client.initialize();
    const mcpTools = await client.listTools();
    if (mcpTools.length === 0) throw new Error('server exposes no tools');

    const cacheEnabled = process.env.TAU_MCP_CACHE !== '0' && cachePath;
    if (cacheEnabled) {
      const cache = readCache(cachePath);
      cache[cacheKey(serverName, serverConfig)] = {
        tools: mcpTools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
        })),
        cachedAt: new Date().toISOString(),
      };
      writeCache(cachePath, cache);
    }

    return registerTools(tools, catalog, serverName, mcpTools, async () => client);
  } catch (error) {
    client.close();
    throw error;
  }
}

export async function loadMcpServers(serverConfigs, { cachePath } = {}) {
  const tools = {};
  const catalog = [];
  const errors = [];
  const clients = [];
  const cacheEnabled = process.env.TAU_MCP_CACHE !== '0' && cachePath;
  const cache = cacheEnabled ? readCache(cachePath) : {};
  let cacheDirty = false;

  function register(serverName, mcpTools, ensureClient) {
    registerTools(tools, catalog, serverName, mcpTools, ensureClient);
  }

  await Promise.all(Object.entries(serverConfigs).map(async ([serverName, serverConfig]) => {
    const key = cacheKey(serverName, serverConfig);
    let liveClient = null;
    let initializing = null;

    const ensureClient = async () => {
      if (liveClient) return liveClient;
      if (!initializing) {
        initializing = (async () => {
          const client = McpClient.start(serverConfig);
          clients.push(client);
          await client.initialize();
          liveClient = client;
          return client;
        })();
      }
      return initializing;
    };

    const cached = cache[key];
    if (cached?.tools?.length) {
      register(serverName, cached.tools, ensureClient);
      return;
    }

    try {
      const client = await ensureClient();
      const mcpTools = await client.listTools();
      if (mcpTools.length === 0) {
        errors.push({ server: serverName, error: 'server exposes no tools' });
        client.close();
        return;
      }
      if (cacheEnabled) {
        cache[key] = {
          tools: mcpTools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
          })),
          cachedAt: new Date().toISOString(),
        };
        cacheDirty = true;
      }
      register(serverName, mcpTools, ensureClient);
    } catch (error) {
      errors.push({ server: serverName, error: error.message ?? String(error) });
    }
  }));

  if (cacheDirty) writeCache(cachePath, cache);

  return {
    tools,
    catalog,
    errors,
    close() {
      for (const client of clients) client.close();
    },
  };
}

function extractText(result) {
  if (!result) return '';
  if (Array.isArray(result.content)) {
    return result.content
      .filter((part) => part.type === 'text')
      .map((part) => part.text)
      .join('\n');
  }
  return JSON.stringify(result);
}
