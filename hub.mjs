// Self-extension hub: install MCP servers at runtime. Installed servers are
// persisted to a JSON store so they reload on the next start, and hot-registered
// into the live catalog/tools objects so they become routable immediately —
// still exclusively through the router or tool_search fallback.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerMcpServer } from './mcp.mjs';

export function hubStorePath() {
  const base = process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), '.config');
  return path.join(base, 'tau', 'installed-mcp.json');
}

export function readInstalledServers(storePath = hubStorePath()) {
  try {
    return JSON.parse(fs.readFileSync(storePath, 'utf8')).mcpServers ?? {};
  } catch {
    return {};
  }
}

function writeInstalledServers(storePath, servers) {
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  fs.writeFileSync(storePath, JSON.stringify({ mcpServers: servers }, null, 2));
}

export function createHubInstall({ tools, catalog, clients, cachePath, storePath = hubStorePath() }) {
  return {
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
    async run({ name, command, args = [], env }) {
      if (!/^[a-z0-9][a-z0-9-]*$/.test(String(name ?? ''))) {
        throw new Error('name must be lowercase alphanumeric with dashes');
      }
      if (!command || typeof command !== 'string') throw new Error('command is required');
      const serverConfig = { command, args: args.map(String), ...(env ? { env } : {}) };

      const registered = await registerMcpServer(String(name), serverConfig, { tools, catalog, clients, cachePath });

      const installed = readInstalledServers(storePath);
      installed[name] = serverConfig;
      writeInstalledServers(storePath, installed);

      return {
        installed: name,
        tools: registered,
        persistedTo: storePath,
        note: 'Tools are live now. If they are not loaded in the routed section, request tool_search with the capability you need.',
      };
    },
  };
}
