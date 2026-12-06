import { execFileSync, spawn as nodeSpawn } from 'node:child_process';
import { createHash, timingSafeEqual } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { CliError } from './errors.mjs';
import { resolveConfigDir } from './hosts.mjs';

export const TAILCAT_VERSION = '0.4.0';
const TAILCAT_RELEASE_BASE = `https://github.com/tailscale/tailcat/releases/download/v${TAILCAT_VERSION}`;
const KILL_ESCALATION_MS = 2000;

export const TAILCAT_PREBUILT = {
  'linux-x64': {
    asset: `tailcat_${TAILCAT_VERSION}_linux_amd64.tar.gz`,
    sha256: '8b819c43dfdf806b5663e23535aba557bb106075b0b5839df289af9bba70bec2',
  },
  'linux-arm64': {
    asset: `tailcat_${TAILCAT_VERSION}_linux_arm64.tar.gz`,
    sha256: '3b77322350f64d229d5b2119b159b863b4bcffa0a62a0294682423a19956dc76',
  },
  'win32-x64': {
    asset: `tailcat_${TAILCAT_VERSION}_windows_amd64.zip`,
    sha256: 'c238a4e8d3b460423a67e5ad400888b73ffa0b28e15173fd32c9acb699a3a89e',
  },
  'win32-arm64': {
    asset: `tailcat_${TAILCAT_VERSION}_windows_arm64.zip`,
    sha256: '78b26d4be91d251bb9b8b865139bddc5e4545ca1c3316a90faa57c6521aed153',
  },
};

export function tailcatBinaryName(platform = process.platform) {
  return platform === 'win32' ? 'tailcat.exe' : 'tailcat';
}

function isExecutableFile(filePath, platform = process.platform) {
  if (!filePath) return false;
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    if (platform !== 'win32') {
      accessSync(filePath, fsConstants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function findOnPath(name, env = process.env, platform = process.platform) {
  const pathVar = env.PATH ?? env.Path ?? '';
  for (const dir of pathVar.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    if (isExecutableFile(candidate, platform)) return candidate;
  }
  return null;
}

export function cachedTailcatPath({ env = process.env, platform = process.platform, configDir } = {}) {
  const base = configDir ?? resolveConfigDir(env, platform);
  return join(base, 'bin', `tailcat-${TAILCAT_VERSION}`, tailcatBinaryName(platform));
}

export function findExistingTailcat({ env = process.env, platform = process.platform, configDir } = {}) {
  const binName = tailcatBinaryName(platform);

  // 1. Explicit env overrides
  for (const key of ['TAILCAT_BIN', 'INTENTD_TAILCAT_BIN']) {
    const raw = env[key]?.trim();
    if (raw) {
      const candidate = resolve(raw);
      if (isExecutableFile(candidate, platform)) return candidate;
    }
  }

  // 2. CLI cached lazy-loaded binary
  const cached = cachedTailcatPath({ env, platform, configDir });
  if (isExecutableFile(cached, platform)) return cached;

  // 3. Adjacent to intentd on PATH (release archive libexec/tailcat or flat layout)
  const intentdBin = findOnPath(platform === 'win32' ? 'intentd.exe' : 'intentd', env, platform);
  if (intentdBin) {
    let realIntentd = intentdBin;
    try {
      realIntentd = realpathSync(intentdBin);
    } catch {
      // Fall back to unresolved path.
    }
    const intentdDir = dirname(realIntentd);
    for (const candidate of [
      join(intentdDir, 'libexec', binName),
      join(intentdDir, binName),
      join(dirname(intentdDir), 'libexec', binName),
    ]) {
      if (isExecutableFile(candidate, platform)) return candidate;
    }
  }

  // 4. Standard Intent desktop app installations
  const home = homedir();
  const appCandidates = platform === 'darwin'
    ? [
        join('/Applications/Intent.app/Contents/Resources/tailcat', binName),
        join(home, 'Applications/Intent.app/Contents/Resources/tailcat', binName),
      ]
    : platform === 'win32'
      ? [
          join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'Programs', 'Intent', 'resources', 'tailcat', binName),
        ]
      : [
          join('/opt/Intent/resources/tailcat', binName),
          join('/usr/lib/intent/resources/tailcat', binName),
          join(home, '.local/share/intent/tailcat', binName),
        ];
  for (const candidate of appCandidates) {
    if (isExecutableFile(candidate, platform)) return candidate;
  }

  // 5. Bare tailcat on PATH
  return findOnPath(binName, env, platform);
}

function isSafeArchiveEntry(entry) {
  if (!entry || entry.startsWith('/') || entry.startsWith('\\') || /^[a-zA-Z]:/.test(entry)) return false;
  const parts = entry.split(/[/\\]+/);
  return !parts.some(part => part === '..');
}

function isLinkListingLine(line) {
  return /^[lh]/.test(line) || /\s->\s/.test(line);
}

function resolveArchiveTool(archivePath, platform = process.platform) {
  if (!archivePath.endsWith('.zip')) return { kind: 'tar', command: 'tar' };
  if (platform === 'win32') {
    const systemTar = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    if (existsSync(systemTar)) return { kind: 'tar', command: systemTar };
  }
  for (const [kind, cmd, probe] of [
    ['unzip', 'unzip', ['-h']],
    ['tar', 'bsdtar', ['--version']],
  ]) {
    try {
      execFileSync(cmd, probe, { stdio: 'ignore' });
      return { kind, command: cmd };
    } catch {
      // Try next tool.
    }
  }
  try {
    const version = execFileSync('tar', ['--version'], { encoding: 'utf8' });
    if (version.includes('bsdtar')) return { kind: 'tar', command: 'tar' };
  } catch {
    // Fall through.
  }
  throw new CliError('unavailable', 'No zip extractor found to unpack tailcat. Install unzip or bsdtar, or set TAILCAT_BIN.', 4);
}

function extractVerifiedArchive(archivePath, extractDir, platform = process.platform) {
  const tool = resolveArchiveTool(archivePath, platform);
  const cwd = dirname(archivePath);
  const base = archivePath.slice(cwd.length + 1);

  const listOut = tool.kind === 'unzip'
    ? execFileSync(tool.command, ['-Z1', archivePath], { encoding: 'utf8' })
    : execFileSync(tool.command, ['-tf', base], { encoding: 'utf8', cwd });
  const entries = listOut.split('\n').map(l => l.trim()).filter(Boolean);
  const unsafe = entries.filter(e => !isSafeArchiveEntry(e));
  if (unsafe.length) {
    throw new CliError('unavailable', 'Refusing to extract tailcat archive with unsafe paths.', 4);
  }

  const verboseOut = tool.kind === 'unzip'
    ? execFileSync(tool.command, ['-Z', archivePath], { encoding: 'utf8' })
    : execFileSync(tool.command, ['-tvf', base], { encoding: 'utf8', cwd });
  if (verboseOut.split('\n').some(isLinkListingLine)) {
    throw new CliError('unavailable', 'Refusing to extract tailcat archive containing symlink entries.', 4);
  }

  if (tool.kind === 'unzip') {
    execFileSync(tool.command, ['-o', '-q', archivePath, '-d', extractDir]);
  } else {
    execFileSync(tool.command, ['-xf', base, '-C', extractDir], { cwd });
  }
}

function findFileRecursive(dir, filename) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isFile() && entry.name === filename) return full;
    if (entry.isDirectory()) {
      const nested = findFileRecursive(full, filename);
      if (nested) return nested;
    }
  }
  return null;
}

function sha256Matches(buffer, expectedHex) {
  const actual = Buffer.from(createHash('sha256').update(buffer).digest('hex'), 'utf8');
  const expected = Buffer.from(expectedHex.toLowerCase(), 'utf8');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export async function ensureTailcatBinary({
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  configDir,
  fetchImpl = globalThis.fetch,
  prebuiltMap = TAILCAT_PREBUILT,
  releaseBaseUrl = TAILCAT_RELEASE_BASE,
  stderr = process.stderr,
} = {}) {
  const existing = findExistingTailcat({ env, platform, configDir });
  if (existing) return existing;

  if (env.INTENT_CLI_NO_TAILCAT_DOWNLOAD === '1') {
    throw new CliError(
      'unavailable',
      'No local tailcat binary found and lazy download is disabled (INTENT_CLI_NO_TAILCAT_DOWNLOAD=1). Set TAILCAT_BIN=/path/to/tailcat.',
      4,
    );
  }

  const targetKey = `${platform}-${arch}`;
  const spec = prebuiltMap[targetKey];
  if (!spec) {
    throw new CliError(
      'unavailable',
      `No local tailcat binary found and no prebuilt tailcat v${TAILCAT_VERSION} archive is available for ${targetKey}. Install Intent.app, place tailcat on PATH, or set TAILCAT_BIN=/path/to/tailcat.`,
      4,
    );
  }

  const targetPath = cachedTailcatPath({ env, platform, configDir });
  const binDir = dirname(targetPath);
  mkdirSync(binDir, { recursive: true, mode: 0o700 });

  const url = `${releaseBaseUrl}/${spec.asset}`;
  stderr?.write?.(`Downloading tailcat v${TAILCAT_VERSION} (${targetKey})...\n`);

  let response;
  try {
    response = await fetchImpl(url, {
      headers: { 'user-agent': 'intent-cli' },
      redirect: 'follow',
    });
  } catch (error) {
    throw new CliError('unavailable', `Failed to download tailcat v${TAILCAT_VERSION}: ${error?.message ?? 'network error'}.`, 4);
  }
  if (!response?.ok) {
    throw new CliError('unavailable', `Failed to download tailcat v${TAILCAT_VERSION}: HTTP ${response?.status ?? 'unknown'}.`, 4);
  }

  const bytes = Buffer.from(await response.arrayBuffer());
  if (!sha256Matches(bytes, spec.sha256)) {
    throw new CliError('unavailable', `Downloaded tailcat archive failed SHA-256 verification. Aborting.`, 4);
  }

  const workDir = mkdtempSync(join(binDir, '.tmp-'));
  try {
    const archivePath = join(workDir, spec.asset);
    const extractDir = join(workDir, 'out');
    mkdirSync(extractDir, { recursive: true });
    writeFileSync(archivePath, bytes);
    extractVerifiedArchive(archivePath, extractDir, platform);

    const extracted = findFileRecursive(extractDir, tailcatBinaryName(platform));
    if (!extracted) {
      throw new CliError('unavailable', `tailcat binary not found inside ${spec.asset}.`, 4);
    }
    if (platform !== 'win32') {
      chmodSync(extracted, 0o755);
    }
    renameSync(extracted, targetPath);
    return targetPath;
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

function killWithEscalation(child) {
  try {
    child.kill();
  } catch {
    return;
  }
  if (child.exitCode !== null || child.signalCode !== null) return;
  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGKILL');
      } catch {
        // Already exited.
      }
    }
  }, KILL_ESCALATION_MS);
  timer.unref?.();
}

export function createTailcatTunnel({ tcAddress, remotePort, binaryPath, spawn = nodeSpawn }) {
  const children = new Set();
  const server = createServer(socket => {
    let child;
    try {
      child = spawn(binaryPath, [tcAddress, String(remotePort)], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch {
      // Never log spawn errors verbatim: argv contains the tcAddress key.
      socket.destroy();
      return;
    }

    children.add(child);
    let tornDown = false;
    const teardown = () => {
      if (tornDown) return;
      tornDown = true;
      children.delete(child);
      killWithEscalation(child);
      socket.destroy();
    };

    child.on('error', teardown);
    child.on('exit', teardown);
    socket.on('close', teardown);
    socket.on('error', () => {});
    // Drain stderr silently so tc addresses/keys never leak into terminal output.
    child.stderr?.resume();

    if (!child.stdin || !child.stdout) {
      teardown();
      return;
    }
    child.stdin.on('error', teardown);
    socket.pipe(child.stdin);
    child.stdout.pipe(socket);
  });

  return new Promise((resolveTunnel, rejectTunnel) => {
    server.once('error', rejectTunnel);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close();
        rejectTunnel(new CliError('unavailable', 'Tailcat local forwarder failed to bind a loopback port.', 4));
        return;
      }
      resolveTunnel({
        localPort: addr.port,
        close() {
          server.close();
          for (const child of children) killWithEscalation(child);
          children.clear();
        },
      });
    });
  });
}
