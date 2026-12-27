// `wrkr mcp install [claude|cursor|vscode|codex]`: put the wrkr in your coding agent's MCP settings, the way
// each one expects it, without touching what is already there.
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { ownPlace, writeProject } from '../engine/project.js';

export const CLIENTS = ['claude', 'cursor', 'vscode', 'codex'];
const ARGS = ['-y', 'thewrkr', 'mcp'];

function mergeJson(root, name, key, entry) {
  const file = ownPlace(root, name);
  let cur = {};
  if (existsSync(file)) { try { cur = JSON.parse(readFileSync(file, 'utf8')); } catch { return { file, error: `${file} is not valid JSON: fix it, then run this again` }; } }
  if (cur?.[key]?.wrkr) return { file, kept: true };
  cur[key] = { ...(cur[key] ?? {}), wrkr: entry };
  writeProject(root, file, `${JSON.stringify(cur, null, 2)}\n`);
  return { file, wrote: true };
}

/** Writes the wrkr into one client's MCP file. { client, file, wrote | kept | error, note }. */
export function installMcp(client, { root = process.cwd(), home = homedir() } = {}) {
  if (!CLIENTS.includes(client)) return { client, error: `unknown client "${client}": ${CLIENTS.join(', ')}` };
  if (client === 'claude') return { client, note: 'Claude Code reads .mcp.json in the project (or run: claude mcp add wrkr -- npx -y thewrkr mcp)', ...mergeJson(root, '.mcp.json', 'mcpServers', { command: 'npx', args: ARGS }) };
  if (client === 'cursor') return { client, ...mergeJson(root, '.cursor/mcp.json', 'mcpServers', { command: 'npx', args: ARGS }) };
  if (client === 'vscode') return { client, ...mergeJson(root, '.vscode/mcp.json', 'servers', { type: 'stdio', command: 'npx', args: ARGS }) };
  const file = join(home, '.codex', 'config.toml');
  const cur = existsSync(file) ? readFileSync(file, 'utf8') : '';
  if (/^\[mcp_servers\.wrkr\]/m.test(cur)) return { client, file, kept: true };
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${cur}${cur && !cur.endsWith('\n') ? '\n' : ''}${cur ? '\n' : ''}[mcp_servers.wrkr]\ncommand = "npx"\nargs = ["-y", "thewrkr", "mcp"]\n`);
  return { client, file, wrote: true };
}
