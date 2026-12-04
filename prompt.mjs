import { execFile } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { emitKeypressEvents } from 'node:readline';
import { promisify } from 'node:util';
import { CliError, clean } from './errors.mjs';

const execFileAsync = promisify(execFile);

const BACK = Symbol('back');

function makeStyle(output) {
  const color = Boolean(output.isTTY && !process.env.NO_COLOR);
  const wrap = (open, close) => text => (color ? `\x1b[${open}m${text}\x1b[${close}m` : String(text));
  return {
    bold: wrap('1', '22'),
    dim: wrap('2', '22'),
    cyan: wrap('36', '39'),
    green: wrap('32', '39'),
    yellow: wrap('33', '39'),
    gray: wrap('90', '39'),
  };
}

function visibleLength(str) {
  return String(str).replace(/\x1b\[[0-9;]*m/g, '').length;
}

function fitLine(text, maxWidth) {
  const safe = clean(text);
  if (safe.length <= maxWidth) return safe;
  if (maxWidth <= 1) return safe.slice(0, Math.max(0, maxWidth));
  return `${safe.slice(0, maxWidth - 1)}…`;
}

export function expandUserPath(rawPath, cwd = process.cwd()) {
  const trimmed = String(rawPath ?? '').trim();
  if (!trimmed) return resolve(cwd);
  if (trimmed === '~') return homedir();
  if (trimmed.startsWith('~/')) return resolve(homedir(), trimmed.slice(2));
  return resolve(cwd, trimmed);
}

export async function inspectDirectory(rawPath, cwd = process.cwd()) {
  const absPath = expandUserPath(rawPath, cwd);
  let realPath = absPath;
  let exists = false;
  let isDir = false;
  try {
    const stat = statSync(absPath);
    exists = true;
    isDir = stat.isDirectory();
    if (isDir) realPath = realpathSync(absPath);
  } catch {
    exists = false;
  }
  if (!exists || !isDir) {
    return { path: absPath, exists, isDir, isGit: false, gitRoot: null, branch: null };
  }

  try {
    const { stdout: topOut } = await execFileAsync('git', ['-C', realPath, 'rev-parse', '--show-toplevel'], {
      timeout: 3000,
    });
    const gitRoot = realpathSync(topOut.trim());
    let branch = null;
    try {
      const { stdout: branchOut } = await execFileAsync('git', ['-C', realPath, 'rev-parse', '--abbrev-ref', 'HEAD'], {
        timeout: 3000,
      });
      branch = branchOut.trim() || null;
    } catch {
      // Unborn or detached HEAD
    }
    return { path: realPath, exists: true, isDir: true, isGit: true, gitRoot, branch };
  } catch {
    return { path: realPath, exists: true, isDir: true, isGit: false, gitRoot: null, branch: null };
  }
}

export async function findBranchWorktree(gitRoot, branchName) {
  if (!gitRoot || !branchName) return null;
  const target = branchName.replace(/^refs\/heads\//, '').trim();
  if (!target) return null;
  try {
    const { stdout } = await execFileAsync('git', ['-C', gitRoot, 'worktree', 'list', '--porcelain'], {
      timeout: 3000,
    });
    let currentPath = null;
    for (const rawLine of stdout.split('\n')) {
      const line = rawLine.trim();
      if (!line) {
        currentPath = null;
        continue;
      }
      if (line.startsWith('worktree ')) {
        currentPath = line.slice('worktree '.length).trim();
      } else if (line.startsWith('branch refs/heads/') && currentPath) {
        const checkedOut = line.slice('branch refs/heads/'.length).trim();
        if (checkedOut === target) return currentPath;
      }
    }
  } catch {
    // Ignore if git worktree query fails; let daemon handle it.
  }
  return null;
}

export function parseGithubRepoFromRemote(remoteUrl) {
  const raw = String(remoteUrl ?? '').trim();
  const httpsMatch = /^https?:\/\/github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(raw);
  if (httpsMatch) return { owner: httpsMatch[1], repo: httpsMatch[2] };
  const sshMatch = /^(?:ssh:\/\/)?git@github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(raw);
  if (sshMatch) return { owner: sshMatch[1], repo: sshMatch[2] };
  return null;
}

export async function resolvePrContextLink(rawPr, gitRoot = null) {
  const trimmed = String(rawPr ?? '').trim();
  if (!trimmed) return null;

  const urlMatch = /^https?:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)(?:[/?#].*)?$/i.exec(trimmed);
  if (urlMatch) {
    const number = Number(urlMatch[3]);
    if (!Number.isSafeInteger(number) || number < 1) return null;
    const owner = urlMatch[1];
    const repo = urlMatch[2];
    return {
      kind: 'pr',
      url: `https://github.com/${owner}/${repo}/pull/${number}`,
      owner,
      repo,
      number,
    };
  }

  const numMatch = /^#?(\d+)$/.exec(trimmed);
  if (numMatch) {
    const number = Number(numMatch[1]);
    if (!Number.isSafeInteger(number) || number < 1) return null;
    if (!gitRoot) return { needsFullUrl: true, number };
    try {
      const { stdout } = await execFileAsync('git', ['-C', gitRoot, 'remote', 'get-url', 'origin'], {
        timeout: 3000,
      });
      const parsed = parseGithubRepoFromRemote(stdout.trim());
      if (!parsed) return { needsFullUrl: true, number };
      return {
        kind: 'pr',
        url: `https://github.com/${parsed.owner}/${parsed.repo}/pull/${number}`,
        owner: parsed.owner,
        repo: parsed.repo,
        number,
      };
    } catch {
      return { needsFullUrl: true, number };
    }
  }

  return null;
}

export async function selectPrompt({
  title,
  subtitle,
  items,
  initialIndex = 0,
  allowBack = false,
  input = process.stdin,
  output = process.stdout,
}) {
  if (!items.length) throw new CliError('operation_failed', `No choices available for ${title}.`, 1);
  const s = makeStyle(output);
  let cursor = Math.max(0, Math.min(initialIndex, items.length - 1));
  let renderedLines = 0;

  const width = () => Math.max(40, (output.columns || 80) - 1);
  const maxVisible = () => Math.min(items.length, Math.max(5, (output.rows || 24) - 8));

  function clearBlock() {
    if (!renderedLines || !output.isTTY) return;
    output.write(`\x1b[${renderedLines}A\x1b[J`);
    renderedLines = 0;
  }

  function render() {
    clearBlock();
    const w = width();
    const visible = maxVisible();
    let start = 0;
    if (items.length > visible) {
      start = Math.max(0, Math.min(cursor - Math.floor(visible / 2), items.length - visible));
    }
    const end = Math.min(items.length, start + visible);

    const lines = [];
    lines.push(`${s.cyan('?')} ${s.bold(fitLine(title, w - 3))}`);
    if (subtitle) {
      lines.push(`  ${s.dim(fitLine(subtitle, w - 3))}`);
    }
    if (start > 0) {
      lines.push(`  ${s.dim(`↑ ${start} more`)}`);
    }

    for (let i = start; i < end; i++) {
      const item = items[i];
      const active = i === cursor;
      const pointer = active ? s.cyan('❯') : ' ';
      const badge = item.badge ? ` ${s.dim(`[${clean(item.badge)}]`)}` : '';
      const labelText = clean(item.label);
      const label = active ? s.bold(s.cyan(labelText)) : labelText;
      const prefixLen = 3 + labelText.length + (item.badge ? item.badge.length + 3 : 0);
      let desc = '';
      if (item.description && w - prefixLen > 12) {
        const trimmed = fitLine(item.description, w - prefixLen - 3);
        desc = `  ${s.dim(trimmed)}`;
      }
      const line = `${pointer} ${label}${badge}${desc}`;
      lines.push(visibleLength(line) > w ? fitLine(line.replace(/\x1b\[[0-9;]*m/g, ''), w) : line);
    }

    if (end < items.length) {
      lines.push(`  ${s.dim(`↓ ${items.length - end} more`)}`);
    }

    const hint = allowBack
      ? '↑/↓ move · Enter select · Esc back · Ctrl-C cancel'
      : '↑/↓ move · Enter select · Ctrl-C cancel';
    lines.push(`  ${s.gray(fitLine(hint, w - 3))}`);

    output.write(`${lines.join('\n')}\n`);
    renderedLines = lines.length;
  }

  return new Promise((resolveChoice, rejectChoice) => {
    const wasRaw = input.isRaw;
    emitKeypressEvents(input, { escapeCodeTimeout: 50 });
    if (input.isTTY && typeof input.setRawMode === 'function') {
      input.setRawMode(true);
    }
    if (output.isTTY) output.write('\x1b[?25l');
    input.resume();

    function cleanup() {
      input.off('keypress', onKeypress);
      if (output.isTTY) output.write('\x1b[?25h');
      if (input.isTTY && typeof input.setRawMode === 'function') {
        input.setRawMode(Boolean(wasRaw));
      }
      input.pause();
    }

    function finish(selected, displayValue) {
      clearBlock();
      cleanup();
      if (selected === BACK) {
        resolveChoice(BACK);
        return;
      }
      if (!selected?.transient) {
        const summary = `${s.green('✓')} ${s.bold(clean(title))}  ${s.dim(clean(displayValue))}`;
        output.write(`${summary}\n`);
      }
      resolveChoice(selected);
    }

    function onKeypress(str, key = {}) {
      if (key.ctrl && key.name === 'c') {
        clearBlock();
        cleanup();
        rejectChoice(new CliError('cancelled', 'Cancelled.', 130));
        return;
      }
      if (key.name === 'up' || (!key.ctrl && str === 'k')) {
        cursor = (cursor - 1 + items.length) % items.length;
        render();
        return;
      }
      if (key.name === 'down' || (!key.ctrl && str === 'j')) {
        cursor = (cursor + 1) % items.length;
        render();
        return;
      }
      if (key.name === 'home') {
        cursor = 0;
        render();
        return;
      }
      if (key.name === 'end') {
        cursor = items.length - 1;
        render();
        return;
      }
      if ((key.name === 'escape' || key.name === 'left') && allowBack) {
        finish(BACK);
        return;
      }
      if (key.name === 'escape' && !allowBack) {
        clearBlock();
        cleanup();
        rejectChoice(new CliError('cancelled', 'Cancelled.', 130));
        return;
      }
      if (key.name === 'return' || key.name === 'enter') {
        const chosen = items[cursor];
        finish(chosen, chosen.summary ?? chosen.label);
      }
    }

    input.on('keypress', onKeypress);
    render();
  });
}

export async function textPrompt({
  title,
  placeholder = '',
  defaultValue = '',
  required = false,
  allowBack = false,
  mask = false,
  validate,
  input = process.stdin,
  output = process.stdout,
}) {
  const s = makeStyle(output);
  let value = defaultValue;
  let cursor = value.length;
  let errorText = null;
  let renderedLines = 0;

  const width = () => Math.max(40, (output.columns || 80) - 1);

  function clearBlock() {
    if (!renderedLines || !output.isTTY) return;
    output.write(`\x1b[${renderedLines}A\x1b[J`);
    renderedLines = 0;
  }

  function render() {
    clearBlock();
    const w = width();
    const lines = [];
    lines.push(`${s.cyan('?')} ${s.bold(fitLine(title, w - 3))}`);

    const maxInputWidth = Math.max(20, w - 4);
    let shown;
    if (!value) {
      shown = placeholder ? s.dim(fitLine(placeholder, maxInputWidth)) : '';
    } else {
      const displaySource = mask ? '•'.repeat(value.length) : value;
      const start = Math.max(0, cursor - maxInputWidth + 1);
      const slice = displaySource.slice(start, start + maxInputWidth);
      const caretOffset = cursor - start;
      if (output.isTTY) {
        const before = clean(slice.slice(0, caretOffset));
        const at = slice[caretOffset] ? clean(slice[caretOffset]) : ' ';
        const after = clean(slice.slice(caretOffset + 1));
        shown = `${before}\x1b[7m${at}\x1b[27m${after}`;
      } else {
        shown = clean(slice);
      }
    }
    lines.push(`  ${s.cyan('›')} ${shown}`);

    if (errorText) {
      lines.push(`  ${s.yellow(fitLine(errorText, w - 3))}`);
    }
    const hint = allowBack
      ? 'Enter submit · Esc back · Ctrl-C cancel'
      : 'Enter submit · Ctrl-C cancel';
    lines.push(`  ${s.gray(fitLine(hint, w - 3))}`);

    output.write(`${lines.join('\n')}\n`);
    renderedLines = lines.length;
  }

  return new Promise((resolveText, rejectText) => {
    const wasRaw = input.isRaw;
    emitKeypressEvents(input, { escapeCodeTimeout: 50 });
    if (input.isTTY && typeof input.setRawMode === 'function') {
      input.setRawMode(true);
    }
    if (output.isTTY) output.write('\x1b[?25l');
    input.resume();

    function cleanup() {
      input.off('keypress', onKeypress);
      if (output.isTTY) output.write('\x1b[?25h');
      if (input.isTTY && typeof input.setRawMode === 'function') {
        input.setRawMode(Boolean(wasRaw));
      }
      input.pause();
    }

    async function trySubmit() {
      const trimmed = value.trim();
      if (required && !trimmed) {
        errorText = 'Please enter a value.';
        render();
        return;
      }
      if (validate) {
        const problem = await validate(trimmed);
        if (problem) {
          errorText = problem;
          render();
          return;
        }
      }
      clearBlock();
      cleanup();
      const summaryVal = !trimmed
        ? '(skipped)'
        : mask
          ? '(hidden)'
          : fitLine(trimmed, Math.max(24, width() - title.length - 6));
      output.write(`${s.green('✓')} ${s.bold(clean(title))}  ${s.dim(summaryVal)}\n`);
      resolveText(trimmed);
    }

    function onKeypress(str, key = {}) {
      if (key.ctrl && key.name === 'c') {
        clearBlock();
        cleanup();
        rejectText(new CliError('cancelled', 'Cancelled.', 130));
        return;
      }
      if (key.name === 'escape') {
        if (allowBack) {
          clearBlock();
          cleanup();
          resolveText(BACK);
          return;
        }
        clearBlock();
        cleanup();
        rejectText(new CliError('cancelled', 'Cancelled.', 130));
        return;
      }
      if (key.name === 'return' || key.name === 'enter') {
        void trySubmit();
        return;
      }
      errorText = null;
      if (key.name === 'backspace') {
        if (cursor > 0) {
          value = value.slice(0, cursor - 1) + value.slice(cursor);
          cursor--;
        }
        render();
        return;
      }
      if (key.name === 'delete') {
        if (cursor < value.length) {
          value = value.slice(0, cursor) + value.slice(cursor + 1);
        }
        render();
        return;
      }
      if (key.name === 'left') {
        if (cursor > 0) cursor--;
        render();
        return;
      }
      if (key.name === 'right') {
        if (cursor < value.length) cursor++;
        render();
        return;
      }
      if (key.name === 'home' || (key.ctrl && key.name === 'a')) {
        cursor = 0;
        render();
        return;
      }
      if (key.name === 'end' || (key.ctrl && key.name === 'e')) {
        cursor = value.length;
        render();
        return;
      }
      if (key.ctrl && key.name === 'u') {
        value = value.slice(cursor);
        cursor = 0;
        render();
        return;
      }
      if (key.ctrl && key.name === 'w') {
        const before = value.slice(0, cursor).replace(/\s*\S+\s*$/, '');
        value = before + value.slice(cursor);
        cursor = before.length;
        render();
        return;
      }
      if (str && !key.ctrl && !key.meta) {
        const printable = str.replace(/[\r\n]+/g, ' ');
        value = value.slice(0, cursor) + printable + value.slice(cursor);
        cursor += printable.length;
        render();
      }
    }

    input.on('keypress', onKeypress);
    render();
  });
}

async function loadProviderChoices(client) {
  const [catalogRes, settingsRes] = await Promise.all([
    client.rpc('providers.catalog', {}).catch(() => ({ providers: [] })),
    client.rpc('settings.list', {}).catch(() => ({ settings: [] })),
  ]);
  const settingsMap = new Map((settingsRes?.settings ?? []).map(s => [s.path, s.value]));
  const enabledMap = settingsMap.get('providers.enabled') ?? {};
  const defaultProvider = settingsMap.get('model.defaultProvider') ?? null;
  const providerDefaults = settingsMap.get('model.providerDefaults') ?? {};
  const defaultSpecialist = settingsMap.get('specialists.default') ?? null;

  const visible = (catalogRes?.providers ?? []).filter(p => p.visible !== false);
  const enabledList = visible.filter(p => enabledMap[p.id] === true);
  const otherList = visible.filter(p => enabledMap[p.id] !== true);

  return {
    enabled: enabledList,
    other: otherList,
    defaultProvider,
    providerDefaults,
    defaultSpecialist,
  };
}

async function loadSpecialistChoices(client, providerId) {
  const params = providerId ? { provider: providerId } : {};
  const res = await client.rpc('specialist.list', params).catch(() => ({ specialists: [] }));
  const visible = (res?.specialists ?? []).filter(s => !s.hidden);
  return visible;
}

function buildDirectoryOptions(info) {
  const options = [];
  if (info.isGit) {
    const isSubdir = info.gitRoot && info.gitRoot !== info.path;
    const branchNote = info.branch ? `branch ${info.branch}` : 'git repo';
    options.push({
      id: 'git-worktree',
      label: info.gitRoot,
      badge: 'isolated worktree',
      description: isSubdir ? `Git root (${branchNote})` : branchNote,
      summary: `${info.gitRoot} (worktree)`,
      repositoryPath: info.gitRoot,
      plainFolder: false,
      skipIsolation: false,
    });
    options.push({
      id: 'git-inplace',
      label: info.gitRoot,
      badge: 'in-place',
      description: 'Work directly in repo without a separate worktree',
      summary: `${info.gitRoot} (in-place)`,
      repositoryPath: info.gitRoot,
      plainFolder: false,
      skipIsolation: true,
    });
    if (isSubdir) {
      options.push({
        id: 'subdir-plain',
        label: info.path,
        badge: 'plain folder',
        description: 'Current subdirectory only (no git integration)',
        summary: `${info.path} (plain folder)`,
        repositoryPath: info.path,
        plainFolder: true,
        skipIsolation: false,
      });
    }
  } else if (info.exists && info.isDir) {
    options.push({
      id: 'plain-folder',
      label: info.path,
      badge: 'plain folder',
      description: 'Not a git repository',
      summary: `${info.path} (plain folder)`,
      repositoryPath: info.path,
      plainFolder: true,
      skipIsolation: false,
    });
  }
  options.push({
    id: 'custom-path',
    label: 'Choose a different directory…',
    description: 'Enter another local path',
    transient: true,
  });
  return options;
}

async function loadRemoteRepoPaths(client) {
  const res = await client.rpc('workspace.list', { limit: 100 }).catch(() => ({ workspaces: [] }));
  const seen = new Map();
  for (const ws of res?.workspaces ?? []) {
    if (!ws.repositoryPath) continue;
    if (!seen.has(ws.repositoryPath)) {
      seen.set(ws.repositoryPath, {
        path: ws.repositoryPath,
        name: ws.repositoryName || null,
        plainFolder: Boolean(ws.plainFolder),
      });
    }
  }
  return [...seen.values()];
}

export async function runNewWorkspaceWizard(client, options = {}) {
  const {
    initialDir,
    presetProvider,
    presetSpecialist,
    presetModel,
    presetPrompt,
    input = process.stdin,
    output = process.stdout,
    cwd = process.cwd(),
  } = options;

  const s = makeStyle(output);
  const hostSuffix = client.isRemote ? ` on ${clean(client.hostId)}` : '';
  output.write(`${s.bold(`Create Intent workspace${hostSuffix}`)}\n`);

  const providerMeta = await loadProviderChoices(client);
  let dirInfo = client.isRemote ? null : await inspectDirectory(initialDir ?? cwd, cwd);
  const remoteRepos = client.isRemote ? await loadRemoteRepoPaths(client) : [];

  let chosenDir = null;
  let chosenProvider = presetProvider ?? null;
  let chosenSpecialist = presetSpecialist !== undefined ? presetSpecialist : undefined;
  let chosenPrompt = presetPrompt !== undefined ? presetPrompt : undefined;
  let showAllProviders = providerMeta.enabled.length === 0;

  let step = 0;

  while (step < 4) {
    if (step === 0) {
      if (client.isRemote) {
        if (initialDir && !chosenDir) {
          chosenDir = {
            repositoryPath: initialDir,
            plainFolder: false,
            skipIsolation: false,
          };
          output.write(`${s.green('✓')} ${s.bold('Remote directory')}  ${s.dim(clean(initialDir))}\n`);
          step = presetProvider ? (presetSpecialist !== undefined ? (presetPrompt !== undefined ? 4 : 3) : 2) : 1;
          continue;
        }
        const remoteOptions = [
          ...remoteRepos.map(r => ({
            id: `remote:${r.path}`,
            label: r.path,
            badge: r.plainFolder ? 'plain folder' : (r.name || 'repo'),
            summary: r.path,
            repositoryPath: r.path,
            plainFolder: r.plainFolder,
            skipIsolation: false,
          })),
          {
            id: 'custom-remote-path',
            label: 'Enter a remote directory path…',
            description: `Path on host "${client.hostId}"`,
            transient: true,
          },
        ];

        let selectedRemote = null;
        if (remoteOptions.length > 1) {
          const pick = await selectPrompt({
            title: `Remote directory (${client.hostId})`,
            items: remoteOptions,
            initialIndex: 0,
            allowBack: false,
            input,
            output,
          });
          if (pick.id !== 'custom-remote-path') {
            selectedRemote = pick;
          }
        }
        if (!selectedRemote) {
          const entered = await textPrompt({
            title: `Remote directory (${client.hostId})`,
            placeholder: '/path/to/repo on remote host',
            required: true,
            allowBack: remoteOptions.length > 1,
            input,
            output,
          });
          if (entered === BACK) continue;
          selectedRemote = { repositoryPath: entered, plainFolder: false, skipIsolation: false };
        }
        chosenDir = selectedRemote;
        step = presetProvider ? (presetSpecialist !== undefined ? (presetPrompt !== undefined ? 4 : 3) : 2) : 1;
        continue;
      }

      if (!dirInfo.exists || !dirInfo.isDir) {
        const entered = await textPrompt({
          title: 'Working directory',
          placeholder: cwd,
          defaultValue: initialDir ?? cwd,
          required: true,
          allowBack: false,
          validate: async candidate => {
            const check = await inspectDirectory(candidate, cwd);
            return check.exists && check.isDir ? null : `Directory not found: ${check.path}`;
          },
          input,
          output,
        });
        dirInfo = await inspectDirectory(entered, cwd);
        continue;
      }

      const dirOptions = buildDirectoryOptions(dirInfo);
      const pick = await selectPrompt({
        title: 'Working directory',
        subtitle: dirInfo.isGit
          ? `Detected git repository (${dirInfo.branch ?? 'detached HEAD'})`
          : 'Detected plain folder (no git repository)',
        items: dirOptions,
        initialIndex: 0,
        allowBack: false,
        input,
        output,
      });

      if (pick.id === 'custom-path') {
        const entered = await textPrompt({
          title: 'Directory path',
          placeholder: dirInfo.path,
          defaultValue: dirInfo.path,
          required: true,
          allowBack: true,
          validate: async candidate => {
            const check = await inspectDirectory(candidate, cwd);
            return check.exists && check.isDir ? null : `Directory not found: ${check.path}`;
          },
          input,
          output,
        });
        if (entered !== BACK) {
          if (output.isTTY) output.write('\x1b[1A\x1b[2K');
          dirInfo = await inspectDirectory(entered, cwd);
        }
        continue;
      }

      chosenDir = pick;
      step = presetProvider ? (presetSpecialist !== undefined ? (presetPrompt !== undefined ? 4 : 3) : 2) : 1;
      continue;
    }

    if (step === 1) {
      const pool = showAllProviders
        ? [...providerMeta.enabled, ...providerMeta.other]
        : providerMeta.enabled;

      const items = pool.map(p => {
        const isDefault = p.id === providerMeta.defaultProvider;
        const isEnabled = providerMeta.enabled.some(e => e.id === p.id);
        const modelHint = providerMeta.providerDefaults?.[p.id];
        return {
          id: p.id,
          label: p.shortName || p.displayName || p.id,
          badge: isDefault ? 'default' : (isEnabled ? undefined : 'not enabled'),
          description: modelHint ? `default model: ${modelHint}` : (p.displayName !== p.shortName ? p.displayName : undefined),
          summary: `${p.shortName || p.id}${modelHint ? ` (${modelHint})` : ''}`,
        };
      });

      if (!items.length) {
        items.push({ id: null, label: 'Daemon default', description: 'Use configured default provider' });
      } else if (!showAllProviders && providerMeta.other.length > 0) {
        items.push({
          id: '__show_all__',
          label: `Show all providers (${providerMeta.other.length} more)…`,
          description: 'Include providers not currently enabled',
          transient: true,
        });
      }

      const defaultIdx = Math.max(0, items.findIndex(item => item.id === (chosenProvider ?? providerMeta.defaultProvider)));
      const pick = await selectPrompt({
        title: 'Provider',
        items,
        initialIndex: defaultIdx,
        allowBack: true,
        input,
        output,
      });

      if (pick === BACK) {
        if (output.isTTY) output.write('\x1b[1A\x1b[2K');
        step = 0;
        continue;
      }
      if (pick.id === '__show_all__') {
        showAllProviders = true;
        continue;
      }
      chosenProvider = pick.id;
      step = presetSpecialist !== undefined ? (presetPrompt !== undefined ? 4 : 3) : 2;
      continue;
    }

    if (step === 2) {
      const specialists = await loadSpecialistChoices(client, chosenProvider);
      const items = [
        {
          id: null,
          label: 'General',
          description: 'No specialist role — standard workspace agent',
          summary: 'General',
        },
        ...specialists.map(sp => {
          const modelNote = sp.resolvedModel ? ` · ${sp.resolvedModel}` : '';
          return {
            id: sp.id,
            label: sp.name || sp.id,
            badge: sp.id === providerMeta.defaultSpecialist ? 'default' : undefined,
            description: `${sp.description ?? ''}${modelNote}`.trim(),
            summary: sp.name || sp.id,
          };
        }),
      ];

      const preferred = chosenSpecialist !== undefined
        ? chosenSpecialist
        : (providerMeta.defaultSpecialist ?? (specialists.some(sp => sp.id === 'developer') ? 'developer' : null));
      const initialIndex = Math.max(0, items.findIndex(item => item.id === preferred));

      const pick = await selectPrompt({
        title: 'Specialist',
        items,
        initialIndex,
        allowBack: true,
        input,
        output,
      });

      if (pick === BACK) {
        if (output.isTTY) output.write('\x1b[1A\x1b[2K');
        step = presetProvider ? 0 : 1;
        continue;
      }
      chosenSpecialist = pick.id;
      step = presetPrompt !== undefined ? 4 : 3;
      continue;
    }

    if (step === 3) {
      const entered = await textPrompt({
        title: 'Initial prompt',
        placeholder: 'Describe what you want to work on (Enter to skip)',
        defaultValue: chosenPrompt ?? '',
        required: false,
        allowBack: true,
        input,
        output,
      });

      if (entered === BACK) {
        if (output.isTTY) output.write('\x1b[1A\x1b[2K');
        step = presetSpecialist !== undefined ? (presetProvider ? 0 : 1) : 2;
        continue;
      }
      chosenPrompt = entered;
      step = 4;
    }
  }

  return {
    repositoryPath: chosenDir.repositoryPath,
    plainFolder: chosenDir.plainFolder,
    skipIsolation: chosenDir.skipIsolation,
    provider: chosenProvider,
    specialist: chosenSpecialist,
    model: presetModel ?? null,
    prompt: chosenPrompt || null,
  };
}
