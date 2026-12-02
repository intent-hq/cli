import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { CliError } from './errors.mjs';
import { normalizeFingerprint } from './hosts.mjs';

const WS_MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME_BYTES = 40 * 1024 * 1024;

function computeCertFingerprint(derBuffer) {
  const hex = createHash('sha256').update(derBuffer).digest('hex').toUpperCase();
  return hex.match(/.{2}/g).join(':');
}

function fingerprintsMatch(expected, actual) {
  const a = Buffer.from(normalizeFingerprint(expected) ?? '', 'utf8');
  const b = Buffer.from(normalizeFingerprint(actual) ?? '', 'utf8');
  if (a.length === 0 || a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function encodeClientFrame(opcode, payloadBuffer) {
  const len = payloadBuffer.length;
  let headerLen = 2;
  if (len >= 126 && len <= 0xffff) headerLen += 2;
  else if (len > 0xffff) headerLen += 8;

  const maskKey = randomBytes(4);
  const frame = Buffer.allocUnsafe(headerLen + 4 + len);
  frame[0] = 0x80 | (opcode & 0x0f);

  let offset = 2;
  if (len < 126) {
    frame[1] = 0x80 | len;
  } else if (len <= 0xffff) {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(len, 2);
    offset = 4;
  } else {
    frame[1] = 0x80 | 127;
    frame.writeBigUInt64BE(BigInt(len), 2);
    offset = 10;
  }

  maskKey.copy(frame, offset);
  offset += 4;
  for (let i = 0; i < len; i++) {
    frame[offset + i] = payloadBuffer[i] ^ maskKey[i & 3];
  }
  return frame;
}

function mapTlsOrNetworkError(error, hostLabel, address, port) {
  const code = error?.code;
  const endpoint = `wss://${address}:${port}/ws`;
  const causeMap = {
    ECONNREFUSED: 'Connection refused',
    ETIMEDOUT: 'Connection timed out',
    EHOSTUNREACH: 'Host unreachable',
    ENETUNREACH: 'Network unreachable',
    ENOTFOUND: 'Host not found',
    ECONNRESET: 'Connection reset',
  };
  const cause = causeMap[code] ?? error?.message;
  return new CliError(
    'unavailable',
    `Could not reach remote host "${hostLabel}" at ${endpoint}.`,
    4,
    { host: hostLabel, endpoint, ...(cause ? { cause } : {}) },
  );
}

export class PinnedWebSocket {
  #socket;
  #buffer = Buffer.alloc(0);
  #fragmentChunks = [];
  #fragmentOpcode = null;
  #closed = false;
  #onMessage;
  #onClose;

  constructor(socket, initialData, { onMessage, onClose }) {
    this.#socket = socket;
    this.#onMessage = onMessage;
    this.#onClose = onClose;

    socket.on('data', chunk => this.#onData(chunk));
    socket.on('error', err => this.#finish(err));
    socket.on('close', () => this.#finish(null));

    if (initialData?.length) {
      this.#onData(initialData);
    }
  }

  get destroyed() {
    return this.#closed || this.#socket.destroyed;
  }

  sendText(text) {
    if (this.destroyed) throw new Error('WebSocket is closed');
    const payload = Buffer.from(text, 'utf8');
    const frame = encodeClientFrame(0x1, payload);
    return new Promise((resolveWrite, rejectWrite) => {
      this.#socket.write(frame, err => (err ? rejectWrite(err) : resolveWrite()));
    });
  }

  close(code = 1000) {
    if (this.#closed) return;
    this.#closed = true;
    try {
      if (!this.#socket.destroyed && this.#socket.writable) {
        const buf = Buffer.allocUnsafe(2);
        buf.writeUInt16BE(code, 0);
        this.#socket.write(encodeClientFrame(0x8, buf));
      }
    } catch {
      // Ignore write failures during teardown.
    }
    this.#socket.destroy();
  }

  #finish(error, closeCode = null, closeReason = '') {
    if (this.#closed) return;
    this.#closed = true;
    this.#socket.destroy();
    this.#onClose?.({ error, closeCode, closeReason });
  }

  #onData(chunk) {
    if (this.#closed) return;
    this.#buffer = this.#buffer.length ? Buffer.concat([this.#buffer, chunk]) : chunk;

    while (this.#buffer.length >= 2) {
      const b0 = this.#buffer[0];
      const b1 = this.#buffer[1];
      const fin = Boolean(b0 & 0x80);
      const opcode = b0 & 0x0f;
      const masked = Boolean(b1 & 0x80);
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.#buffer.length < 4) return;
        payloadLen = this.#buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.#buffer.length < 10) return;
        const bigLen = this.#buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(MAX_FRAME_BYTES)) {
          this.#finish(new Error('WebSocket frame exceeded maximum size'));
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > MAX_FRAME_BYTES) {
        this.#finish(new Error('WebSocket frame exceeded maximum size'));
        return;
      }

      const maskLen = masked ? 4 : 0;
      const totalLen = offset + maskLen + payloadLen;
      if (this.#buffer.length < totalLen) return;

      let payload = this.#buffer.subarray(offset + maskLen, totalLen);
      if (masked) {
        const maskKey = this.#buffer.subarray(offset, offset + 4);
        const unmasked = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i++) {
          unmasked[i] = payload[i] ^ maskKey[i & 3];
        }
        payload = unmasked;
      } else {
        payload = Buffer.from(payload);
      }

      this.#buffer = this.#buffer.subarray(totalLen);

      if (opcode === 0x9) {
        // Ping -> reply with Pong immediately to satisfy daemon heartbeat.
        try {
          if (!this.#socket.destroyed && this.#socket.writable) {
            this.#socket.write(encodeClientFrame(0xa, payload));
          }
        } catch {
          // Ignore write failures; close event handles teardown.
        }
        continue;
      }
      if (opcode === 0xa) {
        // Pong
        continue;
      }
      if (opcode === 0x8) {
        const closeCode = payload.length >= 2 ? payload.readUInt16BE(0) : null;
        const closeReason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
        this.#finish(null, closeCode, closeReason);
        return;
      }

      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          if (opcode === 0x1) this.#onMessage?.(payload.toString('utf8'));
        } else {
          this.#fragmentOpcode = opcode;
          this.#fragmentChunks = [payload];
        }
      } else if (opcode === 0x0) {
        if (this.#fragmentOpcode === null) continue;
        this.#fragmentChunks.push(payload);
        if (fin) {
          const combined = Buffer.concat(this.#fragmentChunks);
          const kind = this.#fragmentOpcode;
          this.#fragmentChunks = [];
          this.#fragmentOpcode = null;
          if (kind === 0x1) this.#onMessage?.(combined.toString('utf8'));
        }
      }
    }
  }
}

export function connectPinnedWss({
  hostId,
  address,
  port,
  fingerprint,
  token,
  timeoutMs = 10000,
  onMessage,
  onClose,
}) {
  return new Promise((resolveWs, rejectWs) => {
    let settled = false;
    const hostHeader = isIP(address) === 6 ? `[${address}]:${port}` : `${address}:${port}`;
    const wsKey = randomBytes(16).toString('base64');
    const expectedAccept = createHash('sha1').update(`${wsKey}${WS_MAGIC}`).digest('base64');

    const socket = tlsConnect({
      host: address,
      port,
      servername: isIP(address) ? undefined : address,
      // Self-signed daemon cert is authenticated strictly by pinned SHA-256 DER fingerprint below
      // before any HTTP headers or bearer token are sent on the wire.
      rejectUnauthorized: false,
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      rejectWs(mapTlsOrNetworkError({ code: 'ETIMEDOUT' }, hostId, address, port));
    }, timeoutMs);
    timer.unref?.();

    const fail = err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      rejectWs(err);
    };

    socket.once('error', err => fail(mapTlsOrNetworkError(err, hostId, address, port)));

    socket.once('secureConnect', () => {
      const peerCert = socket.getPeerCertificate(true);
      if (!peerCert?.raw) {
        fail(new CliError('cert_mismatch', `Remote host "${hostId}" did not present a TLS certificate.`, 3, {
          host: hostId,
          endpoint: `wss://${address}:${port}/ws`,
        }));
        return;
      }

      const actualFp = computeCertFingerprint(peerCert.raw);
      if (!fingerprintsMatch(fingerprint, actualFp)) {
        fail(new CliError(
          'cert_mismatch',
          `TLS certificate fingerprint mismatch for host "${hostId}". Connection aborted before sending credentials.`,
          3,
          {
            host: hostId,
            endpoint: `wss://${address}:${port}/ws`,
            expectedFingerprint: normalizeFingerprint(fingerprint),
            receivedFingerprint: actualFp,
          },
        ));
        return;
      }

      const upgradeReq = [
        'GET /ws HTTP/1.1',
        `Host: ${hostHeader}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${wsKey}`,
        'Sec-WebSocket-Version: 13',
        `Authorization: Bearer ${token}`,
        '',
        '',
      ].join('\r\n');

      let headerBuf = Buffer.alloc(0);

      const onUpgradeData = chunk => {
        headerBuf = headerBuf.length ? Buffer.concat([headerBuf, chunk]) : chunk;
        const headerEnd = headerBuf.indexOf('\r\n\r\n');
        if (headerEnd === -1) {
          if (headerBuf.length > 16384) {
            fail(new CliError('unavailable', `Malformed HTTP upgrade response from "${hostId}".`, 4));
          }
          return;
        }

        socket.off('data', onUpgradeData);
        const rawHeaders = headerBuf.subarray(0, headerEnd).toString('utf8');
        const leftover = headerBuf.subarray(headerEnd + 4);
        const lines = rawHeaders.split('\r\n');
        const statusLine = lines[0] ?? '';
        const statusMatch = /^HTTP\/1\.1\s+(\d{3})\b/.exec(statusLine);
        const statusCode = statusMatch ? Number(statusMatch[1]) : 0;

        if (statusCode === 401) {
          fail(new CliError(
            'auth_failed',
            `Authentication rejected by remote host "${hostId}". Re-pair with \`intent host pair ${hostId}\`.`,
            3,
            { host: hostId, httpStatus: 401 },
          ));
          return;
        }
        if (statusCode === 403) {
          fail(new CliError(
            'permission_denied',
            `Remote WebSocket API is disabled or refused access on host "${hostId}".`,
            3,
            { host: hostId, httpStatus: 403 },
          ));
          return;
        }
        if (statusCode === 503) {
          fail(new CliError(
            'unavailable',
            `Remote daemon "${hostId}" is still starting up. Retry shortly.`,
            4,
            { host: hostId, httpStatus: 503 },
          ));
          return;
        }
        if (statusCode !== 101) {
          fail(new CliError(
            'unavailable',
            `Unexpected HTTP ${statusCode || 'response'} while connecting to "${hostId}".`,
            4,
            { host: hostId, httpStatus: statusCode || null },
          ));
          return;
        }

        const headers = new Map();
        for (const line of lines.slice(1)) {
          const colon = line.indexOf(':');
          if (colon === -1) continue;
          headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
        }
        if (headers.get('sec-websocket-accept') !== expectedAccept) {
          fail(new CliError('unavailable', `Invalid WebSocket handshake response from "${hostId}".`, 4));
          return;
        }

        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.removeAllListeners('error');
        resolveWs(new PinnedWebSocket(socket, leftover, { onMessage, onClose }));
      };

      socket.on('data', onUpgradeData);
      socket.once('close', () => {
        if (!settled) {
          fail(new CliError('unavailable', `Remote host "${hostId}" closed the connection during handshake.`, 4));
        }
      });
      socket.write(upgradeReq, 'utf8');
    });
  });
}
