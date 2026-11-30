#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs, promisify } from 'node:util';

const invoke = promisify(execFile);
const paging = '[--limit N] [--cursor TOKEN]';
const workspaceListLimit = 1000;
const pageLimit = 100;
const promptInput = '(--prompt-file PATH | --stdin)';
const promptHelp = 'Read up to 16 KiB from a file or pipe. Use non-secret prompts because intentd receives the text in process arguments.';
const commandHelp = {
  'host list': ['Show available hosts.'],
  'workspace list': ['Find workspaces.', `[--query TEXT] ${paging}`,
    `Search by title, ID, repository name, or branch. Fetches up to ${workspaceListLimit} matches automatically. Use --limit for fewer results.

  --group-by repo|state          Group the returned workspaces.
  --sort title|repo|state|newest|oldest
                                Sort the returned workspaces within each group.

Example: intent workspace list --group-by repo --sort title`],
  'workspace show': ['Show workspace details.', 'WORKSPACE_ID'],
  'agent list': ['List agents in a workspace.', `--workspace WORKSPACE_ID ${paging}`],
  'agent start': ['Start an agent with a prompt.', `--workspace WORKSPACE_ID ${promptInput} [--request-id ID]`,
    `${promptHelp}\n--request-id protects agent creation only. Inspect the agent before retrying a start.`],
  'agent send': ['Send a follow-up to an agent.', 'AGENT_ID --workspace WORKSPACE_ID (MESSAGE | --prompt-file PATH | --stdin)',
    `Messages queue behind active work. ${promptHelp}

Example: intent agent send ag_456 --workspace ws_123 "Include the test results."`],
  'agent result': ['Show an agent response.', 'AGENT_ID --workspace WORKSPACE_ID [--wait] [--timeout SECONDS]',
    'Use --wait for the latest persisted response after active and queued work settles. The default wait timeout is 300 seconds.'],
  'note list': ['List notes in a workspace.', `--workspace WORKSPACE_ID ${paging}`],
  'note show': ['Read a workspace note.', 'NOTE_ID --workspace WORKSPACE_ID [--offset BYTES]',
    'Shows up to 64 KiB of Markdown. If more text is available, use the reported offset to continue.'],
};

const commandList = Object.entries(commandHelp)
  .map(([name, [description]]) => `  ${name.padEnd(17)}${description}`).join('\n');
const help = `Find workspaces and work with agents on your local Intent host.

Usage: intent [options] <command>

Commands
${commandList}

Options
  --json           Print machine-readable JSON.
  --host local     Select the local host (default).
  --version        Print the CLI version.
  -h, --help       Show help for a group or command.

Examples
  intent workspace list --query billing
  intent agent start --workspace ws_123 --prompt-file brief.txt
  printf '%s\\n' 'Include the test results.' | intent agent send ag_456 --workspace ws_123 --stdin

Workspace and agent operations require a running local daemon and intentd on PATH.`;

function formatHelp(positionals) {
  const name = positionals.slice(0, 2).join(' ');
  const entry = commandHelp[name];
  if (!entry) {
    const [group] = positionals;
    const subcommands = Object.entries(commandHelp)
      .filter(([command]) => command.startsWith(`${group} `))
      .map(([command, [description]]) => `  ${command.slice(group.length + 1).padEnd(9)}${description}`);
    if (!subcommands.length) return help;
    return [
      `Usage: intent ${group} <command> [options]`,
      `Commands\n${subcommands.join('\n')}`,
      `Run intent ${group} <command> -h for command options.`,
    ].join('\n\n');
  }
  const [description, syntax, details] = entry;
  return [description, `Usage: intent ${name}${syntax ? ` ${syntax}` : ''} [--json]`, details]
    .filter(Boolean).join('\n\n');
}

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

async function rpc(method, params, timeout = 15000) {
  try {
    const { stdout } = await invoke('intentd', ['call', method, '--params', JSON.stringify(params)], {
      timeout,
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
    const cause = /(?:Operation not permitted|Permission denied|Connection refused|No such file or directory|Access is denied)/i
      .exec(error.stderr ?? '')?.[0];
    const failure = new CliError('unavailable', 'Could not reach the local Intent daemon. Check intentd status.', 4);
    if (cause) failure.details = { cause };
    throw failure;
  }
}

function workspaceFields({ id, title, repositoryName, branch, status, displayStatus, statusMessage }) {
  return { id, title, repositoryName, branch, state: displayStatus ?? status, statusMessage };
}

const workspaceGroupFields = { repo: 'repositoryName', state: 'state' };
const workspaceSortFields = { ...workspaceGroupFields, title: 'title', newest: 'createdAt', oldest: 'createdAt' };
const workspaceCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

function compareWorkspaces(left, right, field, descending = false) {
  if (!field) return 0;
  const a = left[field];
  const b = right[field];
  if (!a || !b) return Number(!a) - Number(!b);
  if (field === 'createdAt') {
    return (Date.parse(a) - Date.parse(b)) * (descending ? -1 : 1) || 0;
  }
  return workspaceCollator.compare(a, b);
}

function agentFields({ id, name, status, turnInFlight }) {
  return { id, name, state: status, turnInFlight };
}

async function readPrompt({ stdin, 'prompt-file': path }, message) {
  if (message !== undefined) {
    if (stdin || path !== undefined) usage('Choose one of MESSAGE, --prompt-file, or --stdin.');
    if (!message.trim()) usage('Prompt must contain text.');
    if (Buffer.byteLength(message) > 16 * 1024) usage('Prompt must be at most 16 KiB.');
    return message;
  }
  if (Boolean(stdin) === Boolean(path)) usage('Choose one prompt input. Run the command with -h for options.');
  if (stdin && process.stdin.isTTY) usage('Pipe a prompt into --stdin or use --prompt-file.');
  const chunks = [];
  let bytes = 0;
  try {
    for await (const chunk of stdin ? process.stdin : createReadStream(path)) {
      bytes += chunk.length;
      if (bytes > 16 * 1024) usage('Prompt must be at most 16 KiB.');
      chunks.push(chunk);
    }
  } catch (error) {
    if (error instanceof CliError) throw error;
    usage('Could not read the prompt.');
  }
  const prompt = Buffer.concat(chunks).toString('utf8');
  if (!prompt.trim()) usage('Prompt must contain text.');
  return prompt;
}

async function sendPrompt(workspaceId, agentId, content) {
  const messageId = randomUUID();
  try {
    const result = await rpc('agent.sendMessage', { workspaceId, agentId, content, messageId });
    if (result.success !== true) {
      throw new CliError('operation_failed', 'The daemon did not accept the prompt.', 1);
    }
    return {
      workspaceId, agentId, state: result.queued ? 'queued' : 'accepted',
      messageId: result.queuedMessage?.id ?? result.messageId ?? messageId,
      turnId: result.turnId,
    };
  } catch (error) {
    const unknown = error.code === 'unavailable';
    error.details = { ...error.details, workspaceId, agentId, messageId, submission: unknown ? 'unknown' : 'failed' };
    if (unknown) error.message = 'Prompt delivery is unknown. Inspect the agent before sending again.';
    throw error;
  }
}

async function waitForResult(params, timeout) {
  const deadline = performance.now() + timeout * 1000;
  const timedOut = () => new CliError('wait_timeout', 'Timed out waiting for a completed agent response.', 1);
  async function read(method, options = {}) {
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) throw timedOut();
    try {
      return await rpc(method, { ...params, ...options }, Math.min(15000, remaining));
    } catch (error) {
      if (performance.now() >= deadline) throw timedOut();
      throw error;
    }
  }
  while (performance.now() < deadline) {
    const { queueLength } = await read('agent.getQueue', { limit: 1 });
    const { agent } = await read('agent.get');
    if (['failed', 'error', 'interrupted', 'cancelled'].includes(agent.status)) {
      throw new CliError('turn_failed', `Agent turn ended with status ${agent.status}.`, 1);
    }
    if (queueLength === 0 && agent.turnInFlight === false) {
      const history = await read('agent.getConversation', { limit: 2 });
      const latest = history.messages.slice().reverse().find(row => ['user', 'assistant'].includes(row.role));
      if (history.turnInFlight === false && latest?.role === 'assistant') {
        if (latest.metadata?.interruptReason || latest.metadata?.finishReason) {
          throw new CliError('turn_failed', 'The latest agent response ended abnormally.', 1);
        }
        const response = (latest.contentBlocks ?? [])
          .filter(block => block.type === 'text').map(block => block.text).join('\n');
        return { ...agentFields(agent), messageId: latest.id, response };
      }
    }
    const remaining = deadline - performance.now();
    if (remaining > 0) await delay(Math.min(1000, remaining));
  }
  throw timedOut();
}

const commands = {
  'host list': { read: async () => ({ hosts: [{ id: 'local', transport: 'local socket' }] }) },
  'workspace list': {
    flags: ['query', 'limit', 'cursor', 'group-by', 'sort'],
    async read({ query, limit, cursor, 'group-by': group, sort }) {
      if (group !== undefined && !Object.hasOwn(workspaceGroupFields, group)) usage('--group-by must be repo or state.');
      if (sort !== undefined && !Object.hasOwn(workspaceSortFields, sort)) {
        usage('--sort must be title, repo, state, newest, or oldest.');
      }
      const workspaces = [];
      let nextCursor = cursor;
      const seenCursors = new Set([cursor]);
      const needle = query?.toLowerCase();
      do {
        const page = await rpc('workspace.list', {
          limit: Math.min(pageLimit, limit - workspaces.length),
          nextToken: nextCursor,
        });
        for (const row of page.workspaces) {
          const labels = [row.id, row.title, row.repositoryName, row.branch];
          if (!needle || labels.some(label => label?.toLowerCase().includes(needle))) {
            workspaces.push({ ...workspaceFields(row), createdAt: row.createdAt });
          }
        }
        if (page.nextToken && seenCursors.has(page.nextToken)) {
          throw new CliError('operation_failed', 'The workspace cursor did not advance.', 1);
        }
        nextCursor = page.nextToken;
        seenCursors.add(nextCursor);
      } while (nextCursor && workspaces.length < limit);
      if (group || sort) {
        workspaces.sort((a, b) =>
          compareWorkspaces(a, b, workspaceGroupFields[group]) ||
          compareWorkspaces(a, b, workspaceSortFields[sort], sort === 'newest'));
      }
      return { workspaces: workspaces.map(({ createdAt, ...workspace }) => workspace), nextCursor: nextCursor ?? null };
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
    flags: ['workspace', 'wait', 'timeout'],
    needsId: true,
    async read({ workspace, wait, timeout }, agentId) {
      if (timeout !== undefined && !wait) usage('--timeout requires --wait.');
      if (wait) {
        const seconds = Number(timeout ?? 300);
        if (!Number.isSafeInteger(seconds) || seconds < 1) usage('--timeout must be a positive number of seconds.');
        return waitForResult({ workspaceId: workspace, agentId }, seconds);
      }
      const { agent } = await rpc('agent.get', { workspaceId: workspace, agentId });
      const preview = typeof agent.lastAgentResponse === 'string' ? agent.lastAgentResponse : null;
      return { ...agentFields(agent), preview: preview?.slice(0, 8000) ?? null, previewMayBeLive: true };
    },
  },
  'agent start': {
    flags: ['workspace', 'prompt-file', 'stdin', 'request-id'],
    async read(values) {
      const content = await readPrompt(values);
      const workspaceId = values.workspace;
      const requestId = values['request-id'] ?? randomUUID();
      if (!requestId.trim()) usage('--request-id must contain text.');
      let created;
      try {
        created = await rpc('agent.create', { workspaceId, idempotencyKey: requestId });
      } catch (error) {
        error.details = { ...error.details, workspaceId, requestId };
        if (error.code === 'unavailable') {
          error.message = 'Agent creation outcome is unknown. Inspect the workspace before retrying.';
        }
        throw error;
      }
      try {
        return { ...await sendPrompt(workspaceId, created.agent.id, content), requestId };
      } catch (error) {
        error.details = { ...error.details, workspaceId, agentId: created.agent?.id, requestId };
        throw error;
      }
    },
  },
  'agent send': {
    flags: ['workspace', 'prompt-file', 'stdin'],
    needsId: true,
    acceptsMessage: true,
    async read(values, agentId, message) {
      return sendPrompt(values.workspace, agentId, await readPrompt(values, message));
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
  'note show': {
    flags: ['workspace', 'offset'],
    needsId: true,
    async read({ workspace, offset }, noteId) {
      const contentOffset = offset === undefined ? undefined : Number(offset);
      if (offset !== undefined && (!/^\d+$/.test(offset) || !Number.isSafeInteger(contentOffset) || contentOffset < 1)) {
        usage('--offset must be a positive byte offset.');
      }
      const { note } = await rpc('note.get', {
        workspaceId: workspace, noteId, maxContentBytes: 65536, contentOffset,
      });
      return { id: note.id, title: note.title, content: note.content, nextContentOffset: note.nextContentOffset ?? null };
    },
  },
};

function clean(value) {
  return String(value ?? '').replace(/[\p{Cc}\p{Cf}]/gu, ' ');
}

function printWorkspaces(workspaces) {
  const width = process.stdout.columns || 80;
  const rows = workspaces.map(({ title, id, state }) => [
    clean(id), clean(state).replaceAll('_', ' '), clean(title) || 'Untitled workspace',
  ]);
  const idWidth = Math.max(2, ...rows.map(([id]) => id.length));
  const stateWidth = Math.max(5, ...rows.map(([, state]) => state.length));
  const titleWidth = width - idWidth - stateWidth - 4;
  if (titleWidth < 16) {
    for (const [id, state, title] of rows) {
      console.log(`${title}\n  ${id}${state ? ` · ${state}` : ''}\n`);
    }
    return;
  }

  const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  console.log(`${'ID'.padEnd(idWidth)}  ${'STATE'.padEnd(stateWidth)}  WORKSPACE`);
  for (const [id, state, title] of rows) {
    let text = '';
    let columns = 0;
    for (const { segment } of graphemes.segment(title)) {
      const cells = /^[ -~]$/.test(segment) ? 1 : 2;
      if (columns + cells >= titleWidth) {
        text += '…';
        break;
      }
      text += segment;
      columns += cells;
    }
    console.log(`${id.padEnd(idWidth)}  ${state.padEnd(stateWidth)}  ${text}`);
  }
}

function print(data, groupBy, commandName) {
  if (commandName === 'agent result' && Object.hasOwn(data, 'response')) {
    console.log(data.response.split('\n').map(clean).join('\n'));
    return;
  }
  if (commandName === 'note show') {
    console.log(`${clean(data.title)}\n\n${data.content.split('\n').map(line => line.split('\t').map(clean).join('\t')).join('\n')}`);
    if (data.nextContentOffset !== null) console.error(`\nMore content available. Continue with --offset ${data.nextContentOffset}.`);
    return;
  }
  const list = Object.values(data).find(Array.isArray);
  if (list) {
    if (!list.length) console.log('No matches on this page.');
    else if (data.workspaces && groupBy) {
      const field = workspaceGroupFields[groupBy];
      const groups = new Map();
      for (const workspace of data.workspaces) {
        const key = workspace[field] || '';
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(workspace);
      }
      let separator = '';
      for (const [key, workspaces] of groups) {
        const heading = groupBy === 'state' ? clean(key).replaceAll('_', ' ') : clean(key);
        console.log(`${separator}${heading || (groupBy === 'repo' ? 'No repository' : 'Unknown state')}`);
        printWorkspaces(workspaces);
        separator = '\n';
      }
    } else if (data.workspaces) printWorkspaces(data.workspaces);
    else {
      const columns = Object.keys(list[0]);
      const rows = [columns.map(key => key.toUpperCase()), ...list.map(row => columns.map(key => clean(row[key])))];
      const widths = columns.map((_, index) => Math.max(...rows.map(row => row[index].length)));
      for (const row of rows) console.log(row.map((value, index) => value.padEnd(widths[index])).join('  ').trimEnd());
    }
    if (data.nextCursor) {
      if (data.workspaces) console.log('\nMore workspaces available. Use --json to get the next cursor.');
      else console.log(`Next cursor: ${clean(data.nextCursor)}`);
    }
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
      json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' }, version: { type: 'boolean' },
      host: { type: 'string' }, query: { type: 'string' }, workspace: { type: 'string' },
      limit: { type: 'string' }, cursor: { type: 'string' },
      'prompt-file': { type: 'string' }, stdin: { type: 'boolean' }, 'request-id': { type: 'string' },
      'group-by': { type: 'string' }, sort: { type: 'string' },
      offset: { type: 'string' },
      wait: { type: 'boolean' }, timeout: { type: 'string' },
    },
  });
  host = values.host ?? process.env.INTENT_HOST ?? 'local';
  if (values.help || values.version || !args.length) {
    const { readFile } = await import('node:fs/promises');
    const { version } = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'));
    const data = values.version ? { version } : { help: formatHelp(positionals) };
    console.log(json ? JSON.stringify({ schemaVersion: 1, host, data }) : Object.values(data)[0]);
  } else {
    if (host !== 'local') usage('This prototype supports only --host local.');
    const [group, action, id, message, ...extra] = positionals;
    const command = commands[`${group} ${action}`];
    if (!command || Boolean(id) !== Boolean(command.needsId) ||
        (message !== undefined && !command.acceptsMessage) || extra.length) usage(formatHelp(positionals));
    for (const flag of ['workspace', 'query', 'limit', 'cursor', 'prompt-file', 'stdin', 'request-id', 'group-by', 'sort', 'offset', 'wait', 'timeout']) {
      if (values[flag] !== undefined && !command.flags?.includes(flag)) usage(`Unexpected --${flag}.`);
    }
    if (command.flags?.includes('workspace') && !values.workspace) usage('--workspace is required.');
    const isWorkspaceList = group === 'workspace' && action === 'list';
    const maxLimit = isWorkspaceList ? workspaceListLimit : pageLimit;
    const limit = Number(values.limit ?? (isWorkspaceList ? workspaceListLimit : 20));
    if (!Number.isInteger(limit) || limit < 1 || limit > maxLimit) {
      usage(`--limit must be an integer from 1 to ${maxLimit}.`);
    }
    const data = await command.read({ ...values, limit }, id, message);
    if (json) console.log(JSON.stringify({ schemaVersion: 1, host, data }));
    else print(data, values['group-by'], `${group} ${action}`);
  }
} catch (error) {
  const failure = error instanceof CliError ? error
    : error.code?.startsWith('ERR_PARSE_ARGS') ? new CliError('usage', error.message, 2)
      : new CliError('operation_failed', 'Unexpected CLI failure.', 1);
  process.exitCode = failure.exitCode;
  if (json) console.log(JSON.stringify({ schemaVersion: 1, host, error: {
    code: failure.code, message: failure.message, details: failure.details,
  } }));
  else {
    console.error(failure.message.split('\n').map(clean).join('\n'));
    for (const [key, value] of Object.entries(failure.details ?? {})) {
      if (value != null) console.error(`${key}: ${clean(value)}`);
    }
  }
}
