import { createConnection } from 'node:net';
import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { CliError } from './errors.mjs';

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
    return new CliError('unavailable', 'The local Intent daemon is still starting up. Retry shortly.', 4, {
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
  #socket = null;
  #buffer = '';
  #nextId = 1;
  #pending = new Map();
  #connecting = null;

  constructor({ socketPath = resolveSocketPath() } = {}) {
    this.#socketPath = socketPath;
  }

  get socketPath() {
    return this.#socketPath;
  }

  async #connect(timeoutMs) {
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
        this.#attachListeners(socket);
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

  #attachListeners(socket) {
    socket.setEncoding('utf8');

    socket.on('data', chunk => {
      this.#buffer += chunk;
      let newlineIndex;
      while ((newlineIndex = this.#buffer.indexOf('\n')) !== -1) {
        const line = this.#buffer.slice(0, newlineIndex).trim();
        this.#buffer = this.#buffer.slice(newlineIndex + 1);
        if (!line) continue;
        this.#handleLine(line);
      }
    });

    const failAll = error => {
      if (this.#socket === socket) {
        this.#socket = null;
        this.#buffer = '';
      }
      const pending = [...this.#pending.values()];
      this.#pending.clear();
      for (const entry of pending) {
        clearTimeout(entry.timer);
        entry.reject(error);
      }
    };

    socket.on('error', error => {
      failAll(mapSocketError(error, this.#socketPath));
    });

    socket.on('close', () => {
      failAll(new CliError('unavailable', 'The local Intent daemon closed the connection.', 4, {
        socketPath: this.#socketPath,
      }));
    });
  }

  #handleLine(line) {
    let message;
    try {
      message = JSON.parse(line);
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
    if (process.platform === 'win32') {
      return this.#rpcViaSubprocess(method, params, timeoutMs);
    }
    const socket = await this.#connect(timeoutMs);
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
    this.#socket = null;
    this.#buffer = '';
    for (const entry of this.#pending.values()) {
      clearTimeout(entry.timer);
    }
    this.#pending.clear();
    if (socket && !socket.destroyed) {
      socket.destroy();
    }
  }
}
