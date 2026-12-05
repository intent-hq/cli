import { createConnection } from 'node:net';
import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { CliError } from './errors.mjs';
import { createTailcatTunnel, ensureTailcatBinary } from './tailcat.mjs';
import { connectPinnedWss } from './ws-client.mjs';

const invoke = promisify(execFile);

export function resolveDataDir(env = process.env, platform = process.platform) {
  if (env.INTENTD_DATA_DIR) return resolve(env.INTENTD_DATA_DIR);
  const home = homedir();
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'intentd');
  if (platform === 'win32') return join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'intentd');
  return join(env.XDG_DATA_HOME || join(home, '.local', 'share'), 'intentd');
}

export function resolveSocketPath(env = process.env, platform = process.platform) {
  if (env.INTENTD_SOCKET) return resolve(env.INTENTD_SOCKET);
  return join(resolveDataDir(env, platform), 'intentd.sock');
}

function mapRpcError(fault) {
  if (fault?.code === -32003) {
    return new CliError('permission_denied', fault.message ?? 'The daemon denied this operation.', 3);
  }
  if (fault?.data?.code === 'daemon-not-ready') {
    return new CliError('unavailable', 'The Intent daemon is still starting up. Retry shortly.', 4, {
      cause: 'daemon-not-ready',
    });
  }
  return new CliError('operation_failed', fault?.message ?? 'The daemon rejected the request.', 1,
    fault?.data ? { daemonCode: fault.data.code } : undefined);
}

function mapSocketError(error, socketPath) {
  const code = error?.code;
  const causeMap = {
    ENOENT: 'No such file or directory',
    ECONNREFUSED: 'Connection refused',
    EACCES: 'Permission denied',
    EPERM: 'Operation not permitted',
    ETIMEDOUT: 'Connection timed out',
  };
  const cause = causeMap[code] ?? error?.message;
  const hint = code === 'ENOENT' || code === 'ECONNREFUSED'
    ? `Could not reach the local Intent daemon at ${socketPath}. Check that intentd is running.`
    : `Could not connect to the local Intent daemon at ${socketPath}.`;
  return new CliError('unavailable', hint, 4, cause ? { cause, socketPath } : { socketPath });
}

export class DaemonClient {
  #socketPath;
  #remote;
  #socket = null;
  #ws = null;
  #tunnel = null;
  #connectedAddress = null;
  #connectedVia = null;
  #buffer = '';
  #nextId = 1;
  #pending = new Map();
  #connecting = null;

  constructor({ socketPath = resolveSocketPath(), remote = null } = {}) {
    this.#socketPath = socketPath;
    this.#remote = remote;
  }

  get socketPath() {
    return this.#socketPath;
  }

  get isRemote() {
    return Boolean(this.#remote);
  }

  get hostId() {
    return this.#remote?.id ?? 'local';
  }

  get connectedAddress() {
    return this.#connectedAddress ?? this.#remote?.host ?? null;
  }

  get connectedVia() {
    return this.#connectedVia;
  }

  async #connectUds(timeoutMs) {
    if (this.#socket && !this.#socket.destroyed && this.#socket.writable) {
      return this.#socket;
    }
    if (this.#connecting) return this.#connecting;

    this.#connecting = new Promise((resolveSocket, rejectSocket) => {
      const socket = createConnection({ path: this.#socketPath });
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.destroy();
        rejectSocket(mapSocketError({ code: 'ETIMEDOUT' }, this.#socketPath));
      }, timeoutMs);
      timer.unref?.();

      socket.once('connect', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.#socket = socket;
        this.#buffer = '';
        this.#attachUdsListeners(socket);
        resolveSocket(socket);
      });

      socket.once('error', error => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        rejectSocket(mapSocketError(error, this.#socketPath));
      });
    }).finally(() => {
      this.#connecting = null;
    });

    return this.#connecting;
  }

  async #connectRemote(timeoutMs) {
    if (this.#ws && !this.#ws.destroyed) {
      return this.#ws;
    }
    if (this.#connecting) return this.#connecting;

    const remote = this.#remote;
    const candidates = [...new Set([remote.host, ...(remote.hosts ?? [])].filter(Boolean))];
    const totalAttempts = candidates.length + (remote.tcAddress ? 1 : 0);
    const perHostTimeout = Math.max(2500, Math.min(timeoutMs, Math.ceil(timeoutMs / Math.max(1, totalAttempts))));

    const makeOnClose = (wsRef, tunnelRef = null) => ({ error, closeCode, closeReason }) => {
      if (this.#ws === wsRef) this.#ws = null;
      if (tunnelRef) {
        if (this.#tunnel === tunnelRef) this.#tunnel = null;
        tunnelRef.close();
      }
      let cliErr;
      if (closeCode === 1008) {
        cliErr = new CliError(
          'auth_failed',
          `Credential was revoked by remote host "${remote.id}". Re-pair with \`intent host pair ${remote.id}\`.`,
          3,
          { host: remote.id, closeCode, ...(closeReason ? { closeReason } : {}) },
        );
      } else {
        cliErr = new CliError(
          'unavailable',
          `Remote host "${remote.id}" closed the connection.`,
          4,
          {
            host: remote.id,
            ...(closeCode != null ? { closeCode } : {}),
            ...(error?.message ? { cause: error.message } : {}),
          },
        );
      }
      this.#failAllPending(cliErr);
    };

    this.#connecting = (async () => {
      let lastError = null;
      for (const address of candidates) {
        try {
          let ws;
          ws = await connectPinnedWss({
            hostId: remote.id,
            address,
            port: remote.port,
            fingerprint: remote.fingerprint,
            token: remote.token,
            timeoutMs: perHostTimeout,
            onMessage: text => this.#handleFrameText(text),
            onClose: info => makeOnClose(ws)(info),
          });
          this.#ws = ws;
          this.#connectedAddress = address;
          this.#connectedVia = 'direct';
          return ws;
        } catch (error) {
          lastError = error;
          // Stop immediately on certificate or authentication failures; never probe other IPs.
          if (error instanceof CliError && error.exitCode === 3) {
            throw error;
          }
        }
      }

      if (remote.tcAddress) {
        let tunnel = null;
        try {
          const binaryPath = await ensureTailcatBinary();
          tunnel = await createTailcatTunnel({
            tcAddress: remote.tcAddress,
            remotePort: remote.port,
            binaryPath,
          });
          let ws;
          ws = await connectPinnedWss({
            hostId: remote.id,
            address: '127.0.0.1',
            port: tunnel.localPort,
            fingerprint: remote.fingerprint,
            token: remote.token,
            timeoutMs: Math.max(perHostTimeout, 6000),
            onMessage: text => this.#handleFrameText(text),
            onClose: info => makeOnClose(ws, tunnel)(info),
          });
          this.#tunnel = tunnel;
          this.#ws = ws;
          this.#connectedVia = 'tailcat';
          return ws;
        } catch (error) {
          tunnel?.close();
          if (error instanceof CliError && error.exitCode === 3) {
            throw error;
          }
          lastError = error;
        }
      }

      throw lastError ?? new CliError('unavailable', `Could not reach remote host "${remote.id}".`, 4);
    })().finally(() => {
      this.#connecting = null;
    });

    return this.#connecting;
  }

  #failAllPending(error) {
    const pending = [...this.#pending.values()];
    this.#pending.clear();
    for (const entry of pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
  }

  #attachUdsListeners(socket) {
    socket.setEncoding('utf8');

    socket.on('data', chunk => {
      this.#buffer += chunk;
      let newlineIndex;
      while ((newlineIndex = this.#buffer.indexOf('\n')) !== -1) {
        const line = this.#buffer.slice(0, newlineIndex).trim();
        this.#buffer = this.#buffer.slice(newlineIndex + 1);
        if (!line) continue;
        this.#handleFrameText(line);
      }
    });

    socket.on('error', error => {
      if (this.#socket === socket) {
        this.#socket = null;
        this.#buffer = '';
      }
      this.#failAllPending(mapSocketError(error, this.#socketPath));
    });

    socket.on('close', () => {
      if (this.#socket === socket) {
        this.#socket = null;
        this.#buffer = '';
      }
      this.#failAllPending(new CliError('unavailable', 'The local Intent daemon closed the connection.', 4, {
        socketPath: this.#socketPath,
      }));
    });
  }

  #handleFrameText(text) {
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    if (message == null || typeof message !== 'object' || !Object.hasOwn(message, 'id')) {
      return;
    }
    const entry = this.#pending.get(message.id);
    if (!entry) return;
    this.#pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) {
      entry.reject(mapRpcError(message.error));
    } else {
      entry.resolve(message.result);
    }
  }

  async rpc(method, params = {}, timeoutMs = 15000) {
    if (this.#remote) {
      const ws = await this.#connectRemote(timeoutMs);
      const id = this.#nextId++;
      const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params });

      return new Promise((resolveCall, rejectCall) => {
        const timer = setTimeout(() => {
          if (!this.#pending.delete(id)) return;
          this.close();
          rejectCall(new CliError('unavailable', `Timed out waiting for remote host "${this.#remote.id}" to reply to ${method}.`, 4, {
            host: this.#remote.id,
            cause: 'Connection timed out',
          }));
        }, timeoutMs);
        timer.unref?.();

        this.#pending.set(id, { resolve: resolveCall, reject: rejectCall, timer });
        ws.sendText(payload).catch(error => {
          const entry = this.#pending.get(id);
          if (!entry) return;
          this.#pending.delete(id);
          clearTimeout(entry.timer);
          this.close();
          rejectCall(new CliError('unavailable', `Lost connection to remote host "${this.#remote.id}".`, 4, {
            host: this.#remote.id,
            cause: error?.message,
          }));
        });
      });
    }

    if (process.platform === 'win32') {
      return this.#rpcViaSubprocess(method, params, timeoutMs);
    }
    const socket = await this.#connectUds(timeoutMs);
    const id = this.#nextId++;
    const payload = `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`;

    return new Promise((resolveCall, rejectCall) => {
      const timer = setTimeout(() => {
        if (!this.#pending.delete(id)) return;
        this.close();
        rejectCall(new CliError('unavailable', `Timed out waiting for daemon reply to ${method}.`, 4, {
          cause: 'Connection timed out',
          socketPath: this.#socketPath,
        }));
      }, timeoutMs);
      timer.unref?.();

      this.#pending.set(id, { resolve: resolveCall, reject: rejectCall, timer });

      socket.write(payload, 'utf8', error => {
        if (!error) return;
        const entry = this.#pending.get(id);
        if (!entry) return;
        this.#pending.delete(id);
        clearTimeout(entry.timer);
        this.close();
        rejectCall(mapSocketError(error, this.#socketPath));
      });
    });
  }

  async #rpcViaSubprocess(method, params, timeoutMs) {
    try {
      const { stdout } = await invoke('intentd', ['call', method, '--params', JSON.stringify(params)], {
        timeout: timeoutMs,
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
        // Transport failures do not return a JSON-RPC error body.
      }
      if (fault) throw mapRpcError(fault);
      throw mapSocketError(error, this.#socketPath);
    }
  }

  close() {
    const socket = this.#socket;
    const ws = this.#ws;
    const tunnel = this.#tunnel;
    this.#socket = null;
    this.#ws = null;
    this.#tunnel = null;
    this.#buffer = '';
    for (const entry of this.#pending.values()) {
      clearTimeout(entry.timer);
    }
    this.#pending.clear();
    if (socket && !socket.destroyed) {
      socket.destroy();
    }
    if (ws && !ws.destroyed) {
      ws.close(1000);
    }
    tunnel?.close();
  }
}
