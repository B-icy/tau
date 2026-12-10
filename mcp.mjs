// Minimal MCP stdio client: newline-delimited JSON-RPC 2.0 over child stdio.
import { spawn } from 'node:child_process';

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

// Spawn every configured server, handshake, and adapt its tools into tau's
// catalog/tools shape. Returns partial results — a server that fails to start
// is skipped with an entry in `errors` rather than killing the harness.
export async function loadMcpServers(serverConfigs) {
  const tools = {};
  const catalog = [];
  const errors = [];
  const clients = [];

  for (const [serverName, serverConfig] of Object.entries(serverConfigs)) {
    const safe = sanitize(serverName);
    try {
      const client = McpClient.start(serverConfig);
      clients.push(client);
      await client.initialize();
      const mcpTools = await client.listTools();
      if (mcpTools.length === 0) {
        errors.push({ server: serverName, error: 'server exposes no tools' });
        client.close();
        continue;
      }
      const toolNames = [];
      for (const mcpTool of mcpTools) {
        const toolName = `mcp.${safe}.${sanitize(mcpTool.name)}`;
        toolNames.push(toolName);
        tools[toolName] = {
          description: mcpTool.description ?? `MCP tool ${mcpTool.name} from ${serverName}`,
          schema: mcpTool.inputSchema ?? { type: 'object', properties: {} },
          async run(args) {
            const result = await client.callTool(mcpTool.name, args);
            if (result?.isError) {
              return { error: extractText(result) };
            }
            return { content: extractText(result), raw: result?.structuredContent };
          },
        };
      }
      catalog.push({
        id: `mcp.${safe}`,
        kind: 'MCP server',
        short: `${serverName} MCP server: ${mcpTools.map((tool) => `${tool.name} — ${tool.description ?? 'no description'}`).join('; ')}`,
        body: `${serverName} MCP server tools: ${mcpTools.map((tool) => tool.name).join(', ')}. Call them through their prefixed names.`,
        tools: toolNames,
      });
    } catch (error) {
      errors.push({ server: serverName, error: error.message ?? String(error) });
    }
  }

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
