import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { CliError, usage } from './errors.mjs';

const execFileAsync = promisify(execFile);

const HOST_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const KEYCHAIN_SERVICE = 'intent-cli-host';

export function resolveConfigDir(env = process.env, platform = process.platform) {
  if (env.INTENT_CONFIG_DIR) return resolve(env.INTENT_CONFIG_DIR);
  const home = homedir();
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'intent-cli');
  if (platform === 'win32') return join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'intent-cli');
  return join(env.XDG_CONFIG_HOME || join(home, '.config'), 'intent');
}

function ensureConfigDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Best-effort on filesystems without POSIX mode bits.
  }
}

function atomicWriteFile(filePath, content, mode = 0o600) {
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, content, { encoding: 'utf8', mode });
  try {
    chmodSync(tmpPath, mode);
  } catch {
    // Best-effort.
  }
  renameSync(tmpPath, filePath);
}

export function validateHostName(name) {
  const trimmed = String(name ?? '').trim();
  if (!trimmed) usage('Host name is required.');
  if (trimmed === 'local') usage('"local" is reserved for the local daemon.');
  if (!HOST_NAME_RE.test(trimmed)) {
    usage('Host name must start with a letter or digit and use only letters, digits, ".", "_", or "-".');
  }
  return trimmed;
}

export function normalizeFingerprint(raw) {
  const cleaned = String(raw ?? '').trim().replaceAll(':', '').replaceAll('-', '').replaceAll(' ', '').toUpperCase();
  if (!/^[0-9A-F]{64}$/.test(cleaned)) {
    return null;
  }
  return cleaned.match(/.{2}/g).join(':');
}

export function parsePairingUri(rawInput) {
  const trimmed = String(rawInput ?? '').trim();
  if (!trimmed) usage('Pairing URI is required.');

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    usage('Invalid pairing URI. Paste the intent://pair?... link from `intentd pair`.');
  }

  if (parsed.protocol !== 'intent:' || parsed.hostname !== 'pair') {
    usage('Expected an intent://pair?... URI from `intentd pair`.');
  }

  const version = parsed.searchParams.get('v');
  if (version !== '1') {
    usage(`Unsupported pairing payload version (${version ?? 'missing'}). Expected v=1.`);
  }

  const mode = parsed.searchParams.get('mode');
  if (mode === 'node') {
    usage('This pairing link belongs to a node-mode daemon, which does not serve workspaces.');
  }

  const rawHosts = parsed.searchParams.get('host') ?? '';
  const hosts = rawHosts.split(',').map(h => h.trim()).filter(Boolean);
  const tcAddress = (parsed.searchParams.get('tc') ?? '').trim() || null;
  if (!hosts.length && !tcAddress) usage('Pairing URI is missing both host and tc addresses.');

  const rawPort = parsed.searchParams.get('port') ?? '';
  if (!/^\d+$/.test(rawPort)) usage('Pairing URI has an invalid port.');
  const port = Number(rawPort);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    usage('Pairing URI port must be between 1 and 65535.');
  }

  const fingerprint = normalizeFingerprint(parsed.searchParams.get('fp'));
  if (!fingerprint) usage('Pairing URI is missing a valid SHA-256 certificate fingerprint (fp).');

  const token = (parsed.searchParams.get('token') ?? '').trim();
  if (!token) usage('Pairing URI is missing an authentication token.');

  return { hosts, tcAddress, port, fingerprint, token };
}

function readConfig(env = process.env) {
  const dir = resolveConfigDir(env);
  const filePath = join(dir, 'hosts.json');
  if (!existsSync(filePath)) {
    return { version: 1, defaultHost: 'local', hosts: {} };
  }
  try {
    const data = JSON.parse(readFileSync(filePath, 'utf8'));
    return {
      version: 1,
      defaultHost: typeof data.defaultHost === 'string' && data.defaultHost ? data.defaultHost : 'local',
      hosts: data.hosts && typeof data.hosts === 'object' ? data.hosts : {},
    };
  } catch {
    throw new CliError('operation_failed', `Could not read host configuration at ${filePath}.`, 1);
  }
}

function writeConfig(config, env = process.env) {
  const dir = resolveConfigDir(env);
  ensureConfigDir(dir);
  const filePath = join(dir, 'hosts.json');
  atomicWriteFile(filePath, `${JSON.stringify(config, null, 2)}\n`, 0o600);
}

function readCredsFile(env = process.env) {
  const filePath = join(resolveConfigDir(env), 'credentials.json');
  if (!existsSync(filePath)) return {};
  try {
    const data = JSON.parse(readFileSync(filePath, 'utf8'));
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
}

function writeCredsFile(creds, env = process.env) {
  const dir = resolveConfigDir(env);
  ensureConfigDir(dir);
  const filePath = join(dir, 'credentials.json');
  atomicWriteFile(filePath, `${JSON.stringify(creds, null, 2)}\n`, 0o600);
}

function allowOsKeychain(env = process.env) {
  return !env.INTENT_CONFIG_DIR && env.INTENT_CLI_NO_KEYCHAIN !== '1';
}

async function storeToken(hostId, token, env = process.env) {
  if (allowOsKeychain(env)) {
    if (process.platform === 'darwin') {
      try {
        await execFileAsync('security', [
          'add-generic-password', '-U',
          '-s', KEYCHAIN_SERVICE,
          '-a', hostId,
          '-w', token,
        ], { timeout: 5000 });
        return 'keychain';
      } catch {
        // Fall through to 0600 file store.
      }
    } else if (process.platform === 'linux') {
      try {
        await new Promise((resolveCmd, rejectCmd) => {
          const child = execFile('secret-tool', [
            'store', '--label', `Intent CLI (${hostId})`,
            'service', KEYCHAIN_SERVICE,
            'account', hostId,
          ], { timeout: 5000 }, err => (err ? rejectCmd(err) : resolveCmd()));
          child.stdin.write(token);
          child.stdin.end();
        });
        return 'keychain';
      } catch {
        // secret-tool or keyring unavailable; fall through to 0600 file store.
      }
    }
  }
  const creds = readCredsFile(env);
  creds[hostId] = token;
  writeCredsFile(creds, env);
  return 'file';
}

async function loadToken(hostId, storage, env = process.env) {
  if (storage === 'keychain' && allowOsKeychain(env)) {
    if (process.platform === 'darwin') {
      try {
        const { stdout } = await execFileAsync('security', [
          'find-generic-password',
          '-s', KEYCHAIN_SERVICE,
          '-a', hostId,
          '-w',
        ], { timeout: 5000 });
        const token = stdout.trim();
        if (token) return token;
      } catch {
        // Fall through to check file store or fail cleanly.
      }
    } else if (process.platform === 'linux') {
      try {
        const { stdout } = await execFileAsync('secret-tool', [
          'lookup',
          'service', KEYCHAIN_SERVICE,
          'account', hostId,
        ], { timeout: 5000 });
        const token = stdout.trim();
        if (token) return token;
      } catch {
        // Fall through.
      }
    }
  }
  const creds = readCredsFile(env);
  return typeof creds[hostId] === 'string' && creds[hostId] ? creds[hostId] : null;
}

async function deleteToken(hostId, storage, env = process.env) {
  if (storage === 'keychain' && allowOsKeychain(env)) {
    if (process.platform === 'darwin') {
      await execFileAsync('security', [
        'delete-generic-password',
        '-s', KEYCHAIN_SERVICE,
        '-a', hostId,
      ], { timeout: 5000 }).catch(() => {});
    } else if (process.platform === 'linux') {
      await execFileAsync('secret-tool', [
        'clear',
        'service', KEYCHAIN_SERVICE,
        'account', hostId,
      ], { timeout: 5000 }).catch(() => {});
    }
  }
  const creds = readCredsFile(env);
  if (Object.hasOwn(creds, hostId)) {
    delete creds[hostId];
    writeCredsFile(creds, env);
  }
}

export function getDefaultHost(env = process.env) {
  return readConfig(env).defaultHost || 'local';
}

export function resolveSelectedHostId(explicitHost, env = process.env) {
  if (explicitHost !== undefined) {
    const trimmed = explicitHost.trim();
    if (!trimmed) usage('--host must contain a host name.');
    return trimmed;
  }
  if (env.INTENT_HOST?.trim()) return env.INTENT_HOST.trim();
  return getDefaultHost(env);
}

export function listConfiguredHosts(localSocketPath, env = process.env) {
  const config = readConfig(env);
  const hosts = [{
    id: 'local',
    default: config.defaultHost === 'local',
    transport: process.platform === 'win32' ? 'intentd cli' : 'local socket',
    endpoint: localSocketPath,
    fingerprint: null,
  }];
  for (const [id, entry] of Object.entries(config.hosts)) {
    const hasTailcat = Boolean(entry.tcAddress);
    hosts.push({
      id,
      default: config.defaultHost === id,
      transport: hasTailcat ? (entry.host ? 'wss+tailcat' : 'tailcat') : 'wss',
      endpoint: entry.host ? `wss://${entry.host}:${entry.port}/ws` : `tailcat (port ${entry.port})`,
      tailcat: hasTailcat,
      fingerprint: entry.fingerprint ? `${entry.fingerprint.slice(0, 23)}…` : null,
      credentialStorage: entry.credentialStorage ?? 'file',
      pairedAt: entry.pairedAt ?? null,
    });
  }
  return { defaultHost: config.defaultHost, hosts };
}

export async function saveRemoteHost(name, { host, hosts, tcAddress, port, fingerprint, token, setDefault = false }, env = process.env) {
  const hostId = validateHostName(name);
  const normFp = normalizeFingerprint(fingerprint);
  if (!normFp) usage('Invalid SHA-256 certificate fingerprint.');

  const credentialStorage = await storeToken(hostId, token, env);
  const config = readConfig(env);
  const existing = config.hosts[hostId];
  const uniqueHosts = [...new Set([host, ...(hosts ?? [])].filter(Boolean))];
  const resolvedTc = tcAddress !== undefined ? (tcAddress || null) : (existing?.tcAddress ?? null);
  config.hosts[hostId] = {
    host: uniqueHosts[0] ?? null,
    hosts: uniqueHosts,
    ...(resolvedTc ? { tcAddress: resolvedTc } : {}),
    port,
    fingerprint: normFp,
    credentialStorage,
    pairedAt: new Date().toISOString(),
  };
  if (setDefault) config.defaultHost = hostId;
  writeConfig(config, env);

  return {
    id: hostId,
    host: uniqueHosts[0] ?? null,
    hosts: uniqueHosts,
    port,
    endpoint: uniqueHosts[0] ? `wss://${uniqueHosts[0]}:${port}/ws` : `tailcat (port ${port})`,
    tailcat: Boolean(resolvedTc),
    fingerprint: normFp,
    credentialStorage,
    default: config.defaultHost === hostId,
  };
}

export function setDefaultHost(name, env = process.env) {
  const target = String(name ?? '').trim();
  if (!target) usage('Host name is required.');
  const config = readConfig(env);
  if (target !== 'local' && !Object.hasOwn(config.hosts, target)) {
    throw new CliError('operation_failed', `Unknown host "${target}". Run \`intent host list\` to see configured hosts.`, 1);
  }
  config.defaultHost = target;
  writeConfig(config, env);
  return { defaultHost: target };
}

export async function removeRemoteHost(name, env = process.env) {
  const hostId = validateHostName(name);
  const config = readConfig(env);
  if (!Object.hasOwn(config.hosts, hostId)) {
    throw new CliError('operation_failed', `Host "${hostId}" is not configured.`, 1);
  }
  const storage = config.hosts[hostId].credentialStorage ?? 'file';
  delete config.hosts[hostId];
  let resetDefaultToLocal = false;
  if (config.defaultHost === hostId) {
    config.defaultHost = 'local';
    resetDefaultToLocal = true;
  }
  writeConfig(config, env);
  await deleteToken(hostId, storage, env);
  return { removed: hostId, defaultHost: config.defaultHost, resetDefaultToLocal };
}

export async function resolveHostProfile(hostId, env = process.env) {
  if (hostId === 'local') return { id: 'local', type: 'local' };
  const config = readConfig(env);
  const entry = config.hosts[hostId];
  if (!entry) {
    throw new CliError('operation_failed', `Unknown host "${hostId}". Pair it first with \`intent host pair ${hostId}\`.`, 1);
  }
  const token = await loadToken(hostId, entry.credentialStorage ?? 'file', env);
  if (!token) {
    throw new CliError('auth_failed', `No stored credential found for host "${hostId}". Re-pair with \`intent host pair ${hostId}\`.`, 3);
  }
  const candidates = [...new Set([entry.host, ...(entry.hosts ?? [])].filter(Boolean))];
  return {
    id: hostId,
    type: 'remote',
    host: entry.host ?? null,
    hosts: candidates,
    tcAddress: entry.tcAddress ?? null,
    port: entry.port,
    fingerprint: entry.fingerprint,
    token,
  };
}
