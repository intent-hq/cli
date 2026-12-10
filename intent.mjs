#!/usr/bin/env node
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { CliError, clean, usage } from './errors.mjs';
import { DaemonClient, resolveSocketPath } from './transport.mjs';
import {
  PAGE_LIMIT,
  WORKSPACE_LIST_LIMIT,
  listWorkspacePages,
  resolveWorkspace,
  workspaceFields,
} from './context.mjs';
import {
  agentFields,
  captureWaitBaseline,
  extractAgentAttention,
  formatConversationEntries,
  sendPrompt,
  waitForResult,
} from './agent.mjs';
import { print, workspaceGroupFields } from './format.mjs';
import {
  listConfiguredHosts,
  normalizeFingerprint,
  parsePairingUri,
  removeRemoteHost,
  resolveHostProfile,
  resolveSelectedHostId,
  saveRemoteHost,
  setDefaultHost,
  validateHostName,
} from './hosts.mjs';
import {
  expandUserPath,
  findBranchWorktree,
  inspectDirectory,
  resolvePrContextLink,
  runNewWorkspaceWizard,
  textPrompt,
} from './prompt.mjs';

const MAX_TEXT_BYTES = 512 * 1024;
const PAGING = '[--limit N] [--cursor TOKEN]';
const TASK_STATUSES = new Set([
  'not_started', 'waiting', 'discussion_needed', 'blocked',
  'in_progress', 'review_required', 'complete', 'cancelled',
]);
const WORKSPACE_SORT_FIELDS = {
  ...workspaceGroupFields,
  title: 'title',
  newest: 'createdAt',
  oldest: 'createdAt',
};
const workspaceCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

const commandHelp = {
  new: ['Create a workspace interactively from a directory.', '[DIR] [--provider NAME] [--specialist ID] [--model NAME] [--effort LEVEL] [--title TEXT] [--base REF] [--branch NAME] [--pr NUM|URL] [--prompt TEXT | --prompt-file PATH | --stdin] [--plain-folder] [--skip-isolation] [--wait] [--timeout SECONDS]',
    `Confirms the working directory (isolated git worktree, in-place repo, or plain folder), lets you pick provider and specialist with arrow keys, and prompts for an optional initial task.

  --pr NUM|URL      Link a GitHub PR at creation (defaults --branch/--base from the PR head/base).
  --plain-folder    Treat the directory as a non-git folder (no worktree, branch, or PR linkage).
  --skip-isolation  Work directly inside the git checkout instead of creating a separate worktree.
  --wait            Wait for the initial agent turn to finish (requires a prompt).

JSON data: { workspace, initialAgent?, result? }`],
  status: ['Show current workspace overview (or active workspaces when outside a worktree).', '[--workspace ID]',
    `Infers the workspace from the current directory or INTENT_WORKSPACE when --workspace is omitted.
Outside a workspace worktree, lists active workspaces for the current repository (or host) instead of failing.

JSON data (in workspace):  { inWorkspace: true, workspaceSource, workspace, tasks, tokenUsage, agents, scripts }
JSON data (outside):       { inWorkspace: false, workspaceSource: "none", repoName?, workspaces, hint }`],
  inbox: ['Show agents and workspaces waiting on you.', '[--limit N]',
    `Lists pending questions, attention/blocker requests, agent errors, unread/review-required workspaces, and currently active streams.

JSON data: { attention: [...], activeStreams: [...] }`],
  search: ['Search notes and agent transcripts.', 'QUERY [--workspace ID] [--type all|notes|messages] [--limit N]',
    `Searches across all workspaces by default, softly boosting the current workspace when detected.

JSON data: { query, type, results: [...] }`],
  spec: ['Read the workspace Spec note.', '[--workspace ID] [--offset BYTES]',
    `Shortcut for \`intent note show spec\`. Reads up to 64 KiB of Markdown per call.

JSON data: { workspaceId, id, title, content, nextContentOffset }`],
  'host list': ['Show local and paired remote hosts.', '',
    'JSON data: { defaultHost, hosts: [{ id, default, transport, endpoint, fingerprint, credentialStorage? }] }'],
  'host pair': ['Pair a remote Intent daemon over pinned WSS (with optional Tailcat tunnel).', 'NAME [--stdin] [--address HOST] [--tc ADDR] [--port PORT] [--fingerprint SHA256] [--use]',
    `Prompts securely (or reads --stdin) for an intent://pair?... URI from \`intentd pair\` on the remote host.
Verifies the TLS SHA-256 certificate fingerprint before sending credentials and stores the token securely.
If the URI carries \`tc=\` (Tailcat tunnel address), the CLI saves it and falls back to Tailcat when direct addresses are unreachable (auto-locating or lazy-downloading a checksum-verified tailcat binary).
For manual pairing, pass --address (and/or --tc), --port, and --fingerprint, then provide the token via prompt or --stdin.

JSON data: { id, host, hosts, port, endpoint, tailcat, connectedVia, fingerprint, credentialStorage, default, principal? }`],
  'host use': ['Set the default host (local or a paired host).', 'NAME',
    'JSON data: { defaultHost }'],
  'host remove': ['Remove a paired remote host and delete its credential.', 'NAME',
    'JSON data: { removed, defaultHost, resetDefaultToLocal }'],
  'specialist list': ['List available specialists on the selected host.', '[--provider NAME]',
    `Lists non-hidden specialists (pass --provider to see each specialist's resolved model for that provider).
Pass --specialist <ID> (or "general" for no specialist role) to \`agent start\`, \`workspace create\`, or \`new\`.

JSON data: { specialists: [{ id, name, description, resolvedModel, resolvedProvider }] }`],
  'workspace list': ['Find workspaces.', `[--query TEXT] [--state STATE] [--repo NAME] [--active] ${PAGING}`,
    `Search by title, ID, repository name, or branch. Fetches full daemon pages up to ${WORKSPACE_LIST_LIMIT} matches.

  --active                       Exclude archived workspaces.
  --state STATE                  Filter by display state or status (e.g. in_progress, active, archived).
  --repo NAME                    Filter by repository name (substring match).
  --group-by repo|state          Group the returned workspaces.
  --sort title|repo|state|newest|oldest
                                 Sort workspaces within each group.

JSON data: { workspaces: [...], nextCursor }`],
  'workspace show': ['Show workspace details.', '[WORKSPACE_ID]',
    `Infers the workspace from the current directory or INTENT_WORKSPACE when WORKSPACE_ID is omitted.

JSON data: { id, title, repositoryName, branch, state, status, activity, attention, archived, statusMessage, worktreePath, activePullRequest }`],
  'workspace create': ['Create a workspace for a local repo or folder.', '[--repo-path PATH] [--title TEXT] [--base REF] [--branch NAME] [--pr NUM|URL] [--provider NAME] [--specialist ID] [--model NAME] [--effort LEVEL] [--prompt TEXT | --prompt-file PATH | --stdin] [--plain-folder] [--skip-isolation] [--wait] [--timeout SECONDS]',
    `Creates an isolated git worktree by default (or a plain-folder workspace if the path is not a git repo).
Without --repo-path in an interactive terminal, launches the guided creation wizard (same as \`intent new\`).
An initial agent is created only when --prompt/--prompt-file/--stdin or an agent flag (--provider/--specialist/--model/--effort) is supplied; without a prompt, no turn starts automatically.

  --plain-folder    Treat the path as an ordinary folder with no git worktree, branch, or PR linkage.
  --skip-isolation  Use the existing git checkout in place instead of creating a new worktree.
  --pr NUM|URL      Link a GitHub PR (e.g. 1149 or https://github.com/owner/repo/pull/1149); defaults --branch/--base to the PR head/base.
  --specialist ID   Validate and assign a specialist (run \`intent specialist list\` to inspect IDs).
  --wait            Wait for the initial agent turn to finish (requires a prompt).

JSON data: { workspace, initialAgent?, result? }`],
  'workspace archive': ['Archive a workspace and stop active work.', '[WORKSPACE_ID]',
    'Stops active agent turns, hooks, PR monitors, and scripts, and marks the workspace archived.\n\nJSON data: { id, title, archived, status, ... }'],
  'agent list': ['List agents in a workspace.', `[--workspace ID] ${PAGING}`,
    'JSON data: { workspaceId, agents: [{ id, name, state, turnInFlight, provider, model, specialist, attention?, lastMessageId? }], nextCursor }'],
  'agent start': ['Create a new agent and run its first prompt.', '[MESSAGE] [--workspace ID] [--prompt-file PATH | --stdin] [--specialist ID] [--model NAME] [--provider NAME] [--effort LEVEL] [--name NAME] [--request-id ID] [--wait] [--timeout SECONDS]',
    `Creates a new agent using the workspace's default provider/model (unless overridden) and immediately submits the prompt (up to 512 KiB) as its first turn.
Returns the agent ID and submission receipt immediately unless --wait is passed.
Run \`intent specialist list\` to see valid --specialist IDs.

  --request-id ID   Idempotency key for agent creation only; inspect the workspace before retrying after unknown delivery.
  --wait            Wait until the first turn finishes or pauses for input/attention (default timeout: 300s).

JSON data (default): { workspaceId, agentId, state, messageId, turnId, requestId }
JSON data (--wait):  { id, name, state, outcome, messageId, response, completionReport?, attentionDetails?, requestId, turnId }`],
  'agent send': ['Send a follow-up to an agent.', 'AGENT_ID [MESSAGE] [--workspace ID] [--prompt-file PATH | --stdin] [--wait] [--timeout SECONDS]',
    `Sends a follow-up message (queues automatically if the agent is busy).
With --wait, captures the pre-send baseline so it waits for the new turn rather than returning an earlier reply.

JSON data (default): { workspaceId, agentId, state, messageId, turnId }
JSON data (--wait):  { id, name, state, outcome, messageId, response, completionReport?, attentionDetails?, turnId }`],
  'agent result': ['Show an agent response or wait for completion.', 'AGENT_ID [--workspace ID] [--wait] [--timeout SECONDS] [--after-message-id ID]',
    `Without --wait, returns the daemon's current preview (up to 8 KiB, may be live).
With --wait, waits for active/queued work to settle and returns the persisted response plus pending questions, blockers, proposals, or completion reports.

JSON data (default): { id, name, state, turnInFlight, preview, previewMayBeLive, completionReport?, attentionDetails? }
JSON data (--wait):  { id, name, state, outcome, messageId, response, completionReport?, attentionDetails? }`],
  'agent logs': ['Show recent conversation messages.', 'AGENT_ID [--workspace ID] [--limit N] [--tools]',
    'Reads bounded persisted user/assistant turns. Pass --tools to list tool call names per turn.\n\nJSON data: { workspaceId, agentId, turnInFlight, totalMessages, messages: [{ id, role, createdAt, text, toolCalls? }] }'],
  'agent stop': ['Stop an active agent.', 'AGENT_ID [--workspace ID]',
    'Gracefully interrupts an in-flight agent turn.\n\nJSON data: { workspaceId, agentId, stopped }'],
  'note list': ['List notes in a workspace.', `[--workspace ID] ${PAGING}`,
    'JSON data: { workspaceId, notes: [{ id, title }], nextCursor }'],
  'note show': ['Read a workspace note.', 'NOTE_ID [--workspace ID] [--offset BYTES]',
    `Shows up to 64 KiB of Markdown. If truncated, use the returned nextContentOffset with --offset to continue.

JSON data: { workspaceId, id, title, content, nextContentOffset }`],
  'note add': ['Append (or prepend) content to a workspace note.', 'NOTE_ID [TEXT] [--workspace ID] [--file PATH | --stdin] [--heading TEXT] [--position end|start]',
    `Appends Markdown without overwriting existing content (use --position start to prepend, or \`intent note set\` to replace the entire note).
Any \`@@@task\` blocks in the added Markdown auto-convert into linked task notes.

JSON data: { workspaceId, noteId, ok, convertedTasks }`],
  'note set': ['Replace the full content of a workspace note.', 'NOTE_ID [TEXT] [--workspace ID] [--file PATH | --stdin] [--force] [--expected-version REV]',
    `Replaces the entire note content (unlike \`note add\`, which appends).
By default, the daemon guards against shrinking a note by more than 50%; pass --force to confirm intentional large reductions.
Pass --expected-version REV to enable three-way merge against concurrent edits.

JSON data: { workspaceId, noteId, title, rev, ok, convertedTasks }`],
  'task list': ['List task notes in a workspace.', `[--workspace ID] [--status STATUS] ${PAGING}`,
    'JSON data: { workspaceId, tasks: [{ id, title, status, specLinked }], stats: { total, completed, inProgress }, nextCursor }'],
  'task update': ['Update a task note status.', 'TASK_ID --status STATUS [--workspace ID]',
    `Valid statuses: ${[...TASK_STATUSES].join(', ')}.

JSON data: { workspaceId, taskId, status, ok, advisory? }`],
  'script list': ['List scripts in a workspace.', `[--workspace ID] ${PAGING}`,
    'JSON data: { workspaceId, scripts: [{ id, name, mode, status, detectedUrl }], nextCursor }'],
  'script logs': ['Show recent output of a script.', 'SCRIPT_ID [--workspace ID] [--lines N]',
    'Reads the newest N lines (default 100, max 10000) from the latest run log.\n\nJSON data: { workspaceId, scriptId, output }'],
};

const commandList = Object.entries(commandHelp)
  .map(([name, [description]]) => `  ${name.padEnd(19)}${description}`).join('\n');

const rootHelp = `Work with Intent workspaces, agents, notes, tasks, and scripts from your terminal.

Usage: intent [options] <command>

Commands
${commandList}

Options
  --json           Print machine-readable JSON.
  --host NAME      Select host (local or paired remote; defaults to INTENT_HOST or configured default).
  --workspace ID   Override workspace (defaults to INTENT_WORKSPACE or current worktree on local host).
  --version        Print the CLI version.
  -h, --help       Show help for a group or command.

Examples
  intent new
  intent host pair studio --use
  intent --host studio workspace list
  intent status
  intent inbox
  intent agent start "Summarize failing tests" --wait
  intent search "sqlite migration"

Local commands connect directly to intentd.sock; remote hosts use TLS-pinned WSS.`;

function formatHelp(positionals) {
  const single = positionals[0];
  const pair = positionals.slice(0, 2).join(' ');
  const name = commandHelp[single] ? single : commandHelp[pair] ? pair : null;
  if (!name) {
    const group = single;
    if (group) {
      const subcommands = Object.entries(commandHelp)
        .filter(([command]) => command.startsWith(`${group} `))
        .map(([command, [description]]) => `  ${command.slice(group.length + 1).padEnd(10)}${description}`);
      if (subcommands.length) {
        return [
          `Usage: intent ${group} <command> [options]`,
          `Commands\n${subcommands.join('\n')}`,
          `Run intent ${group} <command> -h for command options.`,
        ].join('\n\n');
      }
    }
    return rootHelp;
  }
  const [description, syntax, details] = commandHelp[name];
  return [description, `Usage: intent ${name}${syntax ? ` ${syntax}` : ''} [--json]`, details]
    .filter(Boolean).join('\n\n');
}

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

function parsePositiveInt(raw, flagName, { max = Number.MAX_SAFE_INTEGER } = {}) {
  if (!/^\d+$/.test(String(raw))) usage(`${flagName} must be a positive integer.`);
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1 || n > max) {
    usage(max < Number.MAX_SAFE_INTEGER
      ? `${flagName} must be an integer from 1 to ${max}.`
      : `${flagName} must be a positive integer.`);
  }
  return n;
}

async function readTextInput({ stdin, filePath, inlineText, label = 'Prompt', fileFlag = '--prompt-file' }) {
  if (inlineText !== undefined) {
    if (stdin || filePath !== undefined) usage(`Choose one of inline text, ${fileFlag}, or --stdin.`);
    if (!inlineText.trim()) usage(`${label} must contain text.`);
    if (Buffer.byteLength(inlineText) > MAX_TEXT_BYTES) usage(`${label} must be at most 512 KiB.`);
    return inlineText;
  }
  if (Boolean(stdin) === Boolean(filePath)) {
    usage(`Provide inline text, ${fileFlag} PATH, or --stdin.`);
  }
  if (stdin && process.stdin.isTTY) usage(`Pipe text into --stdin or pass ${fileFlag}.`);
  const chunks = [];
  let bytes = 0;
  try {
    for await (const chunk of stdin ? process.stdin : createReadStream(filePath)) {
      bytes += chunk.length;
      if (bytes > MAX_TEXT_BYTES) usage(`${label} must be at most 512 KiB.`);
      chunks.push(chunk);
    }
  } catch (error) {
    if (error instanceof CliError) throw error;
    usage(`Could not read ${label.toLowerCase()} from ${filePath ?? 'stdin'}.`);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text.trim()) usage(`${label} must contain text.`);
  return text;
}

function parseWaitTimeout(values) {
  if (values.timeout !== undefined && !values.wait) usage('--timeout requires --wait.');
  if (!values.wait) return null;
  return values.timeout === undefined ? 300 : parsePositiveInt(values.timeout, '--timeout');
}

async function tryInferWorkspaceId(client) {
  try {
    const resolved = await resolveWorkspace(client, undefined);
    return resolved.workspaceId;
  } catch {
    return null;
  }
}

async function resolveOptionalPrompt(values) {
  const sources = [values.prompt !== undefined, Boolean(values['prompt-file']), Boolean(values.stdin)].filter(Boolean).length;
  if (sources === 0) return undefined;
  if (sources > 1) usage('Choose one of --prompt, --prompt-file, or --stdin.');
  if (values.prompt !== undefined) {
    if (Buffer.byteLength(values.prompt) > MAX_TEXT_BYTES) usage('Prompt must be at most 512 KiB.');
    return values.prompt.trim();
  }
  return readTextInput({
    stdin: values.stdin,
    filePath: values['prompt-file'],
    inlineText: undefined,
    label: 'Prompt',
    fileFlag: '--prompt-file',
  });
}

async function validateSpecialist(client, specialistId, provider) {
  if (!specialistId) return null;
  const trimmed = String(specialistId).trim();
  if (!trimmed || trimmed.toLowerCase() === 'general') return null;

  let res;
  try {
    res = await client.rpc('specialist.list', provider ? { provider } : {});
  } catch {
    // Older daemons without specialist.list: let the daemon validate directly.
    return trimmed;
  }
  const visible = (res?.specialists ?? []).filter(s => !s.hidden);
  if (!visible.length) return trimmed;

  const exact = visible.find(s => s.id === trimmed);
  if (exact) return exact.id;

  const lower = trimmed.toLowerCase();
  const suggestions = visible
    .filter(s =>
      s.id.toLowerCase().includes(lower) ||
      lower.includes(s.id.toLowerCase()) ||
      String(s.name ?? '').toLowerCase().includes(lower),
    )
    .map(s => s.id);
  const available = visible.map(s => s.id);
  const hint = suggestions.length
    ? `Did you mean: ${suggestions.join(', ')}?`
    : `Available specialists: ${available.join(', ')} (or "general").`;
  throw new CliError('usage', `Unknown specialist "${trimmed}". ${hint} Run \`intent specialist list\` to inspect specialists.`, 2, {
    specialist: trimmed,
    ...(suggestions.length ? { suggestions } : {}),
    available,
  });
}

async function createWorkspaceFlow(client, values, { interactive, initialDir, json }) {
  const timeout = parseWaitTimeout(values);
  if (values['plain-folder'] && values['skip-isolation']) {
    usage('Choose either --plain-folder or --skip-isolation, not both.');
  }
  if (values.pr && (values['plain-folder'] || values['skip-isolation'])) {
    usage('--pr cannot be combined with --plain-folder or --skip-isolation.');
  }
  const presetPrompt = await resolveOptionalPrompt(values);
  const rawSpecialist = values.specialist !== undefined
    ? (values.specialist.trim().toLowerCase() === 'general' ? null : values.specialist.trim())
    : undefined;
  const presetSpecialist = rawSpecialist
    ? await validateSpecialist(client, rawSpecialist, values.provider?.trim())
    : rawSpecialist;

  let config;
  let gitRootForChecks = null;
  if (interactive) {
    if (json || !process.stdin.isTTY || !process.stdout.isTTY) {
      usage('Interactive workspace creation requires a terminal. Pass --repo-path (or use intent workspace create --repo-path PATH) for non-interactive use.');
    }
    config = await runNewWorkspaceWizard(client, {
      initialDir,
      presetProvider: values.provider?.trim() || undefined,
      presetSpecialist,
      presetModel: values.model?.trim() || undefined,
      presetPrompt,
    });
    if (values['plain-folder']) {
      config.plainFolder = true;
      config.skipIsolation = false;
    } else if (values['skip-isolation']) {
      config.plainFolder = false;
      config.skipIsolation = true;
    }
    if (!client.isRemote && !config.plainFolder) {
      gitRootForChecks = config.repositoryPath;
    }
  } else {
    const rawPath = values['repo-path'] ?? initialDir;
    if (!rawPath?.trim()) usage('--repo-path is required.');
    if (client.isRemote) {
      config = {
        repositoryPath: rawPath.trim(),
        plainFolder: Boolean(values['plain-folder']),
        skipIsolation: Boolean(values['skip-isolation']),
        provider: values.provider?.trim() || null,
        specialist: presetSpecialist ?? null,
        model: values.model?.trim() || null,
        prompt: presetPrompt || null,
      };
    } else {
      const resolvedPath = expandUserPath(rawPath);
      const info = await inspectDirectory(resolvedPath);
      if (!info.exists || !info.isDir) usage(`Directory not found: ${resolvedPath}`);
      const plainFolder = Boolean(values['plain-folder']) || (!info.isGit && !values['skip-isolation']);
      gitRootForChecks = plainFolder ? null : info.gitRoot;
      config = {
        repositoryPath: plainFolder ? info.path : (info.gitRoot ?? info.path),
        plainFolder,
        skipIsolation: Boolean(values['skip-isolation']),
        provider: values.provider?.trim() || null,
        specialist: presetSpecialist ?? null,
        model: values.model?.trim() || null,
        prompt: presetPrompt || null,
      };
    }
  }

  let contextLinks;
  if (values.pr) {
    if (config.plainFolder || config.skipIsolation) {
      usage('--pr requires an isolated git worktree (cannot be combined with plain-folder or in-place mode).');
    }
    const prLink = await resolvePrContextLink(values.pr, gitRootForChecks);
    if (!prLink) {
      usage('--pr must be a GitHub PR number (e.g. 1149) or URL (https://github.com/owner/repo/pull/1149).');
    }
    if (prLink.needsFullUrl) {
      usage(`Could not infer GitHub owner/repo from origin for PR #${prLink.number}. Pass the full URL: --pr https://github.com/OWNER/REPO/pull/${prLink.number}`);
    }
    contextLinks = [prLink];
  }

  if (!client.isRemote && !config.plainFolder && !config.skipIsolation && values.branch && gitRootForChecks) {
    const checkedOutAt = await findBranchWorktree(gitRootForChecks, values.branch);
    if (checkedOutAt) {
      throw new CliError(
        'branch_checked_out',
        `Branch "${values.branch}" is already checked out at ${checkedOutAt}. Git refuses to check out the same branch in two worktrees.\nSwitch that checkout away first (e.g. \`git -C "${checkedOutAt}" switch --detach\`), or pass --skip-isolation to use it in place.`,
        1,
        { branch: values.branch, checkedOutAt },
      );
    }
  }

  const initialAgent = {};
  if (config.prompt) initialAgent.prompt = config.prompt;
  if (config.provider) initialAgent.provider = config.provider;
  if (config.specialist) initialAgent.specialist = config.specialist;
  if (config.model) initialAgent.model = config.model;
  if (values.effort?.trim()) initialAgent.reasoningEffort = values.effort.trim();

  const params = {
    repositoryPath: config.repositoryPath,
    ...(config.plainFolder ? { plainFolder: true } : {}),
    ...(!config.plainFolder && config.skipIsolation ? { skipIsolation: true } : {}),
    ...(values.title ? { title: values.title } : {}),
    ...(!config.plainFolder && values.base ? { baseRef: values.base } : {}),
    ...(!config.plainFolder && values.branch ? { branch: values.branch } : {}),
    ...(contextLinks ? { contextLinks } : {}),
    ...(Object.keys(initialAgent).length ? { initialAgent } : {}),
  };

  const result = await client.rpc('workspace.create', params, 60000);
  const output = {
    workspace: workspaceFields(result.workspace),
    ...(result.initialAgent ? { initialAgent: agentFields(result.initialAgent) } : {}),
  };

  if (timeout !== null && result.initialAgent?.id && config.prompt) {
    output.result = await waitForResult(
      client,
      { workspaceId: result.workspace.id, agentId: result.initialAgent.id },
      timeout,
      { requireNewTurn: true },
    );
  }
  return output;
}

const CREATE_FLAGS = [
  'title', 'base', 'branch', 'pr', 'prompt', 'prompt-file', 'stdin',
  'provider', 'specialist', 'model', 'effort',
  'plain-folder', 'skip-isolation', 'wait', 'timeout',
];

const commands = {
  new: {
    args: ['dir?'],
    flags: CREATE_FLAGS,
    async run(client, values, [dir], { json }) {
      return createWorkspaceFlow(client, values, { interactive: true, initialDir: dir, json });
    },
  },

  status: {
    flags: ['workspace'],
    async run(client, values) {
      let resolved;
      try {
        resolved = await resolveWorkspace(client, values.workspace);
      } catch (error) {
        // Explicit --workspace or INTENT_WORKSPACE errors stay fatal; only cwd inference falls back.
        if (values.workspace !== undefined || process.env.INTENT_WORKSPACE?.trim()) {
          throw error;
        }
        const dirInfo = client.isRemote ? null : await inspectDirectory(process.cwd());
        const { workspaces } = await listWorkspacePages(client, {
          limit: 50,
          filter: row => !row.archived,
          includeArchived: false,
        });
        let matched = workspaces;
        let repoName = null;
        if (dirInfo?.isGit && dirInfo.gitRoot) {
          const repoBase = dirInfo.gitRoot.split('/').filter(Boolean).at(-1);
          const sameRepo = workspaces.filter(w =>
            w.repositoryPath === dirInfo.gitRoot ||
            (repoBase && String(w.repositoryName ?? '').toLowerCase() === repoBase.toLowerCase()),
          );
          if (sameRepo.length) {
            matched = sameRepo;
            repoName = sameRepo[0].repositoryName ?? repoBase;
          }
        }
        return {
          inWorkspace: false,
          workspaceSource: 'none',
          ...(repoName ? { repoName } : {}),
          workspaces: matched.map(workspaceFields),
          hint: 'Run inside a workspace worktree, or pass --workspace <ID>.',
        };
      }

      const { workspaceId, source } = resolved;
      const [{ workspace }, agentRes, taskRes, scriptRes] = await Promise.all([
        client.rpc('workspace.get', { workspaceId }),
        client.rpc('agent.list', { workspaceId, limit: 100 }),
        client.rpc('task.list', { workspaceId, limit: 1 }).catch(() => null),
        client.rpc('script.list', { workspaceId, limit: 50 }).catch(() => null),
      ]);
      const scripts = (scriptRes?.scripts ?? []).map(s => ({
        id: s.id,
        name: s.name,
        mode: s.mode ?? null,
        status: s.runtime?.status ?? s.status ?? 'idle',
        detectedUrl: s.runtime?.detectedUrl ?? null,
      }));
      return {
        inWorkspace: true,
        workspaceSource: source,
        workspace: workspaceFields(workspace),
        tasks: taskRes?.stats ?? workspace.taskStats ?? null,
        tokenUsage: workspace.tokenUsage?.totals ?? null,
        agents: (agentRes.agents ?? []).map(agentFields),
        scripts,
      };
    },
  },

  inbox: {
    flags: ['limit'],
    async run(client, { limit }) {
      const [{ workspaces }, activeRes] = await Promise.all([
        listWorkspacePages(client, { limit: WORKSPACE_LIST_LIMIT, filter: row => !row.archived }),
        client.rpc('agent.listActive', {}).catch(() => ({ streams: [] })),
      ]);

      const attention = [];
      const agentLimit = Math.min(limit, 50);

      for (const ws of workspaces) {
        if (attention.length >= agentLimit) break;
        const { agents } = await client.rpc('agent.list', { workspaceId: ws.id, limit: 100 }).catch(() => ({ agents: [] }));
        let addedAgentAttention = false;
        for (const agent of agents ?? []) {
          const att = extractAgentAttention(agent);
          if (att.needsAttention) {
            addedAgentAttention = true;
            attention.push({
              workspaceId: ws.id,
              workspaceTitle: ws.title,
              agentId: agent.id,
              agentName: agent.name ?? null,
              kind: att.kind,
              detail: att.reason
                ?? (att.pendingQuestionMessageId ? `Pending question (${att.pendingQuestionMessageId})` : null)
                ?? (att.pendingProposalsCount ? `${att.pendingProposalsCount} pending proposal(s)` : null),
            });
          } else if (String(agent.status ?? '').toLowerCase() === 'error') {
            addedAgentAttention = true;
            attention.push({
              workspaceId: ws.id,
              workspaceTitle: ws.title,
              agentId: agent.id,
              agentName: agent.name ?? null,
              kind: 'agent_error',
              detail: 'Agent ended in error state',
            });
          }
          if (attention.length >= agentLimit) break;
        }
        if (!addedAgentAttention && ws.attention && ws.attention !== 'none' && attention.length < agentLimit) {
          attention.push({
            workspaceId: ws.id,
            workspaceTitle: ws.title,
            agentId: null,
            agentName: null,
            kind: `workspace_${ws.attention}`,
            detail: ws.statusMessage ?? ws.displayStatus ?? ws.status ?? null,
          });
        }
      }

      const activeStreams = (activeRes?.streams ?? []).map(stream => ({
        workspaceId: stream.workspaceId,
        agentId: stream.agentId,
        startedAt: typeof stream.startTime === 'number' ? new Date(stream.startTime).toISOString() : null,
      }));

      return { attention, activeStreams };
    },
  },

  search: {
    args: ['query'],
    flags: ['workspace', 'type', 'limit'],
    async run(client, { workspace, type = 'all', limit }, [query]) {
      if (!['all', 'notes', 'messages'].includes(type)) {
        usage('--type must be all, notes, or messages.');
      }
      if (!query.trim()) usage('Search query must contain text.');
      const preferWorkspaceId = workspace ? undefined : await tryInferWorkspaceId(client);
      const common = {
        query,
        limit,
        ...(workspace ? { workspaceId: workspace } : preferWorkspaceId ? { preferWorkspaceId } : {}),
      };

      const [notesRes, messagesRes] = await Promise.all([
        type === 'messages' ? null : client.rpc('search.notes', common),
        type === 'notes' ? null : client.rpc('search.messages', common),
      ]);

      const results = [];
      for (const hit of notesRes?.matches ?? []) {
        results.push({
          type: 'note',
          workspaceId: hit.workspaceId,
          noteId: hit.noteId,
          title: hit.title,
          preview: hit.preview,
          score: hit.score ?? null,
          updatedAt: hit.updatedAt ?? null,
        });
      }
      for (const hit of messagesRes?.matches ?? []) {
        results.push({
          type: 'message',
          workspaceId: hit.workspaceId,
          agentId: hit.agentId,
          agentName: hit.agentName ?? null,
          messageId: hit.messageId,
          role: hit.role,
          preview: hit.preview,
          score: hit.score ?? null,
          timestamp: hit.timestamp ?? null,
        });
      }
      results.sort((a, b) => (b.score ?? -Infinity) - (a.score ?? -Infinity));
      return { query, type, results: results.slice(0, limit) };
    },
  },

  spec: {
    flags: ['workspace', 'offset'],
    async run(client, { workspace, offset }) {
      const { workspaceId } = await resolveWorkspace(client, workspace);
      const contentOffset = offset === undefined ? undefined : parsePositiveInt(offset, '--offset');
      const { note } = await client.rpc('note.get', {
        workspaceId,
        noteId: 'spec',
        maxContentBytes: 65536,
        contentOffset,
      });
      return {
        workspaceId,
        id: note.id,
        title: note.title,
        content: note.content,
        nextContentOffset: note.nextContentOffset ?? null,
      };
    },
  },

  'host list': {
    localConfigOnly: true,
    async run() {
      return listConfiguredHosts(resolveSocketPath());
    },
  },

  'host pair': {
    localConfigOnly: true,
    args: ['name'],
    flags: ['stdin', 'address', 'tc', 'port', 'fingerprint', 'use'],
    async run(_, values, [name], { json }) {
      const hostId = validateHostName(name);
      const manual = Boolean(values.address || values.tc || values.port || values.fingerprint);

      let hosts;
      let tcAddress;
      let port;
      let fingerprint;
      let token;

      if (manual) {
        if ((!values.address?.trim() && !values.tc?.trim()) || !values.fingerprint?.trim()) {
          usage('Manual pairing requires --address (or --tc), --fingerprint, and --port (default 5181).');
        }
        hosts = values.address ? values.address.split(',').map(h => h.trim()).filter(Boolean) : [];
        tcAddress = values.tc?.trim() || undefined;
        port = values.port === undefined ? 5181 : parsePositiveInt(values.port, '--port', { max: 65535 });
        fingerprint = normalizeFingerprint(values.fingerprint);
        if (!fingerprint) usage('--fingerprint must be a valid SHA-256 hex fingerprint.');

        if (values.stdin) {
          token = (await readTextInput({ stdin: true, label: 'Token', fileFlag: '--stdin' })).trim();
        } else if (!json && process.stdin.isTTY && process.stdout.isTTY) {
          token = await textPrompt({
            title: `Bearer token for ${hostId}`,
            placeholder: 'Paste token from intentd pair',
            required: true,
            mask: true,
          });
        } else {
          usage('Provide the bearer token via --stdin (never pass tokens in command arguments).');
        }
      } else {
        let rawUri;
        if (values.stdin) {
          rawUri = (await readTextInput({ stdin: true, label: 'Pairing URI', fileFlag: '--stdin' })).trim();
        } else if (!json && process.stdin.isTTY && process.stdout.isTTY) {
          rawUri = await textPrompt({
            title: `Pairing URI for ${hostId}`,
            placeholder: 'Paste intent://pair?... from intentd pair',
            required: true,
            mask: true,
          });
        } else {
          usage('Pipe the intent://pair?... URI via --stdin or run interactively in a terminal.');
        }
        const parsed = parsePairingUri(rawUri);
        hosts = parsed.hosts;
        tcAddress = parsed.tcAddress ?? undefined;
        port = parsed.port;
        fingerprint = parsed.fingerprint;
        token = parsed.token;
      }

      const probeClient = new DaemonClient({
        remote: {
          id: hostId,
          host: hosts[0] ?? null,
          hosts,
          tcAddress: tcAddress ?? null,
          port,
          fingerprint,
          token,
        },
      });
      let principal = null;
      try {
        try {
          principal = await probeClient.rpc('principal.me', {}, 10000);
        } catch (err) {
          if (err instanceof CliError && err.exitCode !== 1) throw err;
          await probeClient.rpc('workspace.list', { limit: 1 }, 10000);
        }
        const connectedHost = probeClient.connectedAddress ?? hosts[0] ?? null;
        const saved = await saveRemoteHost(hostId, {
          host: connectedHost,
          hosts,
          tcAddress,
          port,
          fingerprint,
          token,
          setDefault: Boolean(values.use),
        });
        return {
          ...saved,
          connectedVia: probeClient.connectedVia ?? 'direct',
          ...(principal?.role ? { principal: { id: principal.id ?? null, role: principal.role } } : {}),
        };
      } finally {
        probeClient.close();
      }
    },
  },

  'host use': {
    localConfigOnly: true,
    args: ['name'],
    async run(_, __, [name]) {
      return setDefaultHost(name);
    },
  },

  'host remove': {
    localConfigOnly: true,
    args: ['name'],
    async run(_, __, [name]) {
      return removeRemoteHost(name);
    },
  },

  'specialist list': {
    flags: ['provider'],
    async run(client, { provider }) {
      const res = await client.rpc('specialist.list', provider ? { provider } : {});
      const specialists = (res?.specialists ?? [])
        .filter(s => !s.hidden)
        .map(s => ({
          id: s.id,
          name: s.name ?? s.id,
          description: s.description ?? null,
          resolvedModel: s.resolvedModel ?? null,
          resolvedProvider: s.resolvedProvider ?? null,
        }));
      return { specialists };
    },
  },

  'workspace list': {
    flags: ['query', 'state', 'repo', 'active', 'limit', 'cursor', 'group-by', 'sort'],
    async run(client, { query, state, repo, active, limit, cursor, 'group-by': group, sort }) {
      if (group !== undefined && !Object.hasOwn(workspaceGroupFields, group)) {
        usage('--group-by must be repo or state.');
      }
      if (sort !== undefined && !Object.hasOwn(WORKSPACE_SORT_FIELDS, sort)) {
        usage('--sort must be title, repo, state, newest, or oldest.');
      }
      const needle = query?.toLowerCase();
      const stateNeedle = state?.toLowerCase().replaceAll(' ', '_');
      const repoNeedle = repo?.toLowerCase();
      const hasFilter = Boolean(needle || stateNeedle || repoNeedle || active);

      const filter = hasFilter
        ? row => {
            if (active && row.archived) return false;
            if (stateNeedle) {
              const rowStates = [row.displayStatus, row.status, row.archived ? 'archived' : 'active']
                .filter(Boolean)
                .map(s => String(s).toLowerCase().replaceAll(' ', '_'));
              if (!rowStates.includes(stateNeedle)) return false;
            }
            if (repoNeedle && !String(row.repositoryName ?? '').toLowerCase().includes(repoNeedle)) {
              return false;
            }
            if (needle) {
              const labels = [row.id, row.title, row.repositoryName, row.branch];
              if (!labels.some(label => label?.toLowerCase().includes(needle))) return false;
            }
            return true;
          }
        : undefined;

      const { workspaces: raw, nextCursor } = await listWorkspacePages(client, {
        limit,
        cursor,
        filter,
        includeArchived: !active,
      });

      const projected = raw.map(row => ({ ...workspaceFields(row), createdAt: row.createdAt }));
      if (group || sort) {
        projected.sort((a, b) =>
          compareWorkspaces(a, b, workspaceGroupFields[group]) ||
          compareWorkspaces(a, b, WORKSPACE_SORT_FIELDS[sort], sort === 'newest'));
      }
      return {
        workspaces: projected.map(({ createdAt, ...ws }) => ws),
        nextCursor,
      };
    },
  },

  'workspace show': {
    args: ['id?'],
    async run(client, _, [id]) {
      const { workspaceId } = await resolveWorkspace(client, id);
      const { workspace } = await client.rpc('workspace.get', { workspaceId });
      return workspaceFields(workspace);
    },
  },

  'workspace create': {
    flags: ['repo-path', ...CREATE_FLAGS],
    async run(client, values, _, { json }) {
      const interactive = !values['repo-path'] && !json && Boolean(process.stdin.isTTY && process.stdout.isTTY);
      return createWorkspaceFlow(client, values, { interactive, initialDir: undefined, json });
    },
  },

  'workspace archive': {
    args: ['id?'],
    async run(client, _, [id]) {
      const { workspaceId } = await resolveWorkspace(client, id);
      const { workspace } = await client.rpc('workspace.archive', { workspaceId });
      return workspaceFields(workspace);
    },
  },

  'agent list': {
    flags: ['workspace', 'limit', 'cursor'],
    async run(client, { workspace, limit, cursor }) {
      const { workspaceId } = await resolveWorkspace(client, workspace);
      const { agents, nextToken } = await client.rpc('agent.list', {
        workspaceId,
        limit,
        nextToken: cursor,
      });
      return { workspaceId, agents: (agents ?? []).map(agentFields), nextCursor: nextToken ?? null };
    },
  },

  'agent start': {
    args: ['message?'],
    flags: [
      'workspace', 'prompt-file', 'stdin', 'request-id',
      'specialist', 'model', 'provider', 'effort', 'name',
      'wait', 'timeout',
    ],
    async run(client, values, [message]) {
      const timeout = parseWaitTimeout(values);
      const content = await readTextInput({
        stdin: values.stdin,
        filePath: values['prompt-file'],
        inlineText: message,
        label: 'Prompt',
        fileFlag: '--prompt-file',
      });
      const { workspaceId } = await resolveWorkspace(client, values.workspace);
      const validatedSpecialist = values.specialist !== undefined
        ? await validateSpecialist(client, values.specialist, values.provider?.trim())
        : null;
      const requestId = values['request-id'] ?? randomUUID();
      if (!requestId.trim()) usage('--request-id must contain text.');

      const createParams = {
        workspaceId,
        idempotencyKey: requestId,
        ...(validatedSpecialist ? { specialistId: validatedSpecialist } : {}),
        ...(values.model ? { model: values.model } : {}),
        ...(values.provider ? { provider: values.provider } : {}),
        ...(values.effort ? { reasoningEffort: values.effort } : {}),
        ...(values.name ? { name: values.name, nameExplicitlySet: true } : {}),
      };

      let created;
      try {
        created = await client.rpc('agent.create', createParams);
      } catch (error) {
        error.details = { ...error.details, workspaceId, requestId };
        if (error.code === 'unavailable') {
          error.message = 'Agent creation outcome is unknown. Inspect the workspace before retrying.';
        }
        throw error;
      }

      const agentId = created.agent.id;
      let receipt;
      try {
        receipt = await sendPrompt(client, workspaceId, agentId, content);
      } catch (error) {
        error.details = { ...error.details, workspaceId, agentId, requestId };
        throw error;
      }

      if (timeout !== null) {
        const result = await waitForResult(client, { workspaceId, agentId }, timeout, {
          requireNewTurn: true,
        });
        return { ...result, requestId, turnId: receipt.turnId };
      }
      return { ...receipt, requestId };
    },
  },

  'agent send': {
    args: ['id', 'message?'],
    flags: ['workspace', 'prompt-file', 'stdin', 'wait', 'timeout'],
    async run(client, values, [agentId, message]) {
      const timeout = parseWaitTimeout(values);
      const content = await readTextInput({
        stdin: values.stdin,
        filePath: values['prompt-file'],
        inlineText: message,
        label: 'Prompt',
        fileFlag: '--prompt-file',
      });
      const { workspaceId } = await resolveWorkspace(client, values.workspace);
      const baseline = timeout !== null ? await captureWaitBaseline(client, workspaceId, agentId) : null;
      const receipt = await sendPrompt(client, workspaceId, agentId, content);

      if (timeout !== null) {
        const result = await waitForResult(client, { workspaceId, agentId }, timeout, {
          ...baseline,
          requireNewTurn: true,
        });
        return { ...result, turnId: receipt.turnId };
      }
      return receipt;
    },
  },

  'agent result': {
    args: ['id'],
    flags: ['workspace', 'wait', 'timeout', 'after-message-id'],
    async run(client, values, [agentId]) {
      const timeout = parseWaitTimeout(values);
      if (values['after-message-id'] !== undefined && !values.wait) {
        usage('--after-message-id requires --wait.');
      }
      const { workspaceId } = await resolveWorkspace(client, values.workspace);
      if (timeout !== null) {
        return waitForResult(client, { workspaceId, agentId }, timeout, {
          baselineMessageId: values['after-message-id'] ?? null,
          requireNewTurn: Boolean(values['after-message-id']),
        });
      }
      const { agent } = await client.rpc('agent.get', { workspaceId, agentId });
      const preview = typeof agent.lastAgentResponse === 'string' ? agent.lastAgentResponse : null;
      const att = extractAgentAttention(agent);
      return {
        ...agentFields(agent),
        preview: preview?.slice(0, 8000) ?? null,
        previewMayBeLive: true,
        ...(att.completionReport ? { completionReport: att.completionReport } : {}),
        ...(att.needsAttention ? {
          attentionDetails: {
            kind: att.kind,
            reason: att.reason,
            pendingQuestionMessageId: att.pendingQuestionMessageId,
            pendingProposalsCount: att.pendingProposalsCount,
          },
        } : {}),
      };
    },
  },

  'agent logs': {
    args: ['id'],
    flags: ['workspace', 'limit', 'tools'],
    async run(client, { workspace, limit, tools }, [agentId]) {
      const { workspaceId } = await resolveWorkspace(client, workspace);
      const history = await client.rpc('agent.getConversation', { workspaceId, agentId, limit });
      return {
        workspaceId,
        agentId,
        turnInFlight: Boolean(history.turnInFlight),
        totalMessages: history.totalMessages ?? null,
        messages: formatConversationEntries(history.messages, { includeTools: Boolean(tools) }),
      };
    },
  },

  'agent stop': {
    args: ['id'],
    flags: ['workspace'],
    async run(client, { workspace }, [agentId]) {
      const { workspaceId } = await resolveWorkspace(client, workspace);
      const result = await client.rpc('agent.stop', { workspaceId, agentId });
      return { workspaceId, agentId, stopped: Boolean(result?.success ?? true) };
    },
  },

  'note list': {
    flags: ['workspace', 'limit', 'cursor'],
    async run(client, { workspace, limit, cursor }) {
      const { workspaceId } = await resolveWorkspace(client, workspace);
      const { notes, nextToken } = await client.rpc('note.list', {
        workspaceId,
        projection: 'slim',
        limit,
        nextToken: cursor,
      });
      return {
        workspaceId,
        notes: (notes ?? []).map(({ id, title }) => ({ id, title })),
        nextCursor: nextToken ?? null,
      };
    },
  },

  'note show': {
    args: ['id'],
    flags: ['workspace', 'offset'],
    async run(client, { workspace, offset }, [noteId]) {
      const { workspaceId } = await resolveWorkspace(client, workspace);
      const contentOffset = offset === undefined ? undefined : parsePositiveInt(offset, '--offset');
      const { note } = await client.rpc('note.get', {
        workspaceId,
        noteId,
        maxContentBytes: 65536,
        contentOffset,
      });
      return {
        workspaceId,
        id: note.id,
        title: note.title,
        content: note.content,
        nextContentOffset: note.nextContentOffset ?? null,
      };
    },
  },

  'note add': {
    args: ['id', 'message?'],
    flags: ['workspace', 'file', 'stdin', 'heading', 'position'],
    async run(client, values, [noteId, text]) {
      if (values.position !== undefined && !['end', 'start'].includes(values.position)) {
        usage('--position must be end or start.');
      }
      const content = await readTextInput({
        stdin: values.stdin,
        filePath: values.file,
        inlineText: text,
        label: 'Note content',
        fileFlag: '--file',
      });
      const { workspaceId } = await resolveWorkspace(client, values.workspace);
      const result = await client.rpc('note.add', {
        workspaceId,
        noteId,
        content,
        ...(values.heading ? { heading: values.heading } : {}),
        ...(values.position ? { position: values.position } : {}),
      });
      return {
        workspaceId,
        noteId: result.noteId ?? noteId,
        ok: Boolean(result.ok ?? true),
        convertedTasks: result.convertedCount ?? 0,
      };
    },
  },

  'note set': {
    args: ['id', 'message?'],
    flags: ['workspace', 'file', 'stdin', 'force', 'expected-version'],
    async run(client, values, [noteId, text]) {
      const content = await readTextInput({
        stdin: values.stdin,
        filePath: values.file,
        inlineText: text,
        label: 'Note content',
        fileFlag: '--file',
      });
      const expectedVersion = values['expected-version'] === undefined
        ? undefined
        : (() => {
            if (!/^\d+$/.test(String(values['expected-version']))) {
              usage('--expected-version must be a non-negative integer.');
            }
            return Number(values['expected-version']);
          })();
      const { workspaceId } = await resolveWorkspace(client, values.workspace);
      const result = await client.rpc('note.setContent', {
        workspaceId,
        noteId,
        content,
        ...(values.force ? { confirmReplacement: true } : {}),
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
      });
      return {
        workspaceId,
        noteId: result.noteId ?? noteId,
        title: result.title ?? null,
        rev: result.rev ?? null,
        ok: Boolean(result.ok ?? true),
        convertedTasks: result.convertedCount ?? 0,
      };
    },
  },

  'task list': {
    flags: ['workspace', 'status', 'limit', 'cursor'],
    async run(client, { workspace, status, limit, cursor }) {
      if (status !== undefined && !TASK_STATUSES.has(status)) {
        usage(`--status must be one of: ${[...TASK_STATUSES].join(', ')}.`);
      }
      const { workspaceId } = await resolveWorkspace(client, workspace);
      const result = await client.rpc('task.list', {
        workspaceId,
        ...(status ? { status } : {}),
        limit,
        nextToken: cursor,
      });
      return {
        workspaceId,
        tasks: (result.tasks ?? []).map(t => ({
          id: t.id ?? t.noteId,
          title: t.title,
          status: t.status ?? t.metadata?.task?.status ?? 'not_started',
          specLinked: Boolean(t.specLinked),
        })),
        stats: result.stats ?? null,
        nextCursor: result.nextToken ?? null,
      };
    },
  },

  'task update': {
    args: ['id'],
    flags: ['workspace', 'status'],
    async run(client, { workspace, status }, [taskId]) {
      if (!status || !TASK_STATUSES.has(status)) {
        usage(`--status is required and must be one of: ${[...TASK_STATUSES].join(', ')}.`);
      }
      const { workspaceId } = await resolveWorkspace(client, workspace);
      const result = await client.rpc('task.updateNoteStatus', {
        workspaceId,
        noteId: taskId,
        status,
      });
      return {
        workspaceId,
        taskId: result.noteId ?? taskId,
        status: result.status ?? status,
        ok: Boolean(result.ok ?? true),
        ...(result.advisory ? { advisory: result.advisory } : {}),
      };
    },
  },

  'script list': {
    flags: ['workspace', 'limit', 'cursor'],
    async run(client, { workspace, limit, cursor }) {
      const { workspaceId } = await resolveWorkspace(client, workspace);
      const result = await client.rpc('script.list', {
        workspaceId,
        limit,
        cursor,
      });
      return {
        workspaceId,
        scripts: (result.scripts ?? []).map(s => ({
          id: s.id,
          name: s.name,
          mode: s.mode ?? null,
          status: s.runtime?.status ?? s.status ?? 'idle',
          detectedUrl: s.runtime?.detectedUrl ?? null,
        })),
        nextCursor: result.nextCursor ?? null,
      };
    },
  },

  'script logs': {
    args: ['id'],
    flags: ['workspace', 'lines'],
    async run(client, { workspace, lines }, [scriptId]) {
      const { workspaceId } = await resolveWorkspace(client, workspace);
      const maxLines = lines === undefined ? 100 : parsePositiveInt(lines, '--lines', { max: 10000 });
      const output = await client.rpc('script.output', { workspaceId, scriptId, maxLines });
      return {
        workspaceId,
        scriptId,
        output: typeof output === 'string' ? output : output?.output ?? '',
      };
    },
  },
};

function resolveCommand(positionals) {
  if (!positionals.length) return null;
  if (commands[positionals[0]]) {
    return { name: positionals[0], command: commands[positionals[0]], rest: positionals.slice(1) };
  }
  const pair = positionals.slice(0, 2).join(' ');
  if (commands[pair]) {
    return { name: pair, command: commands[pair], rest: positionals.slice(2) };
  }
  return null;
}

function validatePositionals(command, rest, positionals) {
  const spec = command.args ?? [];
  const requiredCount = spec.filter(arg => !arg.endsWith('?')).length;
  if (rest.length < requiredCount || rest.length > spec.length) {
    usage(formatHelp(positionals));
  }
}

const COMMAND_FLAGS = [
  'workspace', 'query', 'state', 'repo', 'active', 'limit', 'cursor',
  'prompt-file', 'file', 'stdin', 'request-id', 'group-by', 'sort',
  'offset', 'wait', 'timeout', 'after-message-id',
  'specialist', 'model', 'provider', 'effort', 'name',
  'tools', 'type', 'heading', 'position', 'status', 'lines',
  'repo-path', 'title', 'base', 'branch', 'pr', 'prompt',
  'plain-folder', 'skip-isolation',
  'address', 'tc', 'port', 'fingerprint', 'use',
  'force', 'expected-version',
];

const args = process.argv.slice(2);
const json = args.includes('--json');
let host = null;
let client = null;

try {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean' },
      host: { type: 'string' },
      workspace: { type: 'string' },
      query: { type: 'string' },
      state: { type: 'string' },
      repo: { type: 'string' },
      active: { type: 'boolean' },
      limit: { type: 'string' },
      cursor: { type: 'string' },
      'prompt-file': { type: 'string' },
      file: { type: 'string' },
      stdin: { type: 'boolean' },
      'request-id': { type: 'string' },
      'group-by': { type: 'string' },
      sort: { type: 'string' },
      offset: { type: 'string' },
      wait: { type: 'boolean' },
      timeout: { type: 'string' },
      'after-message-id': { type: 'string' },
      specialist: { type: 'string' },
      model: { type: 'string' },
      provider: { type: 'string' },
      effort: { type: 'string' },
      name: { type: 'string' },
      tools: { type: 'boolean' },
      type: { type: 'string' },
      heading: { type: 'string' },
      position: { type: 'string' },
      status: { type: 'string' },
      lines: { type: 'string' },
      'repo-path': { type: 'string' },
      title: { type: 'string' },
      base: { type: 'string' },
      branch: { type: 'string' },
      pr: { type: 'string' },
      prompt: { type: 'string' },
      'plain-folder': { type: 'boolean' },
      'skip-isolation': { type: 'boolean' },
      address: { type: 'string' },
      tc: { type: 'string' },
      port: { type: 'string' },
      fingerprint: { type: 'string' },
      use: { type: 'boolean' },
      force: { type: 'boolean' },
      'expected-version': { type: 'string' },
    },
  });

  host = resolveSelectedHostId(values.host);

  if (values.help || values.version || !args.length) {
    const { version } = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'));
    const data = values.version ? { version } : { help: formatHelp(positionals) };
    console.log(json ? JSON.stringify({ schemaVersion: 1, host, data }) : Object.values(data)[0]);
  } else {
    const resolved = resolveCommand(positionals);
    if (!resolved) usage(formatHelp(positionals));
    const { name, command, rest } = resolved;
    validatePositionals(command, rest, positionals);

    for (const flag of COMMAND_FLAGS) {
      if (values[flag] !== undefined && !command.flags?.includes(flag)) {
        usage(`Unexpected --${flag}.`);
      }
    }

    const isWorkspaceList = name === 'workspace list';
    const maxLimit = isWorkspaceList ? WORKSPACE_LIST_LIMIT : PAGE_LIMIT;
    const defaultLimit = isWorkspaceList ? WORKSPACE_LIST_LIMIT : 20;
    const limit = values.limit === undefined
      ? defaultLimit
      : parsePositiveInt(values.limit, '--limit', { max: maxLimit });

    if (!command.localConfigOnly) {
      const profile = await resolveHostProfile(host);
      client = profile.type === 'remote'
        ? new DaemonClient({ remote: profile })
        : new DaemonClient({ socketPath: resolveSocketPath() });
    }

    const data = await command.run(client, { ...values, limit }, rest, { json });
    if (json) console.log(JSON.stringify({ schemaVersion: 1, host, data }));
    else print(data, { groupBy: values['group-by'], commandName: name });
  }
} catch (error) {
  const failure = error instanceof CliError
    ? error
    : error.code?.startsWith('ERR_PARSE_ARGS')
      ? new CliError('usage', error.message, 2)
      : new CliError('operation_failed', 'Unexpected CLI failure.', 1);
  process.exitCode = failure.exitCode;
  if (json) {
    console.log(JSON.stringify({
      schemaVersion: 1,
      host,
      error: {
        code: failure.code,
        message: failure.message,
        ...(failure.details ? { details: failure.details } : {}),
      },
    }));
  } else {
    console.error(failure.message.split('\n').map(clean).join('\n'));
    for (const [key, value] of Object.entries(failure.details ?? {})) {
      if (value != null) console.error(`${key}: ${clean(value)}`);
    }
  }
} finally {
  client?.close();
}
