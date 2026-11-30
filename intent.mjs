#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { parseArgs, promisify } from 'node:util';

const invoke = promisify(execFile);
const help = `Usage: intent [--json] [--host local] <command>

  host list
  workspace list [--query TEXT] [--limit N] [--cursor TOKEN]
  workspace show WORKSPACE_ID
  agent list --workspace WORKSPACE_ID [--limit N] [--cursor TOKEN]
  agent result AGENT_ID --workspace WORKSPACE_ID
  note list --workspace WORKSPACE_ID [--limit N] [--cursor TOKEN]

Requires a running local Intent daemon and intentd on PATH.`;

class CliError extends Error {
  constructor(code, message, exitCode) {
    super(message);
    this.code = code;
    this.exitCode = exitCode;
  }
}

function usage(message) {
  throw new CliError('usage', message, 2);
}

async function rpc(method, params) {
  try {
    const { stdout } = await invoke('intentd', ['call', method, '--params', JSON.stringify(params)], {
      timeout: 15000,
      maxBuffer: 8 * 1024 * 1024,
    });
    return JSON.parse(stdout);
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new CliError('unavailable', 'Install Intent and make intentd available on PATH.', 4);
    }
    let fault;
    try {
      fault = JSON.parse(error.stderr ?? '');
    } catch {
      // Transport failures do not have a JSON-RPC error body.
    }
    if (fault?.code === -32003) {
      throw new CliError('permission_denied', 'The daemon denied this operation.', 3);
    }
    if (fault && fault.data?.code !== 'daemon-not-ready') {
      throw new CliError('operation_failed', fault.message ?? 'The daemon rejected the request.', 1);
    }
    throw new CliError('unavailable', 'Could not read from the local Intent daemon. Check intentd status.', 4);
  }
}

function workspaceFields({ id, title, repositoryName, branch, status, displayStatus, statusMessage }) {
  return { id, title, repositoryName, branch, state: displayStatus ?? status, statusMessage };
}

function agentFields({ id, name, status, turnInFlight }) {
  return { id, name, state: status, turnInFlight };
}

const commands = {
  'host list': { read: async () => ({ hosts: [{ id: 'local', transport: 'local socket' }] }) },
  'workspace list': {
    flags: ['query', 'limit', 'cursor'],
    async read({ query, limit, cursor }) {
      const workspaces = [];
      let nextCursor = cursor;
      const needle = query?.toLowerCase();
      do {
        const page = await rpc('workspace.list', { limit: limit - workspaces.length, nextToken: nextCursor });
        for (const row of page.workspaces) {
          const labels = [row.id, row.title, row.repositoryName, row.branch];
          if (!needle || labels.some(label => label?.toLowerCase().includes(needle))) {
            workspaces.push(workspaceFields(row));
          }
        }
        if (page.nextToken && page.nextToken === nextCursor) {
          throw new CliError('operation_failed', 'The workspace cursor did not advance.', 1);
        }
        nextCursor = page.nextToken;
      } while (needle && nextCursor && workspaces.length < limit);
      return { workspaces, nextCursor: nextCursor ?? null };
    },
  },
  'workspace show': {
    needsId: true,
    async read(_, workspaceId) {
      const { workspace } = await rpc('workspace.get', { workspaceId });
      return workspaceFields(workspace);
    },
  },
  'agent list': {
    flags: ['workspace', 'limit', 'cursor'],
    async read({ workspace, limit, cursor }) {
      const { agents, nextToken } = await rpc('agent.list', { workspaceId: workspace, limit, nextToken: cursor });
      return { agents: agents.map(agentFields), nextCursor: nextToken ?? null };
    },
  },
  'agent result': {
    flags: ['workspace'],
    needsId: true,
    async read({ workspace }, agentId) {
      const { agent } = await rpc('agent.get', { workspaceId: workspace, agentId });
      const preview = typeof agent.lastAgentResponse === 'string' ? agent.lastAgentResponse : null;
      return { ...agentFields(agent), preview: preview?.slice(0, 8000) ?? null, previewMayBeLive: true };
    },
  },
  'note list': {
    flags: ['workspace', 'limit', 'cursor'],
    async read({ workspace, limit, cursor }) {
      const { notes, nextToken } = await rpc('note.list', {
        workspaceId: workspace, projection: 'slim', limit, nextToken: cursor,
      });
      return { notes: notes.map(({ id, title }) => ({ id, title })), nextCursor: nextToken ?? null };
    },
  },
};

function clean(value) {
  return String(value ?? '').replace(/[\p{Cc}\p{Cf}]/gu, ' ');
}

function print(data) {
  const list = Object.values(data).find(Array.isArray);
  if (list) {
    if (!list.length) console.log('No matches on this page.');
    else {
      const columns = Object.keys(list[0]);
      const rows = [columns.map(key => key.toUpperCase()), ...list.map(row => columns.map(key => clean(row[key])))];
      const widths = columns.map((_, index) => Math.max(...rows.map(row => row[index].length)));
      for (const row of rows) console.log(row.map((value, index) => value.padEnd(widths[index])).join('  ').trimEnd());
    }
    if (data.nextCursor) console.log(`Next cursor: ${clean(data.nextCursor)}`);
    return;
  }
  for (const [label, value] of Object.entries(data)) {
    if (value != null) console.log(`${label}: ${String(value).split('\n').map(clean).join('\n')}`);
  }
}

const args = process.argv.slice(2);
const json = args.includes('--json');
let host = null;
try {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      json: { type: 'boolean' }, help: { type: 'boolean' }, version: { type: 'boolean' },
      host: { type: 'string' }, query: { type: 'string' }, workspace: { type: 'string' },
      limit: { type: 'string' }, cursor: { type: 'string' },
    },
  });
  host = values.host ?? process.env.INTENT_HOST ?? 'local';
  if (values.help || values.version || !args.length) {
    const { readFile } = await import('node:fs/promises');
    const { version } = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'));
    const data = values.version ? { version } : { help };
    console.log(json ? JSON.stringify({ schemaVersion: 1, host, data }) : Object.values(data)[0]);
  } else {
    if (host !== 'local') usage('This prototype supports only --host local.');
    const [group, action, id, ...extra] = positionals;
    const command = commands[`${group} ${action}`];
    if (!command || Boolean(id) !== Boolean(command.needsId) || extra.length) usage(help);
    for (const flag of ['workspace', 'query', 'limit', 'cursor']) {
      if (values[flag] !== undefined && !command.flags?.includes(flag)) usage(`Unexpected --${flag}.`);
    }
    if (command.flags?.includes('workspace') && !values.workspace) usage('--workspace is required.');
    const limit = Number(values.limit ?? 20);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) usage('--limit must be an integer from 1 to 100.');
    const data = await command.read({ ...values, limit }, id);
    if (json) console.log(JSON.stringify({ schemaVersion: 1, host, data }));
    else print(data);
  }
} catch (error) {
  const failure = error instanceof CliError ? error
    : error.code?.startsWith('ERR_PARSE_ARGS') ? new CliError('usage', error.message, 2)
      : new CliError('operation_failed', 'Unexpected CLI failure.', 1);
  process.exitCode = failure.exitCode;
  if (json) console.log(JSON.stringify({ schemaVersion: 1, host, error: { code: failure.code, message: failure.message } }));
  else console.error(failure.message.split('\n').map(clean).join('\n'));
}
