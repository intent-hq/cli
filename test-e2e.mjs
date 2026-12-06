#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer as createHttpsServer } from 'node:https';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { DaemonClient } from './transport.mjs';
import { runNewWorkspaceWizard } from './prompt.mjs';
import { ensureTailcatBinary, findExistingTailcat } from './tailcat.mjs';

const runExec = promisify(execFile);
const CLI_PATH = fileURLToPath(new URL('./intent.mjs', import.meta.url));

async function runCli(args, { env = {}, cwd, stdin } = {}) {
  return new Promise(resolve => {
    const child = execFile(process.execPath, [CLI_PATH, ...args], {
      cwd,
      env: { ...process.env, ...env },
      maxBuffer: 8 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      resolve({
        exitCode: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
        stdout,
        stderr,
      });
    });
    if (stdin !== undefined) {
      child.stdin.write(stdin);
      child.stdin.end();
    }
  });
}

function startMockDaemon(socketPath, handler) {
  const calls = [];
  const server = createServer(socket => {
    socket.setEncoding('utf8');
    let buffer = '';
    socket.on('data', chunk => {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        const req = JSON.parse(line);
        calls.push({ method: req.method, params: req.params });
        Promise.resolve(handler(req, socket)).then(reply => {
          if (reply === null) {
            socket.destroy();
            return;
          }
          if (reply?.notifyBefore) {
            for (const note of reply.notifyBefore) {
              socket.write(`${JSON.stringify(note)}\n`);
            }
          }
          const frame = reply?.error
            ? { jsonrpc: '2.0', id: req.id, error: reply.error }
            : { jsonrpc: '2.0', id: req.id, result: reply?.result ?? reply };
          socket.write(`${JSON.stringify(frame)}\n`);
        });
      }
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => resolve({
      calls,
      close: () => new Promise(done => server.close(() => done())),
    }));
  });
}

function startMockWssDaemon({ key, cert, validToken, onRpc }) {
  const WS_MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
  let upgradeAttempts = 0;
  let lastOrigin = null;
  let pongReceived = false;
  let revokeNext = false;

  function encodeServerFrame(opcode, payloadBuf, fin = true) {
    const len = payloadBuf.length;
    let header;
    if (len < 126) {
      header = Buffer.from([(fin ? 0x80 : 0) | opcode, len]);
    } else if (len <= 0xffff) {
      header = Buffer.allocUnsafe(4);
      header[0] = (fin ? 0x80 : 0) | opcode;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.allocUnsafe(10);
      header[0] = (fin ? 0x80 : 0) | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    return Buffer.concat([header, payloadBuf]);
  }

  const server = createHttpsServer({ key, cert });
  server.on('upgrade', (req, socket) => {
    upgradeAttempts++;
    lastOrigin = req.headers.origin ?? null;
    if (req.url !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }
    if (req.headers.authorization !== `Bearer ${validToken}`) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}${WS_MAGIC}`).digest('base64');
    socket.write([
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '',
      '',
    ].join('\r\n'));

    // Send an immediate PING to verify client PONG heartbeat handling.
    socket.write(encodeServerFrame(0x9, Buffer.from('hb')));

    let buf = Buffer.alloc(0);
    socket.on('data', chunk => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        const masked = Boolean(buf[1] & 0x80);
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          off = 10;
        }
        const total = off + (masked ? 4 : 0) + len;
        if (buf.length < total) return;
        let payload = buf.subarray(off + (masked ? 4 : 0), total);
        if (masked) {
          const mask = buf.subarray(off, off + 4);
          const out = Buffer.allocUnsafe(len);
          for (let i = 0; i < len; i++) out[i] = payload[i] ^ mask[i & 3];
          payload = out;
        }
        buf = buf.subarray(total);

        if (opcode === 0xa) {
          if (payload.toString('utf8') === 'hb') pongReceived = true;
          continue;
        }
        if (opcode === 0x8) {
          socket.destroy();
          return;
        }
        if (opcode === 0x1) {
          if (revokeNext) {
            revokeNext = false;
            const closePayload = Buffer.allocUnsafe(2);
            closePayload.writeUInt16BE(1008, 0);
            socket.write(encodeServerFrame(0x8, closePayload));
            socket.destroy();
            return;
          }
          const rpcReq = JSON.parse(payload.toString('utf8'));
          Promise.resolve(onRpc(rpcReq)).then(reply => {
            const jsonStr = JSON.stringify(
              reply?.error
                ? { jsonrpc: '2.0', id: rpcReq.id, error: reply.error }
                : { jsonrpc: '2.0', id: rpcReq.id, result: reply?.result ?? reply },
            );
            const fullBuf = Buffer.from(jsonStr, 'utf8');
            // Split response into two WebSocket fragments to verify reassembly.
            const mid = Math.max(1, Math.floor(fullBuf.length / 2));
            socket.write(encodeServerFrame(0x1, fullBuf.subarray(0, mid), false));
            socket.write(encodeServerFrame(0x0, fullBuf.subarray(mid), true));
          });
        }
      }
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        port,
        getStats: () => ({ upgradeAttempts, lastOrigin, pongReceived }),
        resetStats: () => { upgradeAttempts = 0; },
        setRevokeNext: v => { revokeNext = v; },
        close: () => new Promise(done => server.close(() => done())),
      });
    });
  });
}

const tempRoot = mkdtempSync(join(tmpdir(), 'intent-cli-e2e-'));
const configDir = join(tempRoot, 'config');
const socketPath = join(tempRoot, 'intentd.sock');
const worktreeA = join(tempRoot, 'worktrees', 'ws-alpha');
const worktreeANested = join(worktreeA, 'packages', 'sub');
const worktreeB = join(tempRoot, 'worktrees', 'ws-alpha-2');
mkdirSync(worktreeANested, { recursive: true });
mkdirSync(worktreeB, { recursive: true });

let pollCount = 0;
let sendFailNext = false;
let waitScenario = 'normal';

const state = {
  workspaces: [
    {
      id: 'ws-alpha',
      title: 'Alpha\u001b[31m Service',
      repositoryName: 'billing',
      branch: 'feat/alpha',
      status: 'Active',
      displayStatus: 'in_progress',
      activity: 'agent_running',
      attention: 'review_required',
      archived: false,
      statusMessage: 'Waiting on review',
      worktreePath: worktreeA,
      repositoryPath: worktreeA,
      createdAt: '2026-11-30T10:00:00Z',
      taskStats: { total: 2, completed: 1, inProgress: 1 },
      tokenUsage: { totals: { inputTokens: 1200, outputTokens: 450, cacheReadTokens: 8000 } },
      activePullRequest: { number: 42, status: 'Open', url: 'https://github.com/intent-hq/intent/pull/42' },
    },
    {
      id: 'ws-alpha-2',
      title: 'Beta Archive',
      repositoryName: 'docs',
      branch: 'main',
      status: 'Archived',
      displayStatus: 'archived',
      activity: 'idle',
      attention: 'none',
      archived: true,
      statusMessage: null,
      worktreePath: worktreeB,
      repositoryPath: worktreeB,
      createdAt: '2026-11-29T10:00:00Z',
    },
  ],
  agents: {
    'ag-1': {
      id: 'ag-1',
      workspaceId: 'ws-alpha',
      name: 'Developer',
      status: 'idle',
      turnInFlight: false,
      provider: 'codex',
      model: 'gpt-6.2-sol',
      specialistId: 'developer',
      lastMessageId: 'msg-old',
      lastAgentResponse: 'Old reply',
      metadata: { pendingQuestionsMessageId: '' },
    },
    'ag-blocked': {
      id: 'ag-blocked',
      workspaceId: 'ws-alpha',
      name: 'Reviewer',
      status: 'idle',
      turnInFlight: false,
      provider: 'claude',
      model: 'claude-sonnet',
      specialistId: 'reviewer',
      lastMessageId: 'msg-q',
      metadata: {
        attentionRequestReason: 'Need schema approval',
        pendingQuestionsMessageId: 'msg-q1',
        pendingProposals: [{ id: 'prop-1' }],
        completionReport: 'Blocked awaiting schema confirmation.',
      },
    },
  },
  notes: {
    spec: { id: 'spec', title: 'Spec', content: '# Alpha Spec\nInitial text' },
  },
  tasks: [
    { id: 'task-1', title: 'Ship transport', status: 'in_progress', specLinked: true },
    { id: 'task-2', title: 'Write E2E tests', status: 'complete', specLinked: true },
  ],
  scripts: [
    { id: 'scr-1', name: 'dev-server', mode: 'service', runtime: { status: 'running', detectedUrl: 'http://127.0.0.1:5173' } },
  ],
};

const daemon = await startMockDaemon(socketPath, req => {
  const { method, params } = req;

  if (method === 'workspace.list') {
    const start = params.nextToken ? Number(params.nextToken) : 0;
    const pool = params.includeArchived === false
      ? state.workspaces.filter(w => !w.archived)
      : state.workspaces;
    const limit = params.limit ?? 100;
    const slice = pool.slice(start, start + limit);
    const nextToken = start + limit < pool.length ? String(start + limit) : null;
    return {
      notifyBefore: [
        { jsonrpc: '2.0', method: 'workspace:heartbeat', params: { ok: true } },
        { jsonrpc: '2.0', id: 999999, result: { wrongId: true } },
      ],
      result: { workspaces: slice, nextToken },
    };
  }

  if (method === 'workspace.get') {
    const ws = state.workspaces.find(w => w.id === params.workspaceId);
    if (!ws) return { error: { code: -32602, message: 'workspace not found', data: { code: 'not-found' } } };
    return { workspace: ws };
  }

  if (method === 'workspace.create') {
    const ws = {
      id: 'ws-created',
      title: params.title ?? 'New workspace',
      repositoryName: 'billing',
      branch: params.branch ?? 'main',
      status: 'Active',
      displayStatus: 'idle',
      attention: 'none',
      archived: false,
      worktreePath: params.repositoryPath,
    };
    return {
      workspace: ws,
      ...(params.initialAgent ? { initialAgent: { id: 'ag-init', name: 'Initial', status: 'active', turnInFlight: true } } : {}),
    };
  }

  if (method === 'workspace.archive') {
    const ws = state.workspaces.find(w => w.id === params.workspaceId);
    return { workspace: { ...ws, archived: true, status: 'Archived', displayStatus: 'archived' } };
  }

  if (method === 'agent.list') {
    return {
      agents: Object.values(state.agents).filter(a => a.workspaceId === params.workspaceId),
      nextToken: null,
    };
  }

  if (method === 'agent.listActive') {
    return {
      streams: [{ agentId: 'ag-1', workspaceId: 'ws-alpha', startTime: Date.parse('2026-12-01T05:00:00Z') }],
    };
  }

  if (method === 'agent.create') {
    const id = 'ag-new';
    state.agents[id] = {
      id,
      workspaceId: params.workspaceId,
      name: params.name ?? 'Agent',
      status: 'pending',
      turnInFlight: false,
      provider: params.provider ?? 'codex',
      model: params.model ?? 'gpt-6.2-sol',
      specialistId: params.specialistId ?? null,
      lastMessageId: null,
      metadata: {},
    };
    return { agent: state.agents[id] };
  }

  if (method === 'agent.sendMessage') {
    if (sendFailNext) {
      sendFailNext = false;
      return null;
    }
    pollCount = 0;
    return { success: true, queued: false, messageId: params.messageId, turnId: 'turn-42' };
  }

  if (method === 'agent.getQueue') {
    return { queueLength: 0 };
  }

  if (method === 'agent.get') {
    if (waitScenario === 'deleted') {
      return { agent: { ...state.agents['ag-1'], status: 'deleted', turnInFlight: false } };
    }
    if (params.agentId === 'ag-blocked') {
      return { agent: state.agents['ag-blocked'] };
    }
    if (waitScenario === 'race-then-reply') {
      pollCount++;
      if (pollCount === 1) {
        return { agent: { ...state.agents['ag-1'], status: 'idle', turnInFlight: false, lastMessageId: 'msg-old' } };
      }
      if (pollCount === 2) {
        return { agent: { ...state.agents['ag-1'], status: 'active', turnInFlight: true, lastMessageId: 'msg-old' } };
      }
      return { agent: { ...state.agents['ag-1'], status: 'idle', turnInFlight: false, lastMessageId: 'msg-new' } };
    }
    if (waitScenario === 'completion-report-only') {
      return {
        agent: {
          ...state.agents['ag-1'],
          status: 'idle',
          turnInFlight: false,
          lastMessageId: 'msg-tool-only',
          metadata: { completionReport: 'Refactored 3 modules cleanly.' },
        },
      };
    }
    return { agent: state.agents[params.agentId] ?? state.agents['ag-1'] };
  }

  if (method === 'agent.getConversation') {
    if (params.agentId === 'ag-blocked') {
      return {
        turnInFlight: false,
        totalMessages: 1,
        messages: [
          { id: 'msg-q', role: 'assistant', contentBlocks: [{ type: 'text', text: 'Should I migrate table X?' }] },
        ],
      };
    }
    if (waitScenario === 'race-then-reply') {
      if (pollCount < 3) {
        return {
          turnInFlight: false,
          totalMessages: 2,
          messages: [
            { id: 'msg-u1', role: 'user', contentBlocks: [{ type: 'text', text: 'First prompt' }] },
            { id: 'msg-old', role: 'assistant', contentBlocks: [{ type: 'text', text: 'STALE_OLD_RESPONSE' }] },
          ],
        };
      }
      return {
        turnInFlight: false,
        totalMessages: 4,
        messages: [
          { id: 'msg-old', role: 'assistant', contentBlocks: [{ type: 'text', text: 'STALE_OLD_RESPONSE' }] },
          { id: 'msg-new', role: 'assistant', contentBlocks: [{ type: 'text', text: 'FRESH_NEW_RESPONSE' }] },
        ],
      };
    }
    if (waitScenario === 'completion-report-only') {
      return {
        turnInFlight: false,
        totalMessages: 2,
        messages: [
          {
            id: 'msg-tool-only',
            role: 'assistant',
            contentBlocks: [{ type: 'tool_use', id: 'tu-1', name: 'edit_file' }],
          },
        ],
      };
    }
    return {
      turnInFlight: false,
      totalMessages: 2,
      messages: [
        { id: 'msg-u1', role: 'user', createdAt: '2026-12-01T04:00:00Z', contentBlocks: [{ type: 'text', text: 'Check tests' }] },
        {
          id: 'msg-a1',
          role: 'assistant',
          createdAt: '2026-12-01T04:01:00Z',
          contentBlocks: [
            { type: 'text', text: 'All tests passed.' },
            { type: 'tool_use', id: 't1', name: 'run_command' },
          ],
        },
      ],
    };
  }

  if (method === 'agent.stop') {
    return { success: true };
  }

  if (method === 'note.list') {
    return { notes: [{ id: 'spec', title: 'Spec' }], nextToken: null };
  }

  if (method === 'note.get') {
    const note = state.notes[params.noteId];
    return { note: { ...note, nextContentOffset: null } };
  }

  if (method === 'note.add') {
    state.notes[params.noteId].content += `\n${params.content}`;
    return { ok: true, noteId: params.noteId, convertedCount: 0 };
  }

  if (method === 'note.setContent') {
    state.notes[params.noteId].content = params.content;
    return {
      ok: true,
      noteId: params.noteId,
      title: state.notes[params.noteId].title,
      rev: (params.expectedVersion ?? 0) + 1,
      convertedCount: 0,
    };
  }

  if (method === 'task.list') {
    const filtered = params.status ? state.tasks.filter(t => t.status === params.status) : state.tasks;
    return { tasks: filtered, stats: { total: 2, completed: 1, inProgress: 1 }, nextToken: null };
  }

  if (method === 'task.updateNoteStatus') {
    return { ok: true, noteId: params.noteId, status: params.status };
  }

  if (method === 'script.list') {
    return { scripts: state.scripts, nextCursor: null };
  }

  if (method === 'script.output') {
    return '[2 lines]\nready on http://127.0.0.1:5173\nlistening';
  }

  if (method === 'search.notes') {
    return {
      matches: [{ workspaceId: 'ws-alpha', noteId: 'spec', title: 'Spec', preview: 'Matched note snippet', score: 9.5 }],
    };
  }

  if (method === 'search.messages') {
    return {
      matches: [{ workspaceId: 'ws-alpha', agentId: 'ag-1', agentName: 'Developer', messageId: 'msg-a1', role: 'assistant', preview: 'Matched msg snippet', score: 8.1 }],
    };
  }

  if (method === 'providers.catalog') {
    return {
      providers: [
        { id: 'codex', shortName: 'Codex', displayName: 'OpenAI Codex', visible: true },
        { id: 'claude-code', shortName: 'Claude Code', displayName: 'Anthropic Claude Code', visible: true },
        { id: 'opencode', shortName: 'OpenCode', displayName: 'OpenCode', visible: true },
        { id: 'mock', shortName: 'Mock', displayName: 'Mock', visible: false },
      ],
    };
  }

  if (method === 'settings.list') {
    return {
      settings: [
        { path: 'providers.enabled', value: { codex: true, 'claude-code': true } },
        { path: 'model.defaultProvider', value: 'codex' },
        { path: 'model.providerDefaults', value: { codex: 'gpt-6.2-sol' } },
        { path: 'specialists.default', value: null },
      ],
    };
  }

  if (method === 'specialist.list') {
    return {
      specialists: [
        { id: 'chief-of-staff', name: 'Assistant', hidden: true },
        { id: 'developer', name: 'Developer', description: 'Implements directly', resolvedModel: params.provider === 'codex' ? 'gpt-6.2-sol' : 'claude-sonnet' },
        { id: 'pr-reviewer', name: 'PR Reviewer', description: 'Reviews pull requests', resolvedModel: params.provider === 'codex' ? 'gpt-6.2-sol' : 'claude-sonnet' },
      ],
    };
  }

  return { error: { code: -32601, message: `unknown method ${method}` } };
});

const baseEnv = {
  INTENTD_SOCKET: socketPath,
  INTENT_WORKSPACE: '',
  INTENT_CONFIG_DIR: configDir,
  INTENT_HOST: '',
};

try {
  // 1. Direct UDS + interleaved notifications ignored + cwd inference from nested dir (boundary check vs ws-alpha-2)
  {
    const res = await runCli(['status', '--json'], { env: baseEnv, cwd: worktreeANested });
    assert.equal(res.exitCode, 0, res.stderr);
    const body = JSON.parse(res.stdout);
    assert.equal(body.schemaVersion, 1);
    assert.equal(body.data.workspace.id, 'ws-alpha');
    assert.equal(body.data.workspaceSource, 'cwd');
    assert.equal(body.data.tasks.completed, 1);
    assert.equal(body.data.scripts.length, 1);
  }

  // 2. Prefix boundary safety: worktreeB ("ws-alpha-2") must NOT match ws-alpha
  {
    const res = await runCli(['workspace', 'show', '--json'], { env: baseEnv, cwd: worktreeB });
    assert.equal(res.exitCode, 0, res.stderr);
    const body = JSON.parse(res.stdout);
    assert.equal(body.data.id, 'ws-alpha-2');
  }

  // 3. Large prompt (> 32 KiB) via stdin over UDS + launch options + inline agent start
  {
    const largePrompt = 'A'.repeat(40 * 1024);
    const res = await runCli(
      ['agent', 'start', '--stdin', '--specialist', 'developer', '--model', 'gpt-6.2-sol', '--effort', 'high', '--name', 'LargeRunner', '--json'],
      { env: baseEnv, cwd: worktreeANested, stdin: largePrompt },
    );
    assert.equal(res.exitCode, 0, res.stderr);
    const body = JSON.parse(res.stdout);
    assert.equal(body.data.agentId, 'ag-new');
    const createCall = daemon.calls.findLast(c => c.method === 'agent.create');
    assert.equal(createCall.params.specialistId, 'developer');
    assert.equal(createCall.params.reasoningEffort, 'high');
    assert.equal(createCall.params.name, 'LargeRunner');
    const sendCall = daemon.calls.findLast(c => c.method === 'agent.sendMessage');
    assert.equal(sendCall.params.content.length, 40 * 1024);
  }

  // 4. Inline agent start + partial write failure preserves created agentId
  {
    sendFailNext = true;
    const res = await runCli(['agent', 'start', 'Run the suite', '--json'], { env: baseEnv, cwd: worktreeANested });
    assert.equal(res.exitCode, 4);
    const body = JSON.parse(res.stdout);
    assert.equal(body.error.code, 'unavailable');
    assert.equal(body.error.details.agentId, 'ag-new');
    assert.equal(body.error.details.submission, 'unknown');
  }

  // 5. agent send --wait baseline guard prevents returning stale previous response
  {
    waitScenario = 'race-then-reply';
    const res = await runCli(['agent', 'send', 'ag-1', 'Next question', '--wait', '--timeout', '10', '--json'], {
      env: baseEnv,
      cwd: worktreeANested,
    });
    assert.equal(res.exitCode, 0, res.stderr);
    const body = JSON.parse(res.stdout);
    assert.equal(body.data.outcome, 'completed');
    assert.equal(body.data.messageId, 'msg-new');
    assert.equal(body.data.response, 'FRESH_NEW_RESPONSE');
    waitScenario = 'normal';
  }

  // 6. agent result --wait surfaces pending question / blocker / proposal cleanly
  {
    const res = await runCli(['agent', 'result', 'ag-blocked', '--wait', '--timeout', '5', '--json'], {
      env: baseEnv,
      cwd: worktreeANested,
    });
    assert.equal(res.exitCode, 0, res.stderr);
    const body = JSON.parse(res.stdout);
    assert.equal(body.data.outcome, 'waiting_for_input');
    assert.equal(body.data.attentionDetails.kind, 'pending_question');
    assert.equal(body.data.attentionDetails.reason, 'Need schema approval');
    assert.equal(body.data.attentionDetails.pendingProposalsCount, 1);
    assert.equal(body.data.completionReport, 'Blocked awaiting schema confirmation.');
  }

  // 7. Non-text tool-only turn with completionReport
  {
    waitScenario = 'completion-report-only';
    const res = await runCli(['agent', 'result', 'ag-1', '--wait', '--timeout', '5', '--json'], {
      env: baseEnv,
      cwd: worktreeANested,
    });
    assert.equal(res.exitCode, 0, res.stderr);
    const body = JSON.parse(res.stdout);
    assert.equal(body.data.outcome, 'completed');
    assert.equal(body.data.completionReport, 'Refactored 3 modules cleanly.');
    assert.equal(body.data.toolCalls.length, 1);
    waitScenario = 'normal';
  }

  // 8. Deleted agent during --wait fails immediately with turn_failed
  {
    waitScenario = 'deleted';
    const res = await runCli(['agent', 'result', 'ag-1', '--wait', '--timeout', '5', '--json'], {
      env: baseEnv,
      cwd: worktreeANested,
    });
    assert.equal(res.exitCode, 1);
    const body = JSON.parse(res.stdout);
    assert.equal(body.error.code, 'turn_failed');
    waitScenario = 'normal';
  }

  // 9. agent stop + agent logs (--tools)
  {
    const stopRes = await runCli(['agent', 'stop', 'ag-1', '--json'], { env: baseEnv, cwd: worktreeANested });
    assert.equal(stopRes.exitCode, 0, stopRes.stderr);
    assert.equal(JSON.parse(stopRes.stdout).data.stopped, true);

    const logsRes = await runCli(['agent', 'logs', 'ag-1', '--tools', '--json'], { env: baseEnv, cwd: worktreeANested });
    assert.equal(logsRes.exitCode, 0, logsRes.stderr);
    const logs = JSON.parse(logsRes.stdout).data;
    assert.equal(logs.messages.length, 2);
    assert.equal(logs.messages[1].toolCalls[0].name, 'run_command');
  }

  // 10. workspace list --query uses full page size (100) + --active / --state / --repo filters + ANSI sanitization
  {
    const beforeLen = daemon.calls.length;
    const res = await runCli(['workspace', 'list', '--query', 'alpha', '--active', '--repo', 'billing', '--limit', '1', '--json'], {
      env: baseEnv,
    });
    assert.equal(res.exitCode, 0, res.stderr);
    const body = JSON.parse(res.stdout);
    assert.equal(body.data.workspaces.length, 1);
    assert.equal(body.data.workspaces[0].id, 'ws-alpha');
    const wsCall = daemon.calls.slice(beforeLen).find(c => c.method === 'workspace.list');
    assert.equal(wsCall.params.limit, 100);

    const textRes = await runCli(['workspace', 'list', '--active'], { env: baseEnv });
    assert.equal(textRes.exitCode, 0);
    assert.ok(!textRes.stdout.includes('\u001b'), 'ANSI escape sequences must be sanitized');
  }

  // 11. inbox, search, spec, note add, task list/update, script list/logs, workspace create/archive
  {
    const inboxRes = await runCli(['inbox', '--json'], { env: baseEnv });
    assert.equal(inboxRes.exitCode, 0, inboxRes.stderr);
    const inbox = JSON.parse(inboxRes.stdout).data;
    assert.equal(inbox.attention.length, 1);
    assert.equal(inbox.attention[0].agentId, 'ag-blocked');
    assert.equal(inbox.activeStreams.length, 1);

    const searchRes = await runCli(['search', 'matched', '--json'], { env: baseEnv, cwd: worktreeANested });
    assert.equal(searchRes.exitCode, 0, searchRes.stderr);
    const search = JSON.parse(searchRes.stdout).data;
    assert.equal(search.results.length, 2);
    assert.equal(search.results[0].type, 'note');

    const noteAdd = await runCli(['note', 'add', 'spec', '## Added section', '--json'], { env: baseEnv, cwd: worktreeANested });
    assert.equal(noteAdd.exitCode, 0, noteAdd.stderr);
    assert.equal(JSON.parse(noteAdd.stdout).data.ok, true);

    const specRes = await runCli(['spec', '--json'], { env: baseEnv, cwd: worktreeANested });
    assert.equal(specRes.exitCode, 0, specRes.stderr);
    assert.ok(JSON.parse(specRes.stdout).data.content.includes('## Added section'));

    const taskList = await runCli(['task', 'list', '--status', 'in_progress', '--json'], { env: baseEnv, cwd: worktreeANested });
    assert.equal(taskList.exitCode, 0, taskList.stderr);
    assert.equal(JSON.parse(taskList.stdout).data.tasks.length, 1);

    const taskUpd = await runCli(['task', 'update', 'task-1', '--status', 'complete', '--json'], { env: baseEnv, cwd: worktreeANested });
    assert.equal(taskUpd.exitCode, 0, taskUpd.stderr);
    assert.equal(JSON.parse(taskUpd.stdout).data.status, 'complete');

    const scrList = await runCli(['script', 'list', '--json'], { env: baseEnv, cwd: worktreeANested });
    assert.equal(scrList.exitCode, 0, scrList.stderr);
    assert.equal(JSON.parse(scrList.stdout).data.scripts[0].status, 'running');

    const scrLogs = await runCli(['script', 'logs', 'scr-1', '--lines', '50', '--json'], { env: baseEnv, cwd: worktreeANested });
    assert.equal(scrLogs.exitCode, 0, scrLogs.stderr);
    assert.ok(JSON.parse(scrLogs.stdout).data.output.includes('5173'));

    const wsCreate = await runCli([
      'workspace', 'create', '--repo-path', worktreeA, '--title', 'Created',
      '--provider', 'codex', '--specialist', 'developer', '--model', 'gpt-6.2-sol', '--prompt', 'Hello', '--json',
    ], { env: baseEnv });
    assert.equal(wsCreate.exitCode, 0, wsCreate.stderr);
    assert.equal(JSON.parse(wsCreate.stdout).data.workspace.id, 'ws-created');
    const createCall = daemon.calls.findLast(c => c.method === 'workspace.create');
    assert.equal(createCall.params.plainFolder, true);
    assert.equal(createCall.params.initialAgent.provider, 'codex');
    assert.equal(createCall.params.initialAgent.specialist, 'developer');
    assert.equal(createCall.params.initialAgent.model, 'gpt-6.2-sol');
    assert.equal(createCall.params.initialAgent.prompt, 'Hello');

    const wsArch = await runCli(['workspace', 'archive', 'ws-alpha', '--json'], { env: baseEnv });
    assert.equal(wsArch.exitCode, 0, wsArch.stderr);
    assert.equal(JSON.parse(wsArch.stdout).data.archived, true);
  }

  // 12. Missing socket returns exit code 4 (unavailable)
  {
    const res = await runCli(['workspace', 'list', '--json'], {
      env: { INTENTD_SOCKET: join(tempRoot, 'missing.sock') },
    });
    assert.equal(res.exitCode, 4);
    assert.equal(JSON.parse(res.stdout).error.code, 'unavailable');
  }

  // 13. Non-TTY intent new exits cleanly with usage error (exit 2)
  {
    const res = await runCli(['new', '--json'], { env: baseEnv, cwd: worktreeA });
    assert.equal(res.exitCode, 2);
    assert.equal(JSON.parse(res.stdout).error.code, 'usage');
  }

  // 14. Interactive new-workspace wizard keyboard navigation (arrows, Esc back, prompt input)
  {
    const wizClient = new DaemonClient({ socketPath });
    const input = new PassThrough();
    const output = new PassThrough();
    output.columns = 100;
    output.rows = 30;
    let rendered = '';
    output.on('data', chunk => { rendered += chunk.toString('utf8'); });

    const wizardPromise = runNewWorkspaceWizard(wizClient, {
      initialDir: worktreeA,
      input,
      output,
      cwd: worktreeA,
    });

    const waitTick = () => new Promise(r => setTimeout(r, 35));
    await waitTick();
    input.write('\r'); // Step 0: confirm plain folder directory
    await waitTick();
    input.write('\x1b[B'); // Step 1: down -> Claude Code
    await waitTick();
    input.write('\r'); // Select Claude Code
    await waitTick();
    input.write('\x1b'); // Step 2: Esc -> go back to Provider
    await new Promise(r => setTimeout(r, 90));
    input.write('\x1b[A'); // Step 1: up -> Codex
    await waitTick();
    input.write('\r'); // Select Codex
    await waitTick();
    input.write('\x1b[B'); // Step 2: down -> PR Reviewer (from default Developer)
    await waitTick();
    input.write('\r'); // Select PR Reviewer
    await waitTick();
    input.write('Audit auth middleware\r'); // Step 3: enter initial prompt

    const config = await wizardPromise;
    wizClient.close();
    assert.equal(config.repositoryPath, worktreeA);
    assert.equal(config.plainFolder, true);
    assert.equal(config.provider, 'codex');
    assert.equal(config.specialist, 'pr-reviewer');
    assert.equal(config.prompt, 'Audit auth middleware');
    assert.ok(rendered.includes('Create Intent workspace'));
    const lastSpecCall = daemon.calls.findLast(c => c.method === 'specialist.list');
    assert.equal(lastSpecCall.params.provider, 'codex');
  }

  // 15–19. Remote intentd over pinned WSS: pair, RPC + large frame + PING/PONG + fragmented replies, cert mismatch, auth fail, 1008 revocation, host use/remove
  {
    const keyPath = join(tempRoot, 'ws-key.pem');
    const certPath = join(tempRoot, 'ws-cert.pem');
    await runExec('openssl', [
      'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
      '-keyout', keyPath, '-out', certPath, '-days', '1', '-nodes',
      '-subj', '/CN=localhost',
    ]);
    const keyPem = readFileSync(keyPath);
    const certPem = readFileSync(certPath);
    const certDer = Buffer.from(
      certPem.toString('utf8').replace(/-----BEGIN CERTIFICATE-----|-----END CERTIFICATE-----|\s+/g, ''),
      'base64',
    );
    const certFp = createHash('sha256').update(certDer).digest('hex').toUpperCase().match(/.{2}/g).join(':');
    const remoteToken = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const remoteCalls = [];

    const wssDaemon = await startMockWssDaemon({
      key: keyPem,
      cert: certPem,
      validToken: remoteToken,
      onRpc: req => {
        remoteCalls.push({ method: req.method, params: req.params });
        if (req.method === 'principal.me') return { id: 'owner-1', role: 'owner' };
        if (req.method === 'workspace.list') return { workspaces: [state.workspaces[0]], nextToken: null };
        if (req.method === 'agent.create') return { agent: { id: 'ag-remote-1', status: 'pending', turnInFlight: false } };
        if (req.method === 'agent.sendMessage') return { success: true, queued: false, messageId: req.params.messageId, turnId: 'turn-r1' };
        return { error: { code: -32601, message: `unknown ${req.method}` } };
      },
    });

    try {
      // 15. Pair remote host with intent://pair URI via --stdin + --use
      const pairUri = `intent://pair?v=1&host=127.0.0.1&port=${wssDaemon.port}&fp=${certFp}&token=${remoteToken}`;
      const pairRes = await runCli(['host', 'pair', 'studio', '--stdin', '--use', '--json'], {
        env: baseEnv,
        stdin: `${pairUri}\n`,
      });
      assert.equal(pairRes.exitCode, 0, pairRes.stderr);
      assert.ok(!pairRes.stdout.includes(remoteToken), 'Token must never appear in stdout');
      const pairBody = JSON.parse(pairRes.stdout);
      assert.equal(pairBody.data.id, 'studio');
      assert.equal(pairBody.data.default, true);
      assert.equal(pairBody.data.principal.role, 'owner');
      assert.equal(wssDaemon.getStats().lastOrigin, null, 'Native CLI must not send Origin header');

      const hostsJson = readFileSync(join(configDir, 'hosts.json'), 'utf8');
      assert.ok(!hostsJson.includes(remoteToken), 'Token must never be stored in hosts.json');
      const credsMode = statSync(join(configDir, 'credentials.json')).mode & 0o777;
      assert.equal(credsMode, 0o600, 'credentials.json must be 0600');

      // 16. Commands use remote default host (no --host needed), handle >70 KiB WS frames, PONG heartbeat, and refuse local cwd inference
      const wsListRes = await runCli(['workspace', 'list', '--json'], { env: baseEnv });
      assert.equal(wsListRes.exitCode, 0, wsListRes.stderr);
      const wsListBody = JSON.parse(wsListRes.stdout);
      assert.equal(wsListBody.host, 'studio');
      assert.equal(wsListBody.data.workspaces[0].id, 'ws-alpha');
      assert.equal(wssDaemon.getStats().pongReceived, true, 'Client must answer PING with PONG');

      const bigRemotePrompt = 'R'.repeat(70 * 1024);
      const bigSendRes = await runCli(['agent', 'start', '--workspace', 'ws-alpha', '--stdin', '--json'], {
        env: baseEnv,
        stdin: bigRemotePrompt,
      });
      assert.equal(bigSendRes.exitCode, 0, bigSendRes.stderr);
      const lastSend = remoteCalls.findLast(c => c.method === 'agent.sendMessage');
      assert.equal(lastSend.params.content.length, 70 * 1024);

      const noWsRes = await runCli(['agent', 'list', '--json'], { env: baseEnv, cwd: worktreeANested });
      assert.equal(noWsRes.exitCode, 2, 'Remote host must not infer workspace from local cwd');

      // 17. TLS fingerprint mismatch aborts BEFORE sending HTTP Upgrade / bearer token
      wssDaemon.resetStats();
      const badFp = 'FF:'.repeat(31) + 'FF';
      const badPairUri = `intent://pair?v=1&host=127.0.0.1&port=${wssDaemon.port}&fp=${badFp}&token=${remoteToken}`;
      const mismatchRes = await runCli(['host', 'pair', 'mitm', '--stdin', '--json'], {
        env: baseEnv,
        stdin: badPairUri,
      });
      assert.equal(mismatchRes.exitCode, 3);
      assert.equal(JSON.parse(mismatchRes.stdout).error.code, 'cert_mismatch');
      assert.equal(wssDaemon.getStats().upgradeAttempts, 0, 'Bearer token must NEVER be sent on cert mismatch');

      // 18. 401 auth failure and 1008 credential revocation both exit 3 (auth_failed)
      const badTokenUri = `intent://pair?v=1&host=127.0.0.1&port=${wssDaemon.port}&fp=${certFp}&token=wrongtoken`;
      const authFailRes = await runCli(['host', 'pair', 'badauth', '--stdin', '--json'], {
        env: baseEnv,
        stdin: badTokenUri,
      });
      assert.equal(authFailRes.exitCode, 3);
      assert.equal(JSON.parse(authFailRes.stdout).error.code, 'auth_failed');

      wssDaemon.setRevokeNext(true);
      const revokedRes = await runCli(['--host', 'studio', 'workspace', 'list', '--json'], { env: baseEnv });
      assert.equal(revokedRes.exitCode, 3);
      assert.equal(JSON.parse(revokedRes.stdout).error.code, 'auth_failed');

      // 19. host list, host use, host remove (resets default back to local)
      const hostListRes = await runCli(['host', 'list', '--json'], { env: baseEnv });
      assert.equal(hostListRes.exitCode, 0);
      assert.equal(JSON.parse(hostListRes.stdout).data.hosts.length, 2);

      const removeRes = await runCli(['host', 'remove', 'studio', '--json'], { env: baseEnv });
      assert.equal(removeRes.exitCode, 0, removeRes.stderr);
      const removeBody = JSON.parse(removeRes.stdout).data;
      assert.equal(removeBody.removed, 'studio');
      assert.equal(removeBody.resetDefaultToLocal, true);
      assert.equal(removeBody.defaultHost, 'local');

      const useRes = await runCli(['host', 'use', 'local', '--json'], { env: baseEnv });
      assert.equal(useRes.exitCode, 0);

      // 26. Tailcat tunnel: pair via tc= URI (no direct host), redact tcAddress from output, run RPC over fake tailcat pipe, preserve tcAddress on re-pair
      {
        const fakeTailcat = join(tempRoot, 'fake-tailcat');
        writeFileSync(fakeTailcat, `#!/usr/bin/env node
const net = require('node:net');
const [tcAddr, portStr] = process.argv.slice(2);
if (tcAddr !== 'tc-secret-addr-123') process.exit(2);
const sock = net.connect({ host: '127.0.0.1', port: Number(portStr) });
process.stdin.pipe(sock);
sock.pipe(process.stdout);
sock.on('close', () => process.exit(0));
sock.on('error', () => process.exit(1));
`, { mode: 0o755 });
        chmodSync(fakeTailcat, 0o755);

        const tcEnv = { ...baseEnv, TAILCAT_BIN: fakeTailcat };
        const tcUri = `intent://pair?v=1&port=${wssDaemon.port}&fp=${certFp}&token=${remoteToken}&tc=tc-secret-addr-123`;
        const tcPair = await runCli(['host', 'pair', 'tcbox', '--stdin', '--json'], {
          env: tcEnv,
          stdin: `${tcUri}\n`,
        });
        assert.equal(tcPair.exitCode, 0, tcPair.stderr);
        assert.ok(!tcPair.stdout.includes('tc-secret-addr-123'), 'tcAddress must never appear in stdout');
        assert.ok(!tcPair.stdout.includes(remoteToken), 'token must never appear in stdout');
        const tcBody = JSON.parse(tcPair.stdout);
        assert.equal(tcBody.data.tailcat, true);
        assert.equal(tcBody.data.connectedVia, 'tailcat');

        const tcList = await runCli(['--host', 'tcbox', 'workspace', 'list', '--json'], { env: tcEnv });
        assert.equal(tcList.exitCode, 0, tcList.stderr);
        assert.equal(JSON.parse(tcList.stdout).data.workspaces[0].id, 'ws-alpha');

        // Re-pair tcbox with direct host and NO tc= -> preserves previously saved tcAddress
        const directRePair = `intent://pair?v=1&host=127.0.0.1&port=${wssDaemon.port}&fp=${certFp}&token=${remoteToken}`;
        const rePairRes = await runCli(['host', 'pair', 'tcbox', '--stdin', '--json'], {
          env: tcEnv,
          stdin: `${directRePair}\n`,
        });
        assert.equal(rePairRes.exitCode, 0, rePairRes.stderr);
        assert.equal(JSON.parse(rePairRes.stdout).data.tailcat, true);
        assert.equal(JSON.parse(rePairRes.stdout).data.connectedVia, 'direct');

        const hostsAfter = await runCli(['host', 'list', '--json'], { env: tcEnv });
        assert.ok(!hostsAfter.stdout.includes('tc-secret-addr-123'), 'host list must never leak tcAddress');
        const tcEntry = JSON.parse(hostsAfter.stdout).data.hosts.find(h => h.id === 'tcbox');
        assert.equal(tcEntry.tailcat, true);
        assert.equal(tcEntry.transport, 'wss+tailcat');

        await runCli(['host', 'remove', 'tcbox', '--json'], { env: tcEnv });
      }
    } finally {
      await wssDaemon.close();
    }
  }

  // 20. specialist list + --specialist validation with suggestions
  {
    const listRes = await runCli(['specialist', 'list', '--provider', 'codex', '--json'], { env: baseEnv });
    assert.equal(listRes.exitCode, 0, listRes.stderr);
    const listBody = JSON.parse(listRes.stdout);
    assert.equal(listBody.data.specialists.length, 2);
    assert.equal(listBody.data.specialists[0].id, 'developer');

    const badSpecRes = await runCli(['agent', 'start', 'hi', '--specialist', 'dev', '--json'], {
      env: baseEnv,
      cwd: worktreeANested,
    });
    assert.equal(badSpecRes.exitCode, 2);
    const badBody = JSON.parse(badSpecRes.stdout);
    assert.equal(badBody.error.code, 'usage');
    assert.ok(badBody.error.message.includes('developer'), 'Should suggest developer');
    assert.deepEqual(badBody.error.details.suggestions, ['developer']);
  }

  // 21. note set replaces content with confirmReplacement + expectedVersion and documented JSON fields
  {
    const setRes = await runCli(
      ['note', 'set', 'spec', '# Replaced Spec', '--force', '--expected-version', '3', '--json'],
      { env: baseEnv, cwd: worktreeANested },
    );
    assert.equal(setRes.exitCode, 0, setRes.stderr);
    const setBody = JSON.parse(setRes.stdout);
    assert.equal(setBody.data.ok, true);
    assert.equal(setBody.data.rev, 4);
    assert.equal(setBody.data.convertedTasks, 0);
    const setCall = daemon.calls.findLast(c => c.method === 'note.setContent');
    assert.equal(setCall.params.confirmReplacement, true);
    assert.equal(setCall.params.expectedVersion, 3);
    assert.equal(state.notes.spec.content, '# Replaced Spec');
  }

  // 22. intent status outside any workspace falls back cleanly instead of failing
  {
    const outsideDir = join(tempRoot, 'outside');
    mkdirSync(outsideDir, { recursive: true });
    const stRes = await runCli(['status', '--json'], { env: baseEnv, cwd: outsideDir });
    assert.equal(stRes.exitCode, 0, stRes.stderr);
    const stBody = JSON.parse(stRes.stdout);
    assert.equal(stBody.data.inWorkspace, false);
    assert.equal(stBody.data.workspaceSource, 'none');
    assert.equal(stBody.data.workspaces.length, 1);
    assert.equal(stBody.data.workspaces[0].id, 'ws-alpha');
  }

  // 23 & 24. Real git repo: --pr linking (number via origin + full URL) and branch-already-checked-out preflight detection
  {
    const gitRepo = join(tempRoot, 'real-repo');
    mkdirSync(gitRepo, { recursive: true });
    await runExec('git', ['init', '-b', 'feat/already-open'], { cwd: gitRepo });
    await runExec('git', ['config', 'user.email', 'test@example.com'], { cwd: gitRepo });
    await runExec('git', ['config', 'user.name', 'Test'], { cwd: gitRepo });
    await runExec('git', ['remote', 'add', 'origin', 'git@github.com:intent-hq/billing.git'], { cwd: gitRepo });
    await runExec('git', ['commit', '--allow-empty', '-m', 'init'], { cwd: gitRepo });

    // Branch already checked out at gitRepo -> fails fast with branch_checked_out
    const conflictRes = await runCli([
      'workspace', 'create', '--repo-path', gitRepo, '--branch', 'feat/already-open', '--json',
    ], { env: baseEnv });
    assert.equal(conflictRes.exitCode, 1);
    const conflictBody = JSON.parse(conflictRes.stdout);
    assert.equal(conflictBody.error.code, 'branch_checked_out');
    assert.ok(conflictBody.error.details.checkedOutAt.endsWith('real-repo'));

    // --pr 1149 resolves owner/repo from origin and sends PR contextLinks
    const prRes = await runCli([
      'workspace', 'create', '--repo-path', gitRepo, '--pr', '1149', '--json',
    ], { env: baseEnv });
    assert.equal(prRes.exitCode, 0, prRes.stderr);
    const prCall = daemon.calls.findLast(c => c.method === 'workspace.create');
    assert.deepEqual(prCall.params.contextLinks, [{
      kind: 'pr',
      url: 'https://github.com/intent-hq/billing/pull/1149',
      owner: 'intent-hq',
      repo: 'billing',
      number: 1149,
    }]);

    // --pr with --skip-isolation rejected up front
    const badPrRes = await runCli([
      'workspace', 'create', '--repo-path', gitRepo, '--pr', '1149', '--skip-isolation', '--json',
    ], { env: baseEnv });
    assert.equal(badPrRes.exitCode, 2);
  }

  // 25. Rich help covers defaults, flags, and JSON shapes
  {
    const wsHelp = await runCli(['workspace', 'create', '-h'], { env: baseEnv });
    assert.equal(wsHelp.exitCode, 0);
    assert.ok(wsHelp.stdout.includes('--skip-isolation'));
    assert.ok(wsHelp.stdout.includes('--plain-folder'));
    assert.ok(wsHelp.stdout.includes('--pr'));
    assert.ok(wsHelp.stdout.includes('JSON data:'));

    const noteHelp = await runCli(['note', 'add', '-h'], { env: baseEnv });
    assert.equal(noteHelp.exitCode, 0);
    assert.ok(noteHelp.stdout.includes('note set'));
    assert.ok(noteHelp.stdout.includes('JSON data:'));
  }

  // 27. Tailcat binary discovery (adjacent to intentd) and checksum-verified lazy download + caching
  {
    const fakeBinRoot = join(tempRoot, 'fake-path');
    const fakeLibexec = join(fakeBinRoot, 'libexec');
    mkdirSync(fakeLibexec, { recursive: true });
    writeFileSync(join(fakeBinRoot, 'intentd'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    writeFileSync(join(fakeLibexec, 'tailcat'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const foundAdjacent = findExistingTailcat({
      env: { PATH: fakeBinRoot },
      platform: 'linux',
      configDir: join(tempRoot, 'empty-cfg'),
    });
    assert.equal(foundAdjacent, join(fakeLibexec, 'tailcat'));

    // Build a real .tar.gz archive and verify SHA-256 check, extraction, caching, and opt-out
    const archiveSrc = join(tempRoot, 'tc-archive-src');
    mkdirSync(archiveSrc, { recursive: true });
    writeFileSync(join(archiveSrc, 'tailcat'), '#!/bin/sh\necho lazy-tailcat\n', { mode: 0o755 });
    const tarPath = join(tempRoot, 'tailcat_test.tar.gz');
    await runExec('tar', ['-czf', tarPath, '-C', archiveSrc, 'tailcat']);
    const tarBytes = readFileSync(tarPath);
    const tarSha = createHash('sha256').update(tarBytes).digest('hex');

    const lazyCfg = join(tempRoot, 'lazy-cfg');
    let fetches = 0;
    const mockFetch = async () => {
      fetches++;
      return { ok: true, status: 200, arrayBuffer: async () => tarBytes };
    };

    // Opt-out via INTENT_CLI_NO_TAILCAT_DOWNLOAD=1
    await assert.rejects(
      () => ensureTailcatBinary({
        env: { PATH: '', INTENT_CLI_NO_TAILCAT_DOWNLOAD: '1' },
        platform: 'linux',
        arch: 'x64',
        configDir: lazyCfg,
        fetchImpl: mockFetch,
        prebuiltMap: { 'linux-x64': { asset: 'tailcat_test.tar.gz', sha256: tarSha } },
      }),
      err => err.code === 'unavailable' && err.exitCode === 4,
    );
    assert.equal(fetches, 0);

    // SHA-256 mismatch aborts before extraction
    await assert.rejects(
      () => ensureTailcatBinary({
        env: { PATH: '' },
        platform: 'linux',
        arch: 'x64',
        configDir: lazyCfg,
        fetchImpl: mockFetch,
        prebuiltMap: { 'linux-x64': { asset: 'tailcat_test.tar.gz', sha256: '0'.repeat(64) } },
        stderr: { write() {} },
      }),
      err => err.message.includes('SHA-256'),
    );
    assert.equal(fetches, 1);

    // Valid SHA-256 downloads, extracts, and caches for subsequent calls
    const downloadedPath = await ensureTailcatBinary({
      env: { PATH: '' },
      platform: 'linux',
      arch: 'x64',
      configDir: lazyCfg,
      fetchImpl: mockFetch,
      prebuiltMap: { 'linux-x64': { asset: 'tailcat_test.tar.gz', sha256: tarSha } },
      stderr: { write() {} },
    });
    assert.equal(fetches, 2);
    assert.ok(statSync(downloadedPath).isFile());

    const cachedPath = await ensureTailcatBinary({
      env: { PATH: '' },
      platform: 'linux',
      arch: 'x64',
      configDir: lazyCfg,
      fetchImpl: mockFetch,
      prebuiltMap: { 'linux-x64': { asset: 'tailcat_test.tar.gz', sha256: tarSha } },
      stderr: { write() {} },
    });
    assert.equal(cachedPath, downloadedPath);
    assert.equal(fetches, 2, 'Second call must reuse cached tailcat binary without downloading');
  }

  console.log('ALL 27 E2E SCENARIOS PASSED');
} finally {
  await daemon.close();
  rmSync(tempRoot, { recursive: true, force: true });
}
