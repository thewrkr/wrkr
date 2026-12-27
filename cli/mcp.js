// `wrkr mcp`: the wrkr as an MCP server over stdio, for Claude Code, Cursor, VS Code and any
// MCP client. The tools are cli/mcp-tools.js; the protocol is the official SDK's.
//   claude mcp add wrkr -- npx -y thewrkr mcp
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { readFileSync } from 'node:fs';
import { makeTools, resources, defaultDeps } from './mcp-tools.js';

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

export const INSTRUCTIONS = `The wrkr checks software the way a careful reviewer would, with evidence. One loop for agents:
call check_change after editing, fix what it finds, call it again until it finds nothing. It does not look at new files:
git add those that belong to the change, never one with secrets, and leave the others; they do not keep you from being done.
- check_change (path, base or pr): review + security on the change; findings with file, line, severity, how checked, fix
- review_change / scan_security: one of the two alone
- check_accessibility (url or app folder): WCAG 2.2 failures, each with an id
- check_agent_readiness (url): can AI agents find, read and use the site; fixes by points
- verify_change (pr, path or url): build, test and check the change (the wrkr Cloud)
- list_findings, explain_finding, fix_finding, dismiss_finding (id): act on a finding
- fix (id or report): a review/security fix written by your AI and proven (test fails before, passes after; build green; re-scan clean), with its diff and label
With no AI set up, review comes back as a hand-off pack for you to reason over (no spend).
Resources: wrkr://runs/latest (the latest run of each check), wrkr://config (the effective .wrkr.yml).`;

export function createServer(deps = { ...defaultDeps(), handToCaller: true }) {
  const server = new McpServer({ name: 'wrkr', title: 'the wrkr', version: VERSION }, { instructions: INSTRUCTIONS });
  for (const t of makeTools(deps)) {
    server.registerTool(t.name, { title: t.title, description: t.description, inputSchema: t.schema }, async (args) => {
      try {
        return await t.run(args ?? {});
      } catch (e) {
        deps.log?.(`${t.name}: ${e.stack ?? e}`);
        return { content: [{ type: 'text', text: `${t.name} failed: ${e.message ?? e}` }], isError: true };
      }
    });
  }
  for (const r of resources(deps)) {
    server.registerResource(r.name, r.uri, { title: r.title, description: r.description, mimeType: 'application/json' }, async (uri) => ({
      contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(r.read(), null, 1) }],
    }));
  }
  server.registerResource('runs-latest', 'wrkr://runs/latest', { title: 'Latest runs', description: 'The latest run of each check in this project (.wrkr/runs, wrkr.report/v1)', mimeType: 'application/json' }, async (uri) => {
    const { listRuns } = await import('./runs.js');
    const latest = {};
    for (const r of listRuns(deps.root)) latest[r.check] = r;
    return { contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(latest, null, 1) }] };
  });
  server.registerResource('config', 'wrkr://config', { title: 'Effective config', description: 'The .wrkr.yml of this project with the defaults, and any problems in it', mimeType: 'application/json' }, async (uri) => {
    const { loadConfig } = await import('#config');
    const c = loadConfig(deps.root);
    return { contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify({ file: c.file, dialect: c.dialect, effective: c.effective, warnings: c.warnings, errors: c.errors }, null, 1) }] };
  });
  return server;
}

export async function mcpCommand() {
  // stdout is the protocol: anything the engine prints goes to stderr instead.
  console.log = console.info = console.debug = (...a) => console.error(...a);
  const server = createServer();
  await server.connect(new StdioServerTransport());
  process.stderr.write(`wrkr ${VERSION}: MCP server ready on stdio\n`);
}
