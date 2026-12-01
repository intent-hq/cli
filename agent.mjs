import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { CliError } from './errors.mjs';

const TERMINAL_ERROR_STATUSES = new Set(['failed', 'error', 'interrupted', 'cancelled', 'deleted']);

export function extractAgentAttention(agent) {
  const metadata = agent?.metadata ?? {};
  const reason = typeof metadata.attentionRequestReason === 'string' && metadata.attentionRequestReason.trim()
    ? metadata.attentionRequestReason.trim()
    : null;
  const pendingQuestionMessageId =
    typeof metadata.pendingQuestionsMessageId === 'string' && metadata.pendingQuestionsMessageId.trim()
      ? metadata.pendingQuestionsMessageId.trim()
      : null;
  const pendingProposals = Array.isArray(metadata.pendingProposals) ? metadata.pendingProposals : [];
  const completionReport = typeof metadata.completionReport === 'string' && metadata.completionReport.trim()
    ? metadata.completionReport.trim()
    : null;

  let kind = null;
  if (pendingQuestionMessageId) kind = 'pending_question';
  else if (pendingProposals.length > 0) kind = 'pending_proposal';
  else if (reason) kind = 'attention_requested';

  return {
    needsAttention: Boolean(kind),
    kind,
    reason,
    pendingQuestionMessageId,
    pendingProposalsCount: pendingProposals.length,
    pendingProposals,
    completionReport,
  };
}

export function agentFields(agent) {
  const attention = extractAgentAttention(agent);
  const fields = {
    id: agent.id,
    name: agent.name ?? null,
    state: agent.status,
    turnInFlight: Boolean(agent.turnInFlight),
    provider: agent.provider ?? null,
    model: agent.model ?? null,
    specialist: agent.specialistId ?? agent.specialist ?? agent.metadata?.specialistId ?? null,
  };
  if (attention.needsAttention) {
    fields.attention = attention.kind;
    if (attention.reason) fields.attentionReason = attention.reason;
    if (attention.pendingQuestionMessageId) fields.pendingQuestionMessageId = attention.pendingQuestionMessageId;
    if (attention.pendingProposalsCount > 0) fields.pendingProposalsCount = attention.pendingProposalsCount;
  }
  if (agent.lastMessageId) fields.lastMessageId = agent.lastMessageId;
  return fields;
}

export function extractTextBlocks(blocks) {
  return (blocks ?? [])
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n');
}

export function extractToolCalls(blocks) {
  return (blocks ?? [])
    .filter(block => block?.type === 'tool_use' || block?.type === 'tool_call')
    .map(block => ({
      name: block.name ?? block.toolName ?? 'tool',
      id: block.id ?? null,
    }));
}

export async function sendPrompt(client, workspaceId, agentId, content) {
  const messageId = randomUUID();
  try {
    const result = await client.rpc('agent.sendMessage', { workspaceId, agentId, content, messageId });
    if (result.success !== true) {
      throw new CliError('operation_failed', 'The daemon did not accept the prompt.', 1);
    }
    return {
      workspaceId,
      agentId,
      state: result.queued ? 'queued' : 'accepted',
      messageId: result.queuedMessage?.id ?? result.messageId ?? messageId,
      turnId: result.turnId ?? null,
    };
  } catch (error) {
    const unknown = error.code === 'unavailable';
    error.details = { ...error.details, workspaceId, agentId, messageId, submission: unknown ? 'unknown' : 'failed' };
    if (unknown) error.message = 'Prompt delivery is unknown. Inspect the agent before sending again.';
    throw error;
  }
}

export async function captureWaitBaseline(client, workspaceId, agentId) {
  try {
    const { agent } = await client.rpc('agent.get', { workspaceId, agentId });
    const attention = extractAgentAttention(agent);
    return {
      baselineMessageId: agent.lastMessageId ?? null,
      baselineAttentionReason: attention.reason,
      baselinePendingQuestion: attention.pendingQuestionMessageId,
      baselineProposalCount: attention.pendingProposalsCount,
    };
  } catch {
    return {
      baselineMessageId: null,
      baselineAttentionReason: null,
      baselinePendingQuestion: null,
      baselineProposalCount: 0,
    };
  }
}

export async function waitForResult(client, params, timeoutSeconds, options = {}) {
  const {
    baselineMessageId = null,
    baselineAttentionReason = null,
    baselinePendingQuestion = null,
    baselineProposalCount = 0,
    requireNewTurn = false,
    pollMs,
  } = options;

  const startedAt = performance.now();
  const deadline = startedAt + timeoutSeconds * 1000;
  const timedOut = () => new CliError('wait_timeout', 'Timed out waiting for a completed agent response.', 1);

  async function read(method, extra = {}) {
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) throw timedOut();
    try {
      return await client.rpc(method, { ...params, ...extra }, Math.min(15000, remaining));
    } catch (error) {
      if (performance.now() >= deadline) throw timedOut();
      throw error;
    }
  }

  while (performance.now() < deadline) {
    const { queueLength } = await read('agent.getQueue', { limit: 1 });
    const { agent } = await read('agent.get');
    const normalizedStatus = String(agent.status ?? '').toLowerCase();
    if (TERMINAL_ERROR_STATUSES.has(normalizedStatus)) {
      throw new CliError('turn_failed', `Agent turn ended with status ${agent.status}.`, 1, {
        workspaceId: params.workspaceId,
        agentId: params.agentId,
        status: agent.status,
      });
    }

    if (queueLength === 0 && agent.turnInFlight === false) {
      const att = extractAgentAttention(agent);
      const hasNewAttention =
        Boolean(att.pendingQuestionMessageId && att.pendingQuestionMessageId !== baselinePendingQuestion) ||
        Boolean(att.reason && att.reason !== baselineAttentionReason) ||
        att.pendingProposalsCount > baselineProposalCount;

      const history = await read('agent.getConversation', { limit: 4 });
      const latest = (history.messages ?? []).slice().reverse().find(row => ['user', 'assistant'].includes(row.role));

      if (history.turnInFlight === false) {
        const isAssistant = latest?.role === 'assistant';
        const isNewAssistant = isAssistant && (!requireNewTurn || (latest.id && latest.id !== baselineMessageId));

        if (isNewAssistant) {
          const abnormal = latest.metadata?.interruptReason ?? latest.metadata?.finishReason;
          if (abnormal) {
            throw new CliError('turn_failed', `The latest agent response ended abnormally (${abnormal}).`, 1, {
              workspaceId: params.workspaceId,
              agentId: params.agentId,
              messageId: latest.id,
              reason: abnormal,
            });
          }
          const response = extractTextBlocks(latest.contentBlocks);
          const toolCalls = extractToolCalls(latest.contentBlocks);
          const outcome = att.pendingQuestionMessageId || att.pendingProposalsCount > 0
            ? 'waiting_for_input'
            : att.reason
              ? 'needs_attention'
              : 'completed';
          const payload = {
            ...agentFields(agent),
            outcome,
            messageId: latest.id,
            response,
          };
          if (att.completionReport) payload.completionReport = att.completionReport;
          if (toolCalls.length > 0 && !response.trim()) payload.toolCalls = toolCalls;
          if (att.needsAttention) {
            payload.attentionDetails = {
              kind: att.kind,
              reason: att.reason,
              pendingQuestionMessageId: att.pendingQuestionMessageId,
              pendingProposalsCount: att.pendingProposalsCount,
            };
          }
          return payload;
        }

        if (hasNewAttention || (!requireNewTurn && att.needsAttention)) {
          const outcome = att.pendingQuestionMessageId || att.pendingProposalsCount > 0
            ? 'waiting_for_input'
            : 'needs_attention';
          return {
            ...agentFields(agent),
            outcome,
            messageId: latest?.id ?? agent.lastMessageId ?? null,
            response: att.completionReport ?? '',
            ...(att.completionReport ? { completionReport: att.completionReport } : {}),
            attentionDetails: {
              kind: att.kind,
              reason: att.reason,
              pendingQuestionMessageId: att.pendingQuestionMessageId,
              pendingProposalsCount: att.pendingProposalsCount,
            },
          };
        }
      }
    }

    const elapsed = performance.now() - startedAt;
    const interval = pollMs ?? (elapsed < 2000 ? 250 : 500);
    const remaining = deadline - performance.now();
    if (remaining > 0) await delay(Math.min(interval, remaining));
  }

  throw timedOut();
}

export function formatConversationEntries(messages, { includeTools = false } = {}) {
  return (messages ?? [])
    .filter(row => ['user', 'assistant'].includes(row.role))
    .map(row => {
      const text = extractTextBlocks(row.contentBlocks);
      const toolCalls = extractToolCalls(row.contentBlocks);
      const entry = {
        id: row.id ?? null,
        role: row.role,
        createdAt: row.createdAt ?? row.timestamp ?? null,
        text,
      };
      if (includeTools && toolCalls.length > 0) {
        entry.toolCalls = toolCalls;
      } else if (toolCalls.length > 0) {
        entry.toolCallCount = toolCalls.length;
      }
      if (row.metadata?.interruptReason || row.metadata?.finishReason) {
        entry.abnormalReason = row.metadata.interruptReason ?? row.metadata.finishReason;
      }
      return entry;
    });
}
