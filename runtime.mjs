// Runtime assembly: user config (tau.config.mjs) + MCP servers merged into
// the catalog and toolset. Everything produced here enters the model's prompt
// exclusively through the router — the stable core prompt never changes, so
// cached prompt prefixes stay valid. Ordering is deterministic: default
// catalog, then config entries in declared order, then MCP servers in
// declared order.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadMcpServers } from './mcp.mjs';
import { createTools, defaultCatalog } from './catalog.mjs';
import { readInstalledServers, hubStorePath } from './hub.mjs';

function configCandidates(workspace) {
  const base = process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), '.config');
  return [
    path.join(workspace, 'tau.config.mjs'),
    path.join(base, 'tau', 'tau.config.mjs'),
  ];
}

export async function loadRuntime({ workspace = process.cwd() } = {}) {
  const errors = [];
  let userConfig = {};
  let configPath = null;

  for (const candidate of configCandidates(workspace)) {
    if (!fs.existsSync(candidate)) continue;
    configPath = candidate;
    try {
      const module = await import(pathToFileURL(candidate).href);
      userConfig = module.default ?? module;
    } catch (error) {
      errors.push({ source: candidate, error: error.message ?? String(error) });
    }
    break;
  }

  const registry = {};
  const tools = createTools(workspace, registry);
  for (const [name, tool] of Object.entries(userConfig.tools ?? {})) {
    tools[name] = tool;
  }

  const catalog = [...defaultCatalog];
  for (const entry of userConfig.catalog ?? []) {
    catalog.push(entry);
  }

  const cacheBase = process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), '.config');
  const cachePath = path.join(cacheBase, 'tau', 'mcp-tools-cache.json');

  let mcpClose = () => {};
  // Servers from tau.config.mjs plus anything the hub installer persisted.
  // Config-file entries win on name conflicts.
  const installedServers = readInstalledServers();
  const mcpServers = { ...installedServers, ...(userConfig.mcpServers ?? {}) };
  const clients = [];
  if (Object.keys(mcpServers).length > 0) {
    const mcp = await loadMcpServers(mcpServers, { cachePath });
    Object.assign(tools, mcp.tools);
    catalog.push(...mcp.catalog);
    errors.push(...mcp.errors);
    mcpClose = mcp.close;
  }

  registry.catalog = catalog;
  registry.clients = clients;
  registry.cachePath = cachePath;
  registry.storePath = hubStorePath();

  const warnings = [];
  const toolNames = new Set(Object.keys(tools));
  for (const entry of catalog) {
    for (const toolName of entry.tools ?? []) {
      if (!toolNames.has(toolName)) {
        warnings.push(`catalog entry ${entry.id} references unknown tool ${toolName}`);
      }
    }
  }

  return {
    catalog,
    tools,
    errors,
    warnings,
    configPath,
    close() {
      mcpClose();
      for (const client of clients) client.close();
    },
  };
}
