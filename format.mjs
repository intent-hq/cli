import { clean, cleanMultiline } from './errors.mjs';

export const workspaceGroupFields = { repo: 'repositoryName', state: 'state' };

function formatNumber(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '0';
  return n.toLocaleString('en-US');
}

export function printWorkspaces(workspaces) {
  const width = process.stdout.columns || 80;
  const rows = workspaces.map(({ title, id, state, attention }) => [
    clean(id),
    clean(state).replaceAll('_', ' ') + (attention && attention !== 'none' ? ` [${clean(attention).replaceAll('_', ' ')}]` : ''),
    clean(title) || 'Untitled workspace',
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

function printTable(columns, items) {
  if (!items.length) {
    console.log('No items.');
    return;
  }
  const rows = [
    columns.map(col => col.label),
    ...items.map(item => columns.map(col => clean(col.get(item)))),
  ];
  const widths = columns.map((_, i) => Math.max(...rows.map(row => row[i].length)));
  for (const row of rows) {
    console.log(row.map((val, i) => val.padEnd(widths[i])).join('  ').trimEnd());
  }
}

function printStatus(data) {
  if (data.inWorkspace === false) {
    const scope = data.repoName
      ? `Not inside a workspace worktree. Active workspaces for ${clean(data.repoName)}:`
      : 'Not inside a workspace worktree. Active workspaces:';
    console.log(scope);
    if (!data.workspaces?.length) {
      console.log('  None found.');
    } else {
      console.log('');
      printWorkspaces(data.workspaces);
    }
    if (data.hint) console.log(`\n${clean(data.hint)}`);
    return;
  }

  const ws = data.workspace;
  const title = clean(ws.title) || 'Untitled workspace';
  console.log(`${title} (${clean(ws.id)})`);
  const meta = [
    ws.repositoryName ? `repo: ${clean(ws.repositoryName)}` : null,
    ws.branch ? `branch: ${clean(ws.branch)}` : null,
    ws.state ? `state: ${clean(ws.state).replaceAll('_', ' ')}` : null,
    ws.attention && ws.attention !== 'none' ? `attention: ${clean(ws.attention).replaceAll('_', ' ')}` : null,
  ].filter(Boolean);
  if (meta.length) console.log(meta.join(' · '));
  if (ws.statusMessage) console.log(`Status: ${clean(ws.statusMessage)}`);
  if (ws.activePullRequest) {
    const pr = ws.activePullRequest;
    console.log(`PR: #${clean(pr.number)} (${clean(pr.status)})${pr.url ? ` ${clean(pr.url)}` : ''}`);
  }

  if (data.tasks) {
    const { total, completed, inProgress } = data.tasks;
    console.log(`Tasks: ${completed}/${total} complete${inProgress ? `, ${inProgress} in progress` : ''}`);
  }

  if (data.tokenUsage) {
    const t = data.tokenUsage;
    console.log(`Tokens: in ${formatNumber(t.inputTokens)} · out ${formatNumber(t.outputTokens)} · cache read ${formatNumber(t.cacheReadTokens)}`);
  }

  console.log('\nAgents');
  if (!data.agents.length) {
    console.log('  None');
  } else {
    printTable([
      { label: 'ID', get: a => a.id },
      { label: 'NAME', get: a => a.name || '-' },
      { label: 'STATE', get: a => a.turnInFlight ? `${a.state} (busy)` : a.state },
      { label: 'MODEL', get: a => a.model || a.provider || '-' },
      { label: 'ATTENTION', get: a => a.attention ? `${a.attention}${a.attentionReason ? `: ${a.attentionReason}` : ''}` : '-' },
    ], data.agents);
  }

  if (data.scripts?.length) {
    const activeScripts = data.scripts.filter(s => s.status && s.status !== 'idle');
    if (activeScripts.length) {
      console.log(`\nActive scripts (${activeScripts.length} of ${data.scripts.length})`);
      printTable([
        { label: 'ID', get: s => s.id },
        { label: 'NAME', get: s => s.name },
        { label: 'MODE', get: s => s.mode || '-' },
        { label: 'STATUS', get: s => s.status },
      ], activeScripts);
    } else {
      console.log(`\nScripts: 0 running (${data.scripts.length} saved)`);
    }
  }
}

function printInbox(data) {
  console.log('Needs attention');
  if (!data.attention.length) {
    console.log('  Nothing waiting on you.');
  } else {
    printTable([
      { label: 'WORKSPACE', get: item => `${item.workspaceId}${item.workspaceTitle ? ` (${item.workspaceTitle})` : ''}` },
      { label: 'KIND', get: item => item.kind.replaceAll('_', ' ') },
      { label: 'AGENT', get: item => item.agentId || '-' },
      { label: 'DETAIL', get: item => item.detail || '-' },
    ], data.attention);
  }

  console.log('\nActive streams');
  if (!data.activeStreams.length) {
    console.log('  No agents currently streaming.');
  } else {
    printTable([
      { label: 'WORKSPACE', get: s => s.workspaceId },
      { label: 'AGENT', get: s => s.agentId },
      { label: 'STARTED', get: s => s.startedAt || '-' },
    ], data.activeStreams);
  }
}

function printSearch(data) {
  if (!data.results.length) {
    console.log('No matches found.');
    return;
  }
  for (const hit of data.results) {
    const header = hit.type === 'note'
      ? `[note] ${clean(hit.workspaceId)} / ${clean(hit.noteId)} — ${clean(hit.title)}`
      : `[msg]  ${clean(hit.workspaceId)} / ${clean(hit.agentId)} (${clean(hit.role)})`;
    console.log(header);
    if (hit.preview) console.log(`  ${clean(hit.preview)}`);
  }
}

function printAgentLogs(data) {
  if (!data.messages.length) {
    console.log('No conversation messages.');
    return;
  }
  for (const msg of data.messages) {
    const when = msg.createdAt ? ` · ${clean(msg.createdAt)}` : '';
    const extra = msg.abnormalReason ? ` [${clean(msg.abnormalReason)}]` : '';
    console.log(`--- ${clean(msg.role).toUpperCase()}${when}${extra} ---`);
    if (msg.text) console.log(cleanMultiline(msg.text));
    if (msg.toolCalls?.length) {
      console.log(`Tools: ${msg.toolCalls.map(t => clean(t.name)).join(', ')}`);
    } else if (msg.toolCallCount) {
      console.log(`[${msg.toolCallCount} tool call${msg.toolCallCount === 1 ? '' : 's'}; pass --tools to list]`);
    }
    console.log('');
  }
}

function printAgentResult(data) {
  if (data.outcome === 'waiting_for_input' || data.outcome === 'needs_attention') {
    const label = data.outcome === 'waiting_for_input' ? 'WAITING FOR INPUT' : 'NEEDS ATTENTION';
    const detail = data.attentionDetails?.reason
      ?? (data.attentionDetails?.pendingQuestionMessageId ? `Pending question (${data.attentionDetails.pendingQuestionMessageId})` : null)
      ?? (data.attentionDetails?.pendingProposalsCount ? `${data.attentionDetails.pendingProposalsCount} pending proposal(s)` : null);
    console.error(`[${label}]${detail ? ` ${clean(detail)}` : ''}`);
  }
  if (Object.hasOwn(data, 'response')) {
    if (data.response) {
      console.log(cleanMultiline(data.response));
    } else if (data.completionReport) {
      console.log(cleanMultiline(data.completionReport));
    } else if (data.toolCalls?.length) {
      console.log(`Agent completed with ${data.toolCalls.length} tool call(s) and no text response: ${data.toolCalls.map(t => clean(t.name)).join(', ')}`);
    }
    if (data.completionReport && data.response && data.completionReport !== data.response) {
      console.log(`\nCompletion report:\n${cleanMultiline(data.completionReport)}`);
    }
    return;
  }
  for (const [label, value] of Object.entries(data)) {
    if (value != null && typeof value !== 'object') {
      console.log(`${label}: ${cleanMultiline(value)}`);
    }
  }
}

function printWorkspaceCreated(data) {
  const ws = data.workspace;
  const title = clean(ws.title) || 'Untitled workspace';
  console.log(`\nCreated workspace ${clean(ws.id)} (${title})`);
  if (ws.worktreePath) console.log(`  path: ${clean(ws.worktreePath)}`);
  if (ws.branch) console.log(`  branch: ${clean(ws.branch)}`);
  if (ws.activePullRequest?.number) {
    const pr = ws.activePullRequest;
    console.log(`  pr: #${clean(pr.number)}${pr.status ? ` (${clean(pr.status)})` : ''}${pr.url ? ` ${clean(pr.url)}` : ''}`);
  }
  if (data.initialAgent) {
    const a = data.initialAgent;
    const details = [a.provider, a.model, a.specialist].filter(Boolean).map(clean).join(' · ');
    console.log(`  agent: ${clean(a.id)}${details ? ` (${details})` : ''}`);
  }
  if (data.result) {
    console.log('');
    printAgentResult(data.result);
  }
}

export function print(data, { groupBy, commandName } = {}) {
  if (commandName === 'new' || commandName === 'workspace create') return printWorkspaceCreated(data);
  if (commandName === 'host list') {
    printTable([
      { label: 'ID', get: h => h.default ? `* ${h.id}` : `  ${h.id}` },
      { label: 'TRANSPORT', get: h => h.transport },
      { label: 'ENDPOINT', get: h => h.endpoint || '-' },
      { label: 'FINGERPRINT', get: h => h.fingerprint || '-' },
      { label: 'CREDENTIAL', get: h => h.credentialStorage || '-' },
    ], data.hosts);
    return;
  }
  if (commandName === 'host pair') {
    console.log(`Paired remote host ${clean(data.id)} (${clean(data.endpoint)})`);
    console.log(`  fingerprint: ${clean(data.fingerprint)}`);
    console.log(`  credential:  ${clean(data.credentialStorage)}`);
    if (data.connectedVia) console.log(`  connected:   ${clean(data.connectedVia)}`);
    if (data.tailcat) console.log('  tailcat:     configured');
    if (data.principal?.role) console.log(`  role:        ${clean(data.principal.role)}`);
    if (data.default) console.log('  default:     yes');
    else console.log(`  next:        intent --host ${clean(data.id)} workspace list`);
    return;
  }
  if (commandName === 'host use') {
    console.log(`Default host set to ${clean(data.defaultHost)}.`);
    return;
  }
  if (commandName === 'host remove') {
    console.log(`Removed host ${clean(data.removed)}.`);
    if (data.resetDefaultToLocal) console.log('Default host reset to local.');
    return;
  }
  if (commandName === 'status') return printStatus(data);
  if (commandName === 'inbox') return printInbox(data);
  if (commandName === 'search') return printSearch(data);
  if (commandName === 'agent logs') return printAgentLogs(data);
  if (commandName === 'agent result' || (commandName === 'agent start' && Object.hasOwn(data, 'outcome')) || (commandName === 'agent send' && Object.hasOwn(data, 'outcome'))) {
    return printAgentResult(data);
  }
  if (commandName === 'note show' || commandName === 'spec') {
    console.log(`${clean(data.title)}\n\n${cleanMultiline(data.content)}`);
    if (data.nextContentOffset !== null) {
      console.error(`\nMore content available. Continue with --offset ${data.nextContentOffset}.`);
    }
    return;
  }
  if (commandName === 'script logs') {
    console.log(cleanMultiline(data.output));
    return;
  }
  if (commandName === 'specialist list') {
    printTable([
      { label: 'ID', get: sp => sp.id },
      { label: 'NAME', get: sp => sp.name || '-' },
      { label: 'MODEL', get: sp => sp.resolvedModel || '-' },
      { label: 'DESCRIPTION', get: sp => sp.description || '-' },
    ], data.specialists);
    console.log('\nPass --specialist <ID> (or "general" for no specialist role).');
    return;
  }
  if (commandName === 'agent list') {
    printTable([
      { label: 'ID', get: a => a.id },
      { label: 'NAME', get: a => a.name || '-' },
      { label: 'STATE', get: a => a.turnInFlight ? `${a.state} (busy)` : a.state },
      { label: 'MODEL', get: a => a.model || a.provider || '-' },
      { label: 'ATTENTION', get: a => a.attention || '-' },
    ], data.agents);
    if (data.nextCursor) console.log(`Next cursor: ${clean(data.nextCursor)}`);
    return;
  }
  if (commandName === 'task list') {
    printTable([
      { label: 'ID', get: t => t.id },
      { label: 'STATUS', get: t => t.status },
      { label: 'TITLE', get: t => t.title },
    ], data.tasks);
    if (data.stats) {
      console.log(`\n${data.stats.completed}/${data.stats.total} complete · ${data.stats.inProgress} in progress`);
    }
    if (data.nextCursor) console.log(`Next cursor: ${clean(data.nextCursor)}`);
    return;
  }
  if (commandName === 'script list') {
    printTable([
      { label: 'ID', get: s => s.id },
      { label: 'NAME', get: s => s.name },
      { label: 'MODE', get: s => s.mode || '-' },
      { label: 'STATUS', get: s => s.status },
      { label: 'URL', get: s => s.detectedUrl || '-' },
    ], data.scripts);
    if (data.nextCursor) console.log(`Next cursor: ${clean(data.nextCursor)}`);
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
    } else if (data.workspaces) {
      printWorkspaces(data.workspaces);
    } else {
      const columns = Object.keys(list[0]).map(key => ({ label: key.toUpperCase(), get: row => row[key] ?? '' }));
      printTable(columns, list);
    }
    if (data.nextCursor) {
      if (data.workspaces) console.log('\nMore workspaces available. Use --json to get the next cursor.');
      else console.log(`Next cursor: ${clean(data.nextCursor)}`);
    }
    return;
  }

  for (const [label, value] of Object.entries(data)) {
    if (value == null) continue;
    if (typeof value === 'object') {
      console.log(`${label}: ${clean(JSON.stringify(value))}`);
    } else {
      console.log(`${label}: ${cleanMultiline(value)}`);
    }
  }
}
