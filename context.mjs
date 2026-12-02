import { realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { CliError, usage } from './errors.mjs';

export const WORKSPACE_LIST_LIMIT = 1000;
export const PAGE_LIMIT = 100;

export function workspaceFields(row) {
  const activePr = row.activePullRequest
    ? {
        number: row.activePullRequest.number ?? null,
        status: row.activePullRequest.status ?? null,
        url: row.activePullRequest.url ?? null,
      }
    : null;
  return {
    id: row.id,
    title: row.title,
    repositoryName: row.repositoryName ?? null,
    branch: row.branch ?? null,
    state: row.displayStatus ?? row.status,
    status: row.status ?? null,
    activity: row.activity ?? null,
    attention: row.attention ?? 'none',
    archived: Boolean(row.archived),
    statusMessage: row.statusMessage ?? null,
    worktreePath: row.worktreePath ?? null,
    activePullRequest: activePr,
  };
}

function safeRealpath(path) {
  if (!path) return null;
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function isPathWithin(candidate, root) {
  if (!candidate || !root) return false;
  if (candidate === root) return true;
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return candidate.startsWith(prefix);
}

export async function listWorkspacePages(client, { limit = WORKSPACE_LIST_LIMIT, cursor, filter, includeArchived = true } = {}) {
  const rows = [];
  let nextCursor = cursor;
  const seenCursors = new Set([cursor]);
  let truncatedByLimit = false;

  do {
    const requestLimit = filter ? PAGE_LIMIT : Math.min(PAGE_LIMIT, limit - rows.length);
    const page = await client.rpc('workspace.list', {
      limit: requestLimit,
      nextToken: nextCursor,
      ...(includeArchived ? {} : { includeArchived: false }),
    });
    const batch = page.workspaces ?? [];
    for (const row of batch) {
      if (!filter || filter(row)) {
        rows.push(row);
        if (rows.length >= limit) {
          truncatedByLimit = true;
          break;
        }
      }
    }
    if (truncatedByLimit) {
      nextCursor = page.nextToken ?? null;
      break;
    }
    if (page.nextToken && seenCursors.has(page.nextToken)) {
      throw new CliError('operation_failed', 'The workspace cursor did not advance.', 1);
    }
    nextCursor = page.nextToken ?? null;
    if (nextCursor) seenCursors.add(nextCursor);
  } while (nextCursor && rows.length < limit);

  return { workspaces: rows, nextCursor };
}

export async function resolveWorkspace(client, explicitWorkspace, { env = process.env, cwd = process.cwd() } = {}) {
  if (explicitWorkspace !== undefined) {
    const trimmed = explicitWorkspace.trim();
    if (!trimmed) usage('--workspace must contain text.');
    return { workspaceId: trimmed, source: 'flag' };
  }
  const envWorkspace = env.INTENT_WORKSPACE?.trim();
  if (envWorkspace) {
    return { workspaceId: envWorkspace, source: 'env' };
  }

  if (client.isRemote) {
    usage(`Remote host "${client.hostId}" requires --workspace WORKSPACE_ID or INTENT_WORKSPACE.`);
  }

  const resolvedCwd = safeRealpath(cwd);
  const { workspaces } = await listWorkspacePages(client, { limit: WORKSPACE_LIST_LIMIT });
  const candidates = [];

  for (const ws of workspaces) {
    const worktree = safeRealpath(ws.worktreePath);
    if (worktree && isPathWithin(resolvedCwd, worktree)) {
      candidates.push({ workspace: ws, matchLength: worktree.length, kindRank: 2 });
      continue;
    }
    const repo = safeRealpath(ws.repositoryPath);
    if (repo && isPathWithin(resolvedCwd, repo)) {
      candidates.push({ workspace: ws, matchLength: repo.length, kindRank: 1 });
    }
  }

  if (!candidates.length) {
    usage('Could not infer a workspace from the current directory. Pass --workspace WORKSPACE_ID or set INTENT_WORKSPACE.');
  }

  candidates.sort((a, b) =>
    (b.matchLength - a.matchLength) ||
    (b.kindRank - a.kindRank) ||
    (Number(Boolean(a.workspace.archived)) - Number(Boolean(b.workspace.archived)))
  );

  return { workspaceId: candidates[0].workspace.id, source: 'cwd' };
}
