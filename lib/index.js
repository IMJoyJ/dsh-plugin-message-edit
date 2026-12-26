// dsh-plugin-message-tree — host half.
//
// Owns the /message-tree HTTP route. POST builds a version branch: a new
// session seeded with every event BEFORE the edited turn (true rewind, unlike
// the client-side session fork which cuts after a turn), a durable
// `message-tree/version` marker naming what changed, and the edited prompt
// queued for a fresh answer. GET projects the whole version tree for the
// client's ‹ › rings and tree view.
//
// The branch-transaction shape is derived from dsh-message-edit
// (MIT © Moeblack) — simplified to ChatGPT semantics: user-message edits and
// turn retries only, always truncating downstream.

import { attachParentId, ancestorChainFromLog, collectFamily } from './tree-logic.js';
import { sessionEventCount, sessionRecord, branchSeedOptions, readSessionRecord, prepareUnstoredSession } from './session-record.js';

let hostBuildForkSeed;
try {
  ({ buildForkSeed: hostBuildForkSeed } = await import('@deepseek-ai/dsh-session'));
} catch {
  hostBuildForkSeed = undefined;
}

const MAX_REQUEST_BYTES = 4 * 1024 * 1024;
const RETIRE_MODES = new Set(['purge', 'archive', 'keep']);
const DEFAULT_RETIRE_MODE = 'purge';
const DEFAULT_CHECKPOINT_PREAMBLE =
  'This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context. Treat the captured context as established background and build on it without restating it. Continue the task directly from the messages that follow, without acknowledging this checkpoint.';

class ActionError extends Error {
  constructor(code, message, status = 409) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

// The package is named dsh-plugin-message-edit, but the route, the cordis id
// and the durable event type below deliberately keep the `message-tree`
// spelling. Moeblack's dsh-message-edit already owns `/message-edit`, the
// cordis id `message-edit` and the event type `message-edit/version`; reusing
// those would collide whenever both plugins are installed. Keeping ours
// distinct also preserves the version links already written into existing
// session logs, which name this type verbatim.
/** Same-origin endpoint owned by this plugin's host half. */
const MESSAGE_TREE_PATH = '/message-tree';
/** Durable version-marker schema. */
const MESSAGE_TREE_SCHEMA = 1;

const name = 'message-tree';
const inject = [
  'sessions',
  'agents',
  'sessionPersistence',
  'sessionQuery',
  'webServer',
  // Used three ways: to flag archived versions in the tree payload (the app
  // cannot navigate to an archived session, so the client unarchives before
  // opening), to unarchive on demand, and to attach a new version to the same
  // sidebar workspace group as its parent. Plain string: cordis uses array
  // inject entries as service names directly.
  'workspaceRegistry',
];

/* ------------------------------------------------------------ log reading -- */

/** Fold complete turn brackets; an open tail is deliberately absent. */
function closedTurns(events) {
  const result = [];
  let current;
  for (const event of events) {
    if (event.type === 'turn/start') {
      current = { turn: event.data?.turn, startSeq: event.seq };
      continue;
    }
    if (current === undefined) continue;
    if (event.type === 'user/message' && current.user === undefined && event.data?.source?.kind === 'user') {
      current.user = event;
      continue;
    }
    if (event.type === 'turn/end' && event.data?.turn === current.turn) {
      result.push({ ...current, endSeq: event.seq, reason: event.data?.reason });
      current = undefined;
    }
  }
  return result;
}

/** Collect closed `assistant/message` steps inside settled turns. */
function closedAssistantSteps(events) {
  const turns = closedTurns(events);
  const items = [];
  for (const turn of turns) {
    let currentStep;
    for (let index = turn.startSeq + 1; index < turn.endSeq; index += 1) {
      const event = events[index];
      if (event === undefined) continue;
      if (event.type === 'step/start') {
        currentStep = { step: event.data?.step, startSeq: event.seq };
        continue;
      }
      if (event.type === 'assistant/message') {
        items.push({
          turn,
          step: event.data?.step ?? currentStep?.step ?? 1,
          stepStartSeq: currentStep?.startSeq,
          event,
        });
      }
      if (event.type === 'step/end') {
        currentStep = undefined;
      }
    }
  }
  return items;
}

function assistantBlocks(content) {
  if (!Array.isArray(content)) return [];
  const blocks = [];
  for (let index = 0; index < content.length; index += 1) {
    const block = content[index];
    if (block && (block.type === 'reasoning' || block.type === 'text') && typeof block.text === 'string') {
      blocks.push({ blockIndex: index, type: block.type, text: block.text });
    }
  }
  return blocks;
}

function assistantPreview(content) {
  if (!Array.isArray(content)) return '';
  const texts = content.filter((b) => b?.type === 'text' && typeof b.text === 'string' && b.text.trim().length > 0)
    .map((b) => b.text);
  if (texts.length > 0) return texts.join('\n');
  return content.filter((b) => b?.type === 'reasoning' && typeof b.text === 'string' && b.text.trim().length > 0)
    .map((b) => b.text)
    .join('\n');
}

function toolResultTextBlocks(content) {
  if (!Array.isArray(content)) return [];
  const blocks = [];
  for (let index = 0; index < content.length; index += 1) {
    const block = content[index];
    if (block && block.type === 'text' && typeof block.text === 'string') {
      blocks.push({ blockIndex: index, type: 'text', text: block.text });
    }
  }
  return blocks;
}

function toolResultNonTextCounts(content) {
  if (!Array.isArray(content)) return { nonTextBlockCount: 0, imageBlockCount: 0 };
  let nonTextBlockCount = 0;
  let imageBlockCount = 0;
  for (const block of content) {
    if (!block || block.type === 'text') continue;
    nonTextBlockCount += 1;
    if (block.type === 'image') imageBlockCount += 1;
  }
  return { nonTextBlockCount, imageBlockCount };
}

function toolResultJoinedText(content) {
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

function toolCallPreview(name, argsRaw, resultContent) {
  const resultText = toolResultJoinedText(resultContent).replace(/\s+/g, ' ').trim();
  const argsText = typeof argsRaw === 'string' ? argsRaw.replace(/\s+/g, ' ').trim() : '';
  const detail = resultText || argsText;
  if (!detail) return name;
  return `${name}: ${detail.length > 80 ? `${detail.slice(0, 79)}…` : detail}`;
}

function isAppendToolResult(event) {
  return event?.type === 'tool/result'
    && (event.surfaceOp === undefined || event.surfaceOp === 'append');
}

function toolResultCallId(event) {
  const message = event?.data?.message;
  const raw = message?.source?.callId ?? message?.toolCallId;
  return raw === undefined || raw === null ? '' : String(raw);
}

/** Locate one root tool call and its paired call/result/pruner-replacement events inside settled turns. */
function findToolCallRecord(events, callId) {
  const targetId = String(callId);
  const turns = closedTurns(events);
  for (const turn of turns) {
    let currentStep;
    let assistantEvent;
    let toolCallBlockIndex = -1;
    let toolCallBlock;
    let callEvent;
    let resultEvent;
    for (let index = turn.startSeq + 1; index < turn.endSeq; index += 1) {
      const event = events[index];
      if (event === undefined) continue;
      if (event.type === 'step/start') {
        currentStep = { step: event.data?.step, startSeq: event.seq };
        continue;
      }
      if (event.type === 'assistant/message') {
        const content = event.data?.message?.content;
        if (Array.isArray(content)) {
          const foundIdx = content.findIndex((block) => block?.type === 'tool-call' && String(block.id) === targetId);
          if (foundIdx !== -1) {
            assistantEvent = event;
            toolCallBlockIndex = foundIdx;
            toolCallBlock = content[foundIdx];
          }
        }
      } else if (event.type === 'tool/call' && String(event.data?.callId ?? '') === targetId) {
        callEvent = event;
      } else if (isAppendToolResult(event) && toolResultCallId(event) === targetId) {
        resultEvent = event;
      }
      if (event.type === 'step/end') {
        currentStep = undefined;
      }
    }
    if (assistantEvent !== undefined || callEvent !== undefined || resultEvent !== undefined) {
      if (assistantEvent === undefined) {
        throw new ActionError('invalid-target', '未找到与该工具调用对应的助手请求记录，无法安全编辑。');
      }
      const prunedResults = [];
      if (resultEvent !== undefined) {
        let trackedSeq = resultEvent.seq;
        for (let i = resultEvent.seq + 1; i < events.length; i += 1) {
          const candidate = events[i];
          if (candidate?.type !== 'tool/result') continue;
          const op = candidate.surfaceOp;
          if (op && typeof op === 'object' && op.op === 'replace'
            && op.startSeq === trackedSeq && op.endSeq === trackedSeq) {
            prunedResults.push(candidate);
            trackedSeq = candidate.seq;
          }
        }
      }
      const step = assistantEvent.data?.step ?? callEvent?.data?.step ?? resultEvent?.data?.step ?? currentStep?.step ?? 1;
      const effectiveResultEvent = prunedResults.at(-1) ?? resultEvent;
      return {
        turn,
        step,
        callId: targetId,
        assistantEvent,
        toolCallBlockIndex,
        toolCallBlock,
        callEvent,
        resultEvent,
        prunedResults,
        effectiveResultEvent,
      };
    }
  }
  throw new ActionError('invalid-target', '未找到所属已落定回合的工具调用记录。', 404);
}

function parseToolArgumentsObject(raw) {
  if (typeof raw !== 'string') {
    throw new ActionError('invalid-arguments', '工具调用参数必须是 JSON 对象字符串。', 400);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ActionError('invalid-arguments', '工具调用参数不是合法的 JSON 格式。', 400);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new ActionError('invalid-arguments', '工具调用参数必须是合法的 JSON 对象。', 400);
  }
  return parsed;
}

function extractWorkdirFromArgs(rawArgs) {
  if (typeof rawArgs !== 'string') return undefined;
  try {
    const parsed = JSON.parse(rawArgs);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed.workdir === 'string'
      ? parsed.workdir
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Strip stale display snapshots (diff hunks, read line windows, search matches, web citations,
 * stopped flag) when tool call or result data changes so specialized UI cards never disagree
 * with the edited model-facing content, while preserving location anchors (`cwd`, and `path`
 * when call arguments are unchanged) so Terminal cards, image galleries, and file links stay intact.
 */
function sanitizeToolResultMeta(origMeta, { callChanged, workdirChanged }) {
  if (origMeta === undefined || origMeta === null || typeof origMeta !== 'object' || Array.isArray(origMeta)) {
    return undefined;
  }
  const kept = {};
  if (!workdirChanged && typeof origMeta.cwd === 'string' && origMeta.cwd.length > 0) {
    kept.cwd = origMeta.cwd;
  }
  if (!callChanged && typeof origMeta.path === 'string' && origMeta.path.length > 0) {
    kept.path = origMeta.path;
  }
  return Object.keys(kept).length > 0 ? Object.freeze(kept) : undefined;
}

function cloneAssistantWithToolCall(origMessage, blockIndex, nextName, nextArguments) {
  const origContent = Array.isArray(origMessage?.content) ? origMessage.content : [];
  const nextContent = origContent.map((candidate, index) => {
    const cloned = structuredClone(candidate);
    if (index === blockIndex && cloned && cloned.type === 'tool-call') {
      cloned.name = nextName;
      cloned.arguments = nextArguments;
    }
    return Object.freeze(cloned);
  });
  const sourceMeta = origMessage?.source && typeof origMessage.source === 'object'
    ? structuredClone(origMessage.source)
    : { kind: 'model', provider: 'unknown', model: 'unknown' };
  if (sourceMeta && typeof sourceMeta === 'object') {
    delete sourceMeta.replayState;
  }
  return Object.freeze({
    id: typeof origMessage?.id === 'string' && origMessage.id.length > 0 ? origMessage.id : crypto.randomUUID(),
    role: 'assistant',
    content: Object.freeze(nextContent),
    source: Object.freeze(sourceMeta),
  });
}

function rebuildToolResultContent(origContent, resultBlocks, resultText) {
  const orig = Array.isArray(origContent) ? origContent : [];
  if (Array.isArray(resultBlocks)) {
    const updatesByIndex = new Map();
    for (const patch of resultBlocks) {
      const candidate = orig[patch.blockIndex];
      if (candidate?.type !== 'text') {
        throw new ActionError('invalid-target', '所选工具结果内容块不是可编辑文本。', 400);
      }
      updatesByIndex.set(patch.blockIndex, patch.text);
    }
    const next = orig.map((candidate, index) => {
      if (updatesByIndex.has(index)) {
        return Object.freeze({ type: 'text', text: updatesByIndex.get(index) });
      }
      return Object.freeze(structuredClone(candidate));
    });
    return Object.freeze(next);
  }
  if (typeof resultText === 'string') {
    let replacedFirstText = false;
    const next = [];
    for (const candidate of orig) {
      if (candidate?.type === 'text') {
        if (!replacedFirstText) {
          next.push(Object.freeze({ type: 'text', text: resultText }));
          replacedFirstText = true;
        }
      } else if (candidate !== undefined) {
        next.push(Object.freeze(structuredClone(candidate)));
      }
    }
    if (!replacedFirstText && resultText.length > 0) {
      next.push(Object.freeze({ type: 'text', text: resultText }));
    }
    return Object.freeze(next);
  }
  return Object.freeze(orig.map((block) => Object.freeze(structuredClone(block))));
}

function buildUpdatedToolResultData(origData, { content, isError, error, meta }) {
  const origMessage = origData.message;
  const nextMessage = Object.freeze({
    ...structuredClone(origMessage),
    content,
    isError,
  });
  const nextData = {
    ...origData,
    message: nextMessage,
  };
  if (isError === true && error !== undefined) {
    nextData.error = structuredClone(error);
  } else {
    delete nextData.error;
  }
  if (meta !== undefined) {
    nextData.meta = structuredClone(meta);
  } else {
    delete nextData.meta;
  }
  return nextData;
}

function activeSurfaceSeqs(events) {
  const nodes = [];
  let hasReplace = false;
  for (const event of events) {
    if (!event) continue;
    const op = event.surfaceOp;
    if (op === 'append') {
      nodes.push(event.seq);
    } else if (op && typeof op === 'object' && op.op === 'replace') {
      hasReplace = true;
      const startIdx = nodes.indexOf(op.startSeq);
      const endIdx = nodes.indexOf(op.endSeq);
      if (startIdx !== -1 && endIdx !== -1 && startIdx <= endIdx) {
        nodes.splice(startIdx, endIdx - startIdx + 1, event.seq);
      }
    }
  }
  return { hasReplace, activeSeqs: new Set(nodes) };
}

function isShadowedByCompaction(events, seq) {
  const { hasReplace, activeSeqs } = activeSurfaceSeqs(events);
  if (!hasReplace) return false;
  return !activeSeqs.has(seq);
}

function compactionSummaryText(summaryBlocks) {
  if (!Array.isArray(summaryBlocks)) return '';
  return summaryBlocks
    .filter((b) => b?.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('');
}

function findCompactionPair(events, summarySeq) {
  let summaryEvent;
  if (summarySeq !== undefined) {
    const candidate = events[summarySeq];
    if (candidate?.type === 'compaction/summary' && candidate.seq === summarySeq) {
      summaryEvent = candidate;
    }
  } else {
    for (let index = events.length - 1; index >= 0; index -= 1) {
      if (events[index]?.type === 'compaction/summary') {
        summaryEvent = events[index];
        break;
      }
    }
  }
  if (summaryEvent === undefined) {
    throw new ActionError('invalid-target', '未找到对应的上下文压缩摘要记录。', 404);
  }
  const compactionId = summaryEvent.data?.compactionId;
  let checkpointEvent;
  for (let index = summaryEvent.seq + 1; index < events.length; index += 1) {
    const candidate = events[index];
    if (candidate?.type !== 'user/message' || candidate.surfaceOp?.op !== 'replace') continue;
    const refs = candidate.sourceEventSeqs;
    const byRef = Array.isArray(refs) && refs.includes(summaryEvent.seq);
    const byId = typeof compactionId === 'string' && compactionId.length > 0
      && candidate.data?.source?.kind === 'compaction'
      && candidate.data?.source?.compactionId === compactionId;
    if (byRef || byId) {
      checkpointEvent = candidate;
      break;
    }
  }
  if (checkpointEvent === undefined) {
    throw new ActionError('invalid-target', '未找到与该压缩摘要配对的检查点消息。', 404);
  }
  return { summaryEvent, checkpointEvent };
}

function reframeCheckpointContent(origContent, newSummaryText) {
  const blocks = Array.isArray(origContent) ? origContent : [];
  const first = blocks[0];
  const last = blocks.at(-1);
  const openBlock = first?.type === 'text' && typeof first.text === 'string' && first.text.includes('<compacted-summary>')
    ? Object.freeze({ type: 'text', text: first.text })
    : Object.freeze({ type: 'text', text: `${DEFAULT_CHECKPOINT_PREAMBLE}\n\n<compacted-summary>` });
  const closeBlock = last?.type === 'text' && typeof last.text === 'string' && last.text.includes('</compacted-summary>')
    ? Object.freeze({ type: 'text', text: last.text })
    : Object.freeze({ type: 'text', text: '</compacted-summary>' });
  return Object.freeze([
    openBlock,
    Object.freeze({ type: 'text', text: newSummaryText }),
    closeBlock,
  ]);
}

function estimateTextTokens(ctx, text) {
  const meter = ctx?.get?.('tokenMeter');
  if (typeof meter?.estimateMessage === 'function') {
    try {
      const value = meter.estimateMessage({
        id: 'estimate',
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text }],
      });
      if (Number.isFinite(value) && value >= 0) return Math.round(value);
    } catch {}
  }
  // CJK-aware fallback heuristic (~1.5 chars per token for CJK, ~4 for Latin).
  let units = 0;
  for (let i = 0; i < text.length; i += 1) {
    units += text.charCodeAt(i) > 0x2e7f ? 0.67 : 0.25;
  }
  return Math.max(1, Math.ceil(units));
}

function cloneAssistantMessage(origMessage, updatesByIndex, { preserveId = false } = {}) {
  const origContent = Array.isArray(origMessage?.content) ? origMessage.content : [];
  const hasToolCalls = origContent.some((block) => block?.type === 'tool-call');
  const nextContent = [];
  for (let index = 0; index < origContent.length; index += 1) {
    const candidate = origContent[index];
    if (!candidate) continue;
    if (updatesByIndex.has(index)) {
      const updatedText = updatesByIndex.get(index);
      if (candidate.type === 'reasoning') {
        if (updatedText.trim().length > 0) {
          nextContent.push(Object.freeze({ type: 'reasoning', text: updatedText }));
        }
        continue;
      }
      if (candidate.type === 'text') {
        if (!hasToolCalls || updatedText.trim().length > 0) {
          nextContent.push(Object.freeze({ type: 'text', text: updatedText }));
        }
        continue;
      }
    }
    if (candidate.type === 'reasoning' || candidate.type === 'text') {
      nextContent.push(Object.freeze({ type: candidate.type, text: candidate.text }));
    } else {
      nextContent.push(Object.freeze(structuredClone(candidate)));
    }
  }
  const hasVisibleContent = nextContent.some((b) =>
    (b.type === 'text' || b.type === 'reasoning') ? b.text.trim().length > 0 : true);
  if (!hasVisibleContent) {
    throw new ActionError('empty-text', '编辑后的回复与思考内容不能全部为空。', 400);
  }
  const sourceMeta = origMessage?.source && typeof origMessage.source === 'object'
    ? structuredClone(origMessage.source)
    : { kind: 'model', provider: 'unknown', model: 'unknown' };
  if (sourceMeta && typeof sourceMeta === 'object') {
    // Drop signature/replay metadata when modifying assistant text or reasoning so
    // upstream adapters degrade cleanly to provider-neutral serialization.
    delete sourceMeta.replayState;
  }
  return Object.freeze({
    id: preserveId && typeof origMessage?.id === 'string' && origMessage.id.length > 0
      ? origMessage.id
      : crypto.randomUUID(),
    role: 'assistant',
    content: Object.freeze(nextContent),
    source: Object.freeze(sourceMeta),
  });
}

function userText(message) {
  return message.content.filter((block) => block.type === 'text').map((block) => block.text).join('\n');
}

function cloneUser(message, content = structuredClone(message.content)) {
  return Object.freeze({
    id: crypto.randomUUID(),
    role: 'user',
    content: Object.freeze(content),
    source: Object.freeze({ kind: 'user' }),
  });
}

function replaceTextBlock(content, blockIndex, text) {
  const block = content[blockIndex];
  if (block?.type !== 'text') throw new Error('所选内容块不是可编辑文本。');
  return content.map((candidate, index) => index === blockIndex ? { ...candidate, text } : structuredClone(candidate));
}

/* ---------------------------------------------------------------- planning -- */

function pairVersionEffect(sourceSessionId, effect) {
  return {
    schemaVersion: MESSAGE_TREE_SCHEMA,
    effect: { ...effect, id: crypto.randomUUID() },
    inverse: { kind: 'restore-version', sessionId: sourceSessionId },
  };
}

/** Edit a user message: either preserve following history in-place or rewind & regenerate. */
function editPlan(operation, turns) {
  const turn = turns.find((candidate) => operation.eventSeq > candidate.startSeq && operation.eventSeq < candidate.endSeq);
  if (turn === undefined) throw new ActionError('invalid-target', '所选消息不属于已落定回合。');
  if (turn.user === undefined || turn.user.seq !== operation.eventSeq) {
    throw new ActionError('invalid-target', '所选消息不是用户消息。');
  }
  const before = turn.user.data.content[operation.blockIndex];
  if (before?.type !== 'text') throw new ActionError('invalid-target', '所选用户消息块不是文本。');
  if (operation.preserveFollowing === true) {
    const nextContent = replaceTextBlock(turn.user.data.content, operation.blockIndex, operation.text);
    return {
      action: 'edit',
      preserveFollowing: true,
      boundary: turn.startSeq - 1,
      firstRewrittenSeq: turn.user.seq,
      replacements: new Map([
        [turn.user.seq, (orig) => ({
          ...orig,
          data: {
            ...orig.data,
            content: nextContent,
          },
        })],
      ]),
      version: pairVersionEffect(operation.sessionId, {
        operation: 'edit',
        targetTurn: turn.turn,
        targetEventSeq: turn.user.seq,
        before: before.text,
        after: operation.text,
      }),
      queuedUsers: [],
    };
  }
  const edited = cloneUser(turn.user.data, replaceTextBlock(turn.user.data.content, operation.blockIndex, operation.text));
  return {
    action: 'edit',
    preserveFollowing: false,
    boundary: turn.startSeq - 1,
    version: pairVersionEffect(operation.sessionId, {
      operation: 'edit',
      targetTurn: turn.turn,
      targetEventSeq: turn.user.seq,
      before: before.text,
      after: operation.text,
    }),
    queuedUsers: [edited],
  };
}

/** Edit an assistant reply / reasoning chain: preserve following history by default, or truncate when requested. */
function assistantEditPlan(operation, events) {
  const steps = closedAssistantSteps(events);
  const target = operation.eventSeq !== undefined
    ? steps.find((candidate) => candidate.event.seq === operation.eventSeq)
    : [...steps].reverse().find((candidate) => candidate.event.data?.message?.id === operation.messageId);
  if (target === undefined) {
    throw new ActionError('invalid-target', '未找到所属已落定回合的助手回复。');
  }
  const message = target.event.data?.message;
  const origContent = Array.isArray(message?.content) ? message.content : [];
  const hasToolCalls = origContent.some((block) => block?.type === 'tool-call');
  const preserveFollowing = operation.preserveFollowing !== false;
  if (!preserveFollowing && hasToolCalls) {
    throw new ActionError('invalid-target', '暂不支持截断包含工具调用的中间步骤，仅支持保留后续对话原地编辑。');
  }
  const boundary = target.event.seq - 1;
  if (boundary < 0 || events[boundary]?.seq !== boundary) {
    throw new ActionError('invalid-target', '助手回复前序边界不完整，无法安全截断。');
  }
  const updatesByIndex = new Map();
  for (const patch of operation.blocks) {
    const block = origContent[patch.blockIndex];
    if (block?.type !== 'text' && block?.type !== 'reasoning') {
      throw new ActionError('invalid-target', '所选回复内容块不支持编辑。');
    }
    updatesByIndex.set(patch.blockIndex, patch.text);
  }
  const editedMessage = cloneAssistantMessage(message, updatesByIndex, { preserveId: preserveFollowing });
  if (preserveFollowing) {
    return {
      action: 'edit-assistant',
      preserveFollowing: true,
      boundary,
      firstRewrittenSeq: target.event.seq,
      replacements: new Map([
        [target.event.seq, (orig) => ({
          ...orig,
          data: {
            ...orig.data,
            message: editedMessage,
            stream: [],
          },
        })],
      ]),
      step: target.step,
      targetMessageId: message?.id,
      turnReason: target.turn.reason,
      replacementMessage: editedMessage,
      version: pairVersionEffect(operation.sessionId, {
        operation: 'edit-assistant',
        targetTurn: target.turn.turn,
        targetEventSeq: target.event.seq,
        before: assistantPreview(origContent),
        after: assistantPreview(editedMessage.content),
      }),
      queuedUsers: [],
    };
  }
  return {
    action: 'edit-assistant',
    preserveFollowing: false,
    boundary,
    step: target.step,
    targetMessageId: message?.id,
    turnReason: target.turn.reason,
    replacementMessage: editedMessage,
    version: pairVersionEffect(operation.sessionId, {
      operation: 'edit-assistant',
      targetTurn: target.turn.turn,
      targetEventSeq: target.event.seq,
      before: assistantPreview(origContent),
      after: assistantPreview(editedMessage.content),
    }),
    queuedUsers: [],
  };
}

/** Edit a recorded compaction summary & its checkpoint message while preserving all subsequent turns. */
function compactionEditPlan(operation, events) {
  if (typeof operation.text !== 'string' || operation.text.trim().length === 0) {
    throw new ActionError('empty-text', '压缩摘要内容不能为空。', 400);
  }
  const { summaryEvent, checkpointEvent } = findCompactionPair(events, operation.summarySeq);
  const beforeText = compactionSummaryText(summaryEvent.data?.summary);
  const nextSummaryBlocks = Object.freeze([Object.freeze({ type: 'text', text: operation.text })]);
  const nextCheckpointContent = reframeCheckpointContent(checkpointEvent.data?.content, operation.text);
  const firstRewrittenSeq = Math.min(summaryEvent.seq, checkpointEvent.seq);
  return {
    action: 'edit-compaction',
    preserveFollowing: true,
    boundary: Math.max(-1, firstRewrittenSeq - 1),
    firstRewrittenSeq,
    replacements: new Map([
      [summaryEvent.seq, (orig) => ({
        ...orig,
        data: {
          ...orig.data,
          summary: nextSummaryBlocks,
        },
      })],
      [checkpointEvent.seq, (orig) => ({
        ...orig,
        data: {
          ...orig.data,
          content: nextCheckpointContent,
        },
      })],
    ]),
    version: pairVersionEffect(operation.sessionId, {
      operation: 'edit-compaction',
      targetTurn: 0,
      targetEventSeq: summaryEvent.seq,
      before: beforeText,
      after: operation.text,
    }),
    queuedUsers: [],
  };
}

/** Regenerate a turn: rewind to before it, queue the original prompt again. */
function retryPlan(sessionId, turnNumber, turns) {
  const turn = turns.find((candidate) => candidate.turn === turnNumber);
  if (turn?.user === undefined) throw new ActionError('invalid-target', '所选回合没有可重放的用户输入。');
  return {
    action: 'retry',
    preserveFollowing: false,
    boundary: turn.startSeq - 1,
    version: pairVersionEffect(sessionId, {
      operation: 'retry',
      targetTurn: turn.turn,
      targetEventSeq: turn.user.seq,
      before: userText(turn.user.data),
    }),
    queuedUsers: [cloneUser(turn.user.data)],
  };
}

/** Edit a recorded tool call's name/arguments and/or result content/error state while preserving all subsequent history. */
function toolEditPlan(operation, events) {
  const target = findToolCallRecord(events, operation.callId);
  const origName = typeof target.toolCallBlock.name === 'string' ? target.toolCallBlock.name : (target.callEvent?.data?.name ?? '');
  const origArguments = typeof target.toolCallBlock.arguments === 'string'
    ? target.toolCallBlock.arguments
    : (typeof target.callEvent?.data?.arguments === 'string' ? target.callEvent.data.arguments : '{}');

  const nextName = operation.name !== undefined ? operation.name.trim() : origName;
  if (nextName.length === 0) {
    throw new ActionError('invalid-arguments', '工具名称不能为空。', 400);
  }

  let nextArguments = origArguments;
  let argumentsChanged = false;
  if (operation.arguments !== undefined && operation.arguments !== origArguments) {
    const parsed = parseToolArgumentsObject(operation.arguments);
    const canonical = JSON.stringify(parsed);
    if (canonical !== origArguments) {
      nextArguments = canonical;
      argumentsChanged = true;
    }
  }
  const nameChanged = nextName !== origName;
  const callChanged = nameChanged || argumentsChanged;

  const wantsResultEdit = operation.resultBlocks !== undefined
    || operation.resultText !== undefined
    || operation.isError !== undefined;
  if (wantsResultEdit && target.resultEvent === undefined) {
    throw new ActionError('invalid-target', '该工具调用没有对应的执行结果记录，无法编辑结果。', 404);
  }

  const replacements = new Map();
  const touchedSeqs = [];

  if (callChanged) {
    const editedAssistant = cloneAssistantWithToolCall(
      target.assistantEvent.data.message,
      target.toolCallBlockIndex,
      nextName,
      nextArguments,
    );
    replacements.set(target.assistantEvent.seq, (orig) => ({
      ...orig,
      data: {
        ...orig.data,
        message: editedAssistant,
        stream: [],
      },
    }));
    touchedSeqs.push(target.assistantEvent.seq);

    if (target.callEvent !== undefined) {
      replacements.set(target.callEvent.seq, (orig) => ({
        ...orig,
        data: {
          ...orig.data,
          name: nextName,
          arguments: nextArguments,
        },
      }));
      touchedSeqs.push(target.callEvent.seq);
    }
  }

  let beforeResultContent = target.resultEvent?.data?.message?.content ?? [];
  let afterResultContent = beforeResultContent;

  if (target.resultEvent !== undefined) {
    const origResultData = target.resultEvent.data;
    const origResultMsg = origResultData.message;
    const origIsError = origResultMsg.isError === true;
    const nextIsError = operation.isError !== undefined ? operation.isError : origIsError;
    const nextContent = (operation.resultBlocks !== undefined || operation.resultText !== undefined)
      ? rebuildToolResultContent(origResultMsg.content, operation.resultBlocks, operation.resultText)
      : Object.freeze((Array.isArray(origResultMsg.content) ? origResultMsg.content : []).map((b) => Object.freeze(structuredClone(b))));
    afterResultContent = nextContent;

    const contentChanged = JSON.stringify(nextContent) !== JSON.stringify(origResultMsg.content ?? []);
    const effectiveContentChanged = target.prunedResults.length > 0
      && JSON.stringify(nextContent) !== JSON.stringify(target.effectiveResultEvent?.data?.message?.content ?? []);
    const isErrorChanged = nextIsError !== origIsError;
    const shouldUpdateResult = contentChanged || effectiveContentChanged || isErrorChanged || callChanged;

    if (shouldUpdateResult) {
      const workdirChanged = argumentsChanged
        && extractWorkdirFromArgs(origArguments) !== extractWorkdirFromArgs(nextArguments);
      const nextMeta = sanitizeToolResultMeta(origResultData.meta, { callChanged, workdirChanged });
      const nextError = nextIsError ? origResultData.error : undefined;

      replacements.set(target.resultEvent.seq, (orig) => ({
        ...orig,
        data: buildUpdatedToolResultData(orig.data, {
          content: nextContent,
          isError: nextIsError,
          error: nextError,
          meta: nextMeta,
        }),
      }));
      touchedSeqs.push(target.resultEvent.seq);

      // Keep every downstream compaction-tool-result-pruner replacement in strict
      // metadata equality with the append-origin tool/result (Session surface
      // assertToolResultRewrite invariant) and propagate the user-edited content
      // to the active model surface.
      for (const pruned of target.prunedResults) {
        replacements.set(pruned.seq, (orig) => ({
          ...orig,
          data: buildUpdatedToolResultData(orig.data, {
            content: nextContent,
            isError: nextIsError,
            error: nextError,
            meta: nextMeta,
          }),
        }));
        touchedSeqs.push(pruned.seq);
      }
    }
  }

  const firstRewrittenSeq = touchedSeqs.length > 0
    ? Math.min(...touchedSeqs)
    : target.assistantEvent.seq;
  return {
    action: 'edit-tool',
    preserveFollowing: true,
    boundary: Math.max(-1, firstRewrittenSeq - 1),
    firstRewrittenSeq,
    replacements,
    version: pairVersionEffect(operation.sessionId, {
      operation: 'edit-tool',
      targetTurn: target.turn.turn,
      targetEventSeq: target.resultEvent?.seq ?? target.callEvent?.seq ?? target.assistantEvent.seq,
      callId: target.callId,
      toolName: nextName,
      before: toolCallPreview(origName, origArguments, beforeResultContent),
      after: toolCallPreview(nextName, nextArguments, afterResultContent),
    }),
    queuedUsers: [],
  };
}

function planOperation(operation, events) {
  const turns = closedTurns(events);
  switch (operation.action) {
    case 'edit': return editPlan(operation, turns);
    case 'retry': return retryPlan(operation.sessionId, operation.turn, turns);
    case 'edit-assistant': return assistantEditPlan(operation, events);
    case 'edit-tool': return toolEditPlan(operation, events);
    case 'edit-compaction': return compactionEditPlan(operation, events);
  }
}

/* -------------------------------------------------------- branch creation -- */

function agentOptions(events, fallback) {
  const config = events.findLast((event) => event.type === 'request/header')?.data.header.config;
  const provider = config?.provider ?? fallback?.provider;
  const model = config?.model ?? fallback?.model;
  if (provider === undefined || provider.length === 0 || model === undefined || model.length === 0) {
    throw new Error('无法从会话历史解析模型路由。');
  }
  const maxTokens = config?.maxTokens ?? fallback?.maxTokens;
  const reasoningEffort = config?.reasoningEffort ?? fallback?.reasoningEffort;
  return { provider, model, ...maxTokens === undefined ? {} : { maxTokens },
    ...reasoningEffort === undefined ? {} : { reasoningEffort } };
}

async function withSourceAgent(ctx, sessionId, operation) {
  let handle;
  let agent = ctx.agents.get(sessionId);
  if (agent === undefined) {
    const snapshot = await readSessionRecord(ctx, sessionId);
    // Imported history has no request/header. Use the host's current default
    // only in that case; native histories keep their recorded route and controls.
    const fallback = snapshot.events.some((event) => event.type === 'request/header')
      ? undefined : ctx.get('agentDefaultModel')?.currentSelection();
    handle = await ctx.agents.resume({
      resumeSessionId: sessionId,
      agentOptions: agentOptions(snapshot.events, fallback),
    });
    agent = handle.agent;
  }
  try {
    return await agent.runMaintenance(async () => operation(agent));
  } finally {
    await handle?.dispose();
  }
}

function inheritedSeed(source, boundary) {
  if (boundary === -1) return [];
  const boundaryEvent = source.events[boundary];
  if (boundary < 0 || boundaryEvent === undefined || boundaryEvent.seq !== boundary) {
    throw new Error('分支边界不是连续会话事件。');
  }
  return source.events.slice(0, boundary + 1);
}

function hasSessionDataApi(ctx) {
  return typeof ctx.get('sessionData')?.create === 'function'
    && typeof ctx.agents?.createFromData === 'function';
}

function canReserveDeletion(persistence) {
  if (typeof persistence?.capabilities !== 'function' || typeof persistence?.reserveDeletion !== 'function') {
    return false;
  }
  try {
    return persistence.capabilities()?.delete === true;
  } catch {
    return false;
  }
}

function canPurgePersistence(persistence) {
  return canReserveDeletion(persistence) || typeof persistence?.remove === 'function';
}

function buildSeedWithTail(sourceEvents, boundary, tail) {
  if (boundary < 0) {
    return tail.map((event, index) => ({ ...event, seq: index }));
  }
  if (typeof hostBuildForkSeed === 'function') {
    const built = hostBuildForkSeed(sourceEvents, boundary, { tail });
    // Legacy @deepseek-ai/dsh-session ignores the 3rd options arg and omits tail events.
    const tailOk = tail.length === 0
      || built.some((event) => event.seq > boundary && event.type === tail[0].type);
    if (tailOk) return built;
  }
  const prefix = sourceEvents.slice(0, boundary + 1);
  let nextSeq = boundary + 1;
  prefix.push({
    type: 'session/end-seed',
    seq: nextSeq++,
    time: sourceEvents[boundary].time,
    data: { inherited: true },
  });
  for (const event of tail) {
    prefix.push({ ...event, seq: nextSeq++ });
  }
  return prefix;
}

function buildPreservedSeedEvents(sourceEvents, replacements, tail) {
  const rewritten = sourceEvents.map((event) => {
    const transform = replacements.get(event.seq);
    return transform === undefined ? event : transform(event);
  });
  const lastSeq = rewritten.length - 1;
  if (lastSeq < 0) return [];
  if (typeof hostBuildForkSeed === 'function') {
    const built = hostBuildForkSeed(rewritten, lastSeq, { tail });
    if (tail.length === 0 || built.some((e) => e.type === tail[0].type && e.seq > lastSeq)) {
      return built;
    }
  }
  const result = rewritten.slice();
  let nextSeq = result.length;
  result.push({
    type: 'session/end-seed',
    seq: nextSeq++,
    time: rewritten[lastSeq].time,
    data: { inherited: true },
  });
  for (const event of tail) {
    result.push({ ...event, seq: nextSeq++ });
  }
  return result;
}

function versionSeed(source, plan, childId, { useSessionData = false } = {}) {
  if (plan.preserveFollowing === true && plan.replacements instanceof Map) {
    if (source.events.length === 0) throw new ActionError('invalid-target', '会话日志为空，无法原地重写。');
    const now = Date.now();
    const tail = plan.omitVersionMarker ? [] : [{
      type: 'message-tree/version',
      time: now,
      data: { ...plan.version, sessionId: childId },
      ignorable: true,
    }];
    const events = buildPreservedSeedEvents(source.events, plan.replacements, tail);
    // Modern persistence backends read [0..endSeq) from the parent's stored log
    // whenever parentSource is supplied and require inheritedEventCount === endSeq.
    // Rewritten histories omit parentSource so the rewritten events are stored verbatim.
    const parentSourceEndSeq = useSessionData
      ? undefined
      : Math.min(plan.firstRewrittenSeq ?? 0, source.persistedEventCount);
    return {
      events,
      inheritedLength: source.events.length,
      parentSourceEndSeq,
    };
  }
  if (plan.action === 'edit-assistant') {
    inheritedSeed(source, plan.boundary);
    const now = Date.now();
    const tail = [
      {
        type: 'assistant/message',
        time: now,
        surfaceOp: 'append',
        data: {
          turn: plan.version.effect.targetTurn,
          step: plan.step,
          message: plan.replacementMessage,
          stream: [],
        },
      },
      {
        type: 'step/end',
        time: now,
        data: { turn: plan.version.effect.targetTurn, step: plan.step },
      },
      {
        type: 'turn/end',
        time: now,
        data: { turn: plan.version.effect.targetTurn, reason: plan.turnReason ?? { kind: 'completed' } },
      },
      ...plan.omitVersionMarker ? [] : [{
        type: 'message-tree/version',
        time: now,
        data: { ...plan.version, sessionId: childId },
        ignorable: true,
      }],
    ];
    const endSeq = plan.boundary + 1;
    return {
      events: buildSeedWithTail(source.events, plan.boundary, tail),
      inheritedLength: endSeq,
      parentSourceEndSeq: useSessionData && endSeq > source.persistedEventCount ? undefined : endSeq,
    };
  }
  if (useSessionData) {
    inheritedSeed(source, plan.boundary);
    const now = Date.now();
    const tail = plan.omitVersionMarker ? [] : [{
      type: 'message-tree/version',
      time: now,
      data: { ...plan.version, sessionId: childId },
      ignorable: true,
    }];
    const endSeq = plan.boundary + 1;
    return {
      events: buildSeedWithTail(source.events, plan.boundary, tail),
      inheritedLength: endSeq,
      parentSourceEndSeq: endSeq > 0 && endSeq <= source.persistedEventCount ? endSeq : undefined,
    };
  }
  const events = inheritedSeed(source, plan.boundary);
  const inheritedLength = events.length;
  if (!plan.omitVersionMarker) {
    events.push({
      type: 'message-tree/version',
      seq: events.length,
      time: Date.now(),
      // Ownership is explicit: modern DSH requires the entire constructor seed
      // to be inherited, so log position alone cannot identify our own marker.
      data: { ...plan.version, sessionId: childId },
      // Plugin event types live outside the harness vocabulary; without this
      // marker the read path refuses to interpret the whole session log.
      ignorable: true,
    });
  }
  return {
    events,
    inheritedLength: typeof source.header.isSeeded === 'boolean' ? events.length : inheritedLength,
    parentSourceEndSeq: Math.min(plan.boundary + 1, source.persistedEventCount),
  };
}

function sessionPreset(session) {
  for (let index = session.events.length - 1; index >= 0; index -= 1) {
    const event = session.events[index];
    if (event?.type === 'agent-preset/selected') return event.data.agentPreset;
  }
  return session.header.agentPreset;
}

async function loadSessionRecord(ctx, sessionId) {
  return readSessionRecord(ctx, sessionId);
}

function sessionRecordId(session) {
  return session.header?.id ?? session.id;
}

function sessionTargetTurn(session) {
  return ownVersionEvent(session)?.effect.targetTurn;
}

/**
 * Repeated edits of the same message must hang off the original, not off
 * the previous edit. Walk the parent chain and stop at the first session
 * that is not itself a version of `targetTurn` (or, for assistant-reply
 * edits, stop before any user-prompt edit so revised prompts are preserved).
 */
async function resolveAttachSession(ctx, sourceSession, targetTurn, action = 'edit') {
  const nodes = new Map();
  let session = sourceSession;
  const seen = new Set();
  while (session) {
    const id = sessionRecordId(session);
    if (id === undefined || seen.has(id)) break;
    seen.add(id);
    let own;
    try {
      own = ownVersionEvent(session);
    } catch {
      own = undefined;
    }
    const targetForWalk = action === 'edit-assistant' && own?.effect?.operation !== 'edit-assistant'
      ? undefined
      : own?.effect?.targetTurn;
    nodes.set(id, {
      targetTurn: targetForWalk,
      parentSessionId: session.header.parentSession,
      session,
    });
    const parentId = session.header.parentSession;
    if (parentId === undefined || nodes.has(parentId)) break;
    try {
      session = await loadSessionRecord(ctx, parentId);
    } catch {
      // A purged or manually deleted ancestor stops the walk at the deepest survivor.
      break;
    }
  }
  const byId = new Map([...nodes].map(([id, node]) => [id, {
    targetTurn: node.targetTurn,
    parentSessionId: node.parentSessionId,
  }]));
  const attachId = attachParentId(byId, sessionRecordId(sourceSession), targetTurn);
  return nodes.get(attachId)?.session ?? sourceSession;
}

async function hasSurvivingChildren(ctx, sessionId) {
  try {
    const records = await ctx.sessionQuery?.listSessions?.();
    if (!Array.isArray(records)) return false;
    return records.some((record) => record?.header?.id !== sessionId
      && !ownedSession(record.header)
      && record?.header?.parentSession === sessionId);
  } catch {
    return false;
  }
}

async function survivingRecord(ctx, sessionId) {
  if (!sessionId) return false;
  if (ctx.sessions?.get?.(sessionId) !== undefined) return true;
  try {
    await loadSessionRecord(ctx, sessionId);
    return true;
  } catch {
    return false;
  }
}

/** A refusal the client can explain in the user's language. */
class ContextWindowError extends Error {
  constructor(tokens, window) {
    super(`这条消息连同之前的对话约 ${tokens} token，超过模型 ${window} token 的上下文窗口，新版本将无法回复。请编辑或重试更早的消息。`);
    this.code = 'context-window';
    this.tokens = tokens;
    this.window = window;
  }
}

/** Whether this host offers what measuring a branch before creating it needs. */
function canMeasureBranch(ctx) {
  const meter = ctx.get('tokenMeter');
  return typeof ctx.sessions?.prepare === 'function' && typeof meter?.measure === 'function'
    && typeof meter.estimateMessage === 'function' && typeof ctx.get('llm')?.resolveModelInfo === 'function';
}

/**
 * Refuse a branch whose history cannot fit its model's context window.
 *
 * A version inherits all history before the edited turn. Late in a long
 * conversation that prefix can approach or pass the routed model's window (a
 * compaction written inside the edited turn is cut off with it). Below the
 * window, DSH rescues the branch: it compacts it at the first step, before the
 * edited prompt is sent, so the output a request reserves is not counted here.
 * Past the window itself the edited prompt cannot be sent with that history;
 * the issue reported, and testing reproduced, branches whose compaction then
 * failed too, so every turn of them failed. Measure the exact seed with DSH's
 * own token meter on an unstored session before anything is created, so a
 * refusal leaves no session behind.
 *
 * @returns true when the branch was measured and fits; false when this host
 *   cannot measure it, which keeps the previous behaviour.
 * @throws {ContextWindowError} when the history and prompt exceed the window.
 */
async function branchFits(ctx, draft, plan, options) {
  if (!canMeasureBranch(ctx)) return false;
  const meter = ctx.get('tokenMeter');
  let tokens;
  let window;
  try {
    const info = await ctx.get('llm').resolveModelInfo(options.provider, options.model);
    window = info?.context?.contextWindow;
    if (!Number.isSafeInteger(window) || window <= 0) return false;
    const session = prepareUnstoredSession(ctx, `session-${crypto.randomUUID()}`, {
      seed: draft.seed.events,
      meta: draft.meta,
      inheritedEventCount: draft.seedOptions.inheritedEventCount,
      formatVersion: draft.formatVersion,
    });
    tokens = meter.measure(session).totalTokens
      + plan.queuedUsers.reduce((sum, message) => sum + meter.estimateMessage(message), 0);
  } catch (error) {
    // Measurement is advisory: the model request stays guarded by DSH itself.
    return false;
  }
  if (!Number.isFinite(tokens)) return false;
  if (tokens > window) throw new ContextWindowError(Math.round(tokens), window);
  return true;
}

/** Plan a version of `record`: its rewind/replacement point, model route, and lineage. */
async function planVersion(ctx, record, operation, fallbackOptions, { forPreflight = false } = {}) {
  const plan = planOperation(operation, record.events);
  const options = agentOptions(record.events, fallbackOptions);
  const attach = plan.preserveFollowing === true
    ? record
    : await resolveAttachSession(ctx, record, plan.version.effect.targetTurn, operation.action);
  if (sessionRecordId(attach) !== record.id) {
    if (operation.action === 'edit-assistant') {
      const candidateSteps = closedAssistantSteps(attach.events)
        .filter((candidate) => candidate.turn.turn === plan.version.effect.targetTurn);
      const target = candidateSteps.at(-1);
      if (target === undefined) throw new ActionError('invalid-target', '无法在父会话上定位同一助手回复。');
      const content = target.event.data?.message?.content;
      if (Array.isArray(content) && content.some((block) => block?.type === 'tool-call')) {
        throw new ActionError('invalid-target', '父会话目标回复包含工具调用，无法跨分支挂载。');
      }
      plan.boundary = target.event.seq - 1;
      plan.step = target.step;
      plan.turnReason = target.turn.reason;
      plan.version.effect.targetEventSeq = target.event.seq;
      plan.version.effect.before = assistantPreview(content);
      plan.version.inverse.sessionId = sessionRecordId(attach);
    } else {
      const turn = closedTurns(attach.events).find((candidate) => candidate.turn === plan.version.effect.targetTurn);
      if (turn === undefined) throw new ActionError('invalid-target', '无法在父会话上定位同一回合。');
      plan.boundary = turn.startSeq - 1;
      plan.version.inverse.sessionId = sessionRecordId(attach);
    }
  }
  const retire = operation.retire ?? DEFAULT_RETIRE_MODE;
  const attachId = sessionRecordId(attach);
  const sourceId = record.id;
  plan.lineageParentId = attachId;
  plan.omitVersionMarker = false;
  if (!forPreflight && retire === 'purge' && attachId === sourceId
    && canPurgePersistence(ctx.get('sessionPersistence'))) {
    const hasChildren = await hasSurvivingChildren(ctx, sourceId);
    if (!hasChildren) {
      const parentId = record.header.parentSession;
      if (parentId !== undefined && await survivingRecord(ctx, parentId)) {
        plan.lineageParentId = parentId;
        plan.version.inverse.sessionId = parentId;
        let sourceTarget;
        try { sourceTarget = sessionTargetTurn(record); } catch { sourceTarget = undefined; }
        if (typeof sourceTarget === 'number') plan.version.effect.targetTurn = sourceTarget;
      } else {
        plan.lineageParentId = undefined;
        plan.omitVersionMarker = true;
      }
    }
  }
  return { plan, options, attach };
}

/** Which branch of which route a fit check measured. */
function fitKey(attach, plan, options) {
  return JSON.stringify([sessionRecordId(attach), plan.boundary, options.provider, options.model]);
}

/**
 * Check the fit before stopping replies still being generated, so a refused
 * edit or retry leaves them running. The source's prefix up to the edited turn
 * cannot change while that turn stays closed, so the later creation reuses the
 * result for the same branch instead of measuring a long history twice.
 * @returns the key of the branch it measured, or undefined when it could not.
 */
async function preflightFit(ctx, sourceId, operation) {
  if (!canMeasureBranch(ctx)) return undefined;
  try {
    const record = await readSessionRecord(ctx, sourceId);
    const fallback = ctx.agents.get(sourceId)?.options
      ?? (record.events.some((event) => event.type === 'request/header')
        ? undefined : ctx.get('agentDefaultModel')?.currentSelection());
    const { plan, options, attach } = await planVersion(ctx, record, operation, fallback, { forPreflight: true });
    const draft = versionDraft(attach, plan, `session-${crypto.randomUUID()}`, undefined, {
      useSessionData: hasSessionDataApi(ctx),
    });
    if (await branchFits(ctx, draft, plan, options)) return fitKey(attach, plan, options);
  } catch (error) {
    if (error instanceof ContextWindowError) throw error;
    // Anything else surfaces from the creation path itself.
  }
  return undefined;
}

/** The seed and creation metadata a version of `source` is created from. */
function versionDraft(source, plan, childId, agentPreset, { useSessionData = false } = {}) {
  const seed = versionSeed(source, plan, childId, { useSessionData });
  const unseededModern = useSessionData
    && typeof source.header.isSeeded === 'boolean'
    && seed.inheritedLength === 0
    && seed.events.length > 0;
  const seedOptions = unseededModern
    ? { inheritedEventCount: 0, meta: { isSeeded: false } }
    : branchSeedOptions(source, seed.inheritedLength);
  const meta = {
    ...source.header.cwd === undefined ? {} : { cwd: source.header.cwd },
    ...plan.lineageParentId === undefined ? {} : { parentSession: plan.lineageParentId },
    ...seedOptions.meta,
    ...agentPreset === undefined ? {} : { agentPreset },
  };
  const parentSource = seed.parentSourceEndSeq === undefined
    ? undefined
    : { sessionId: source.id, endSeq: seed.parentSourceEndSeq };
  return { seed, seedOptions, meta, parentSource, formatVersion: source.header.version };
}

async function createVersionAgent(ctx, source, childId, plan, options, measured = false) {
  const presets = ctx.get('agentPresets');
  const presetId = sessionPreset(source);
  let agentPreset;
  // Match DSH's resume path: a missing preset selects the configured default,
  // which supplies the branch's persona, instructions and tools.
  if (presets !== undefined) {
    const resolved = (await presets.resolve(presetId)).id;
    agentPreset = resolved;
  }
  const setup = async (agentCtx, agent) => {
    // Truncating mid-turn/before-turn also rewinds before the durable inbox claim.
    // Clear BOTH inherited queues before publication can start the agent. The
    // original input and any queued follow-ups must not run in the new branch.
    agent?.inbox?.clear();
    if (agentPreset !== undefined) await presets.mount(agentCtx, agentPreset);
  };
  const useSessionData = hasSessionDataApi(ctx);
  const draft = versionDraft(source, plan, childId, agentPreset, { useSessionData });
  if (!measured && plan.preserveFollowing !== true) await branchFits(ctx, draft, plan, options);
  let child;
  if (useSessionData) {
    if (draft.parentSource !== undefined) {
      const liveParent = ctx.sessions.get(source.id);
      if (liveParent !== undefined) await ctx.sessions.flush(liveParent);
    }
    const data = await ctx.get('sessionData').create(childId, draft.meta, {
      seed: draft.seed.events,
      ...draft.seedOptions.inheritedEventCount === undefined ? {} : { inheritedEventCount: draft.seedOptions.inheritedEventCount },
      ...draft.parentSource === undefined ? {} : { parentSource: draft.parentSource },
    });
    // Ownership of `data` transfers on entry to createFromData even when it rejects.
    child = await ctx.agents.createFromData(data, {
      agentOptions: options,
      setup,
    });
  } else {
    child = await ctx.agents.create({
      sessionId: childId,
      seed: draft.seed.events,
      ...draft.parentSource === undefined ? {} : { parentSource: draft.parentSource },
      ...draft.seedOptions,
      meta: draft.meta,
      agentOptions: options,
      setup,
    });
  }
  try {
    await ctx.sessions.flush(child.agent.session);
    return child;
  } catch (error) {
    await child.dispose();
    throw error;
  }
}

/**
 * A version is the same conversation. Its inherited prefix carries the title
 * as it stood at the branch point, so a name the user gave the conversation
 * after that point is missing from it. Carry that rename, whether or not
 * versions are grouped in the sidebar. Automatic titles describe the later
 * conversation and stay with it.
 */
function renamedTitle(parent, boundary) {
  const event = parent.events.findLast((candidate) => candidate.type === 'session/title');
  return event !== undefined && event.seq > boundary && event.data?.source?.kind === 'user'
    && typeof event.data.title === 'string' ? event.data.title : undefined;
}

async function recoverOperation(inverses) {
  const failures = [];
  for (const inverse of inverses.reverse()) {
    try {
      await inverse();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, '版本操作恢复失败。');
}

/**
 * Stop a still-running turn on `sessionId` so an edit can fork away from it.
 *
 * Two reasons this is needed. Editing forks from the source session but does
 * not stop it, so the superseded turn keeps streaming and keeps spending
 * tokens. And `runMaintenance` throws outright unless the agent is idle, which
 * is why editing was blocked while a turn was live at all.
 *
 * Cancelling the parent is also what stops its subagents: a subagent session is
 * fenced from the ordinary cancel path ("owned by subagent routing"), but the
 * subtree is owned by the parent's fiber and unwinds with it.
 *
 * `cancel` only signals the abort; `whenIdle` waits for the phase to actually
 * settle, without which the `runMaintenance` that follows can still throw.
 */
async function stopRunningTurn(ctx, sessionId) {
  const agent = ctx.agents.get(sessionId);
  if (agent === undefined) return false;
  try {
    agent.cancel({ kind: 'user' });
    await agent.whenIdle();
    return true;
  } catch (error) {
    // An agent that was already finishing is not an error for our purposes:
    // the goal is only that it is no longer running.
    return false;
  }
}

/** Archived session ids, as a Set; empty when the registry cannot say. */
function archivedSessionIdSet(ctx) {
  try {
    const ids = ctx.get('workspaceRegistry')?.archivedSessionIds;
    return new Set(Array.isArray(ids) ? ids : []);
  } catch (error) {
    return new Set();
  }
}

/**
 * Unarchive one session so the app can navigate to it.
 *
 * The app cannot open an archived session — it bounces to the workspace
 * picker — and archiving versions to declutter the sidebar is a natural thing
 * to do, so paging the ring onto one must unarchive it first. Official dsh
 * 0.2 writes that through workspaceRegistry.unarchiveSession. A build that
 * only grows the archive set via archiveSession still uses that method's own
 * queue and durable state write. The API proxy watches this state and
 * broadcasts host/archived-sessions-changed, so the sidebar updates live.
 */
async function activateVersion(ctx, sessionId) {
  const registry = ctx.get('workspaceRegistry');
  if (registry === undefined) throw new Error('workspaceRegistry 不可用，无法取消归档。');
  if (!registry.archivedSessionIds.includes(sessionId)) return { unarchived: false };
  if (typeof registry.unarchiveSession === 'function') {
    await registry.unarchiveSession(sessionId);
    return { unarchived: true };
  }
  if (typeof registry.enqueueOperation !== 'function'
    || typeof registry.requireState !== 'function'
    || typeof registry.setState !== 'function') {
    throw new Error('此 dsh 版本未提供取消归档的途径。');
  }
  await registry.enqueueOperation(async () => {
    const state = registry.requireState();
    if (!state.archivedSessionIds.includes(sessionId)) return;
    await registry.setState({
      ...state,
      archivedSessionIds: state.archivedSessionIds.filter((id) => id !== sessionId),
    });
  });
  return { unarchived: true };
}

/**
 * Keep a version in the same sidebar workspace group as its tree parent.
 * Versions inherit the parent's cwd but were never attached to its workspace,
 * so they showed up as stray ungrouped rows. Failure is cosmetic — the
 * version works either way — so it never fails the edit.
 */
async function attachToParentWorkspace(ctx, parentId, childId) {
  try {
    const registry = ctx.get('workspaceRegistry');
    const workspace = registry?.list().find((w) => w.sessionIds.includes(parentId));
    if (workspace !== undefined) await workspace.attachSession(childId);
  } catch (error) {}
}

/**
 * Subagent and Sidechat (DSH 0.2.3-alpha.3 `origin: 'side'`) sessions belong to
 * the conversation that started them. They name it as `parentSession` but are
 * never versions of it; edits made inside one make it their own family's root.
 */
function ownedSession(header) {
  return typeof header.origin === 'string';
}

/** All message-tree/version events of one session's full log, in seq order. */
async function versionMarkers(ctx, sessionId) {
  const { events } = await loadSessionRecord(ctx, sessionId);
  return events.filter((event) => event.type === 'message-tree/version');
}

/**
 * Assemble one conversation family, bridging sessions the user has deleted.
 *
 * dsh's traceSession stops at the first missing parent, so deleting one
 * version used to fragment the family: siblings of a deleted original lost
 * their ‹k/N› counters entirely, and everything below a deleted chain link
 * vanished from the Versions tree. But every version's seed inherits its
 * ancestors' `message-tree/version` markers, so a deleted ancestor's identity,
 * parent and target turn all survive in its descendants' logs. This walks
 * surviving headers where possible and recovers the rest from those markers,
 * emitting ghost entries for the deleted sessions so the tree stays whole.
 *
 * Families never span working directories (a version inherits its source's
 * cwd), so orphan logs outside the target's cwd are never read.
 *
 * @returns { rootId, flat: [{ entry, depth }], recordsById } where each entry
 *   is { id, parentId?, createdAt, ghost, marker? }.
 */
async function assembleFamily(ctx, sessionId) {
  const records = await ctx.sessionQuery.listSessions();
  const recordsById = new Map(records.map((record) => [record.header.id, record]));
  const target = recordsById.get(sessionId);
  if (target === undefined) throw new Error(`session "${sessionId}" not found`);

  const ghostInfo = new Map();
  const absorbChain = (chain) => {
    for (let i = 0; i < chain.length; i++) {
      const link = chain[i];
      if (recordsById.has(link.sessionId)) continue;
      const info = ghostInfo.get(link.sessionId) ?? {};
      if (link.marker !== undefined) info.marker = link.marker;
      if (i + 1 < chain.length) info.parentId = chain[i + 1].sessionId;
      ghostInfo.set(link.sessionId, info);
    }
  };

  // The target's root: surviving headers first, the log bridge at a hole.
  let rootId;
  {
    const seen = new Set();
    let cursor = target.header;
    while (cursor.parentSession !== undefined && !ownedSession(cursor) && !seen.has(cursor.id)) {
      seen.add(cursor.id);
      const parent = recordsById.get(cursor.parentSession);
      if (parent === undefined) break;
      cursor = parent.header;
    }
    rootId = cursor.id;
    if (cursor.parentSession !== undefined && !ownedSession(cursor)) {
      const chain = ancestorChainFromLog(cursor.parentSession, await versionMarkers(ctx, cursor.id));
      absorbChain(chain);
      if (chain.length > 0) rootId = chain[chain.length - 1].sessionId;
    }
  }

  // Other orphans in the same cwd may belong to this family through their own
  // holes; each orphan's log names its full ancestry, connecting it or ruling
  // it out. Orphans are rare (they only exist where something was deleted),
  // so the full-log reads here are few.
  for (const record of records) {
    const parentId = record.header.parentSession;
    if (parentId === undefined || recordsById.has(parentId) || ownedSession(record.header)) continue;
    if (record.header.cwd !== target.header.cwd) continue;
    if (record.header.id === sessionId) continue;
    try {
      absorbChain(ancestorChainFromLog(parentId, await versionMarkers(ctx, record.header.id)));
    } catch (error) {
      // An unreadable orphan stays an island; the family is still assembled.
    }
  }

  const entries = [];
  for (const record of records) {
    if (record.header.cwd !== target.header.cwd && record.header.id !== sessionId) continue;
    const owned = ownedSession(record.header);
    if (owned && record.header.id !== rootId) continue;
    entries.push({
      id: record.header.id,
      ...record.header.parentSession === undefined || owned ? {} : { parentId: record.header.parentSession },
      createdAt: record.header.createdAt,
      ghost: false,
    });
  }
  for (const [id, info] of ghostInfo) {
    entries.push({
      id,
      ...info.parentId === undefined ? {} : { parentId: info.parentId },
      createdAt: info.marker?.time ?? 0,
      ghost: true,
      ...info.marker === undefined ? {} : { marker: info.marker },
    });
  }
  return { rootId, flat: collectFamily(rootId, entries), recordsById };
}

/**
 * Every surviving session in this conversation's version family — the root
 * and all descendants, bridged across deleted members, ghosts excluded.
 */
async function familySessionIds(ctx, sessionId) {
  const { flat } = await assembleFamily(ctx, sessionId);
  const ids = new Set([sessionId]);
  for (const { entry } of flat) {
    if (!entry.ghost) ids.add(entry.id);
  }
  return [...ids];
}

/**
 * Stop every still-running turn in this conversation's family before branching.
 *
 * Editing must stop the reply it supersedes — that is what every chat UI does,
 * and leaving it running silently spends tokens on an answer nobody will read.
 * It is not enough to cancel only the session being edited: versions are
 * separate sessions, so a sibling branch started earlier can still be
 * streaming while you edit a different one. Those are exactly the runs that are
 * hard to notice and hard to stop by hand.
 *
 * Falls back to the source session alone if the family cannot be traced, so a
 * lookup failure still stops the obvious one rather than nothing.
 */
async function stopFamilyTurns(ctx, sessionId) {
  let ids;
  try {
    ids = await familySessionIds(ctx, sessionId);
  } catch (error) {
    ids = [sessionId];
  }
  let stopped = 0;
  for (const id of ids) {
    if (await stopRunningTurn(ctx, id)) stopped += 1;
  }
  return stopped;
}

async function retireSourceSession(ctx, sourceId, retire, replacedByChildId) {
  if (retire === 'keep' || sourceId === replacedByChildId) return { retired: false, mode: 'keep' };
  const persistence = ctx.get('sessionPersistence');
  const registry = ctx.get('workspaceRegistry');
  if (retire === 'archive') {
    if (typeof registry?.archiveSession === 'function') {
      await registry.archiveSession(sourceId, { stopActivity: true });
      return { retired: true, mode: 'archive' };
    }
    return { retired: false, mode: 'archive' };
  }
  // purge mode: dispose any live agent/writer first, then remove from persistence
  // via DSH 0.3.0-rc.4+ reserveDeletion (or legacy persistence.remove) and clean
  // workspace/cache state. If the backend reports delete: false (e.g. SQLite) or
  // lacks deletion primitives, fall back gracefully to archiveSession.
  const useReservation = canReserveDeletion(persistence);
  if (!useReservation && typeof persistence?.remove !== 'function') {
    if (typeof registry?.archiveSession === 'function') {
      await registry.archiveSession(sourceId, { stopActivity: true });
      return { retired: true, mode: 'archive' };
    }
    return { retired: false, mode: 'purge' };
  }
  if (typeof ctx.agents?.dispose === 'function' && ctx.agents.get(sourceId) !== undefined) {
    await ctx.agents.dispose(sourceId);
  }
  let removed = false;
  if (useReservation) {
    const reservation = await persistence.reserveDeletion(sourceId);
    try {
      await reservation.delete();
      removed = true;
    } finally {
      await reservation.release();
    }
  } else {
    removed = await persistence.remove(sourceId);
  }
  try {
    for (const workspace of registry?.list?.() ?? []) {
      if (Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(sourceId)
        && typeof workspace.detachSession === 'function') {
        await workspace.detachSession(sourceId);
      }
    }
    if (typeof registry?.unarchiveSession === 'function') await registry.unarchiveSession(sourceId);
    if (typeof registry?.unpinSession === 'function') await registry.unpinSession(sourceId);
  } catch (error) {
    ctx.logger?.warn?.(`[dsh-plugin-message-edit] failed to clean workspace state for removed session "${sourceId}": ${String(error)}`);
  }
  sessionParsedCaches.get(ctx)?.delete(sourceId);
  return { retired: removed, mode: 'purge' };
}

async function runOperation(ctx, operation) {
  const sourceId = sessionIdOf(operation.sessionId);
  const retire = operation.retire ?? DEFAULT_RETIRE_MODE;
  let measured;
  if (operation.stopPrevious === true) {
    // A refused edit must not first cancel the replies it would have replaced.
    measured = await preflightFit(ctx, sourceId, operation);
    await stopFamilyTurns(ctx, sourceId);
  }
  const created = await withSourceAgent(ctx, sourceId, async (source) => {
    const childId = sessionIdOf(`session-${crypto.randomUUID()}`);
    const inverses = [];
    try {
      const record = sessionRecord(source.session);
      const { plan, options, attach } = await planVersion(ctx, record, operation, source.options);
      const child = await createVersionAgent(ctx, attach, childId, plan, options,
        measured !== undefined && measured === fitKey(attach, plan, options));
      inverses.push(() => child.dispose());
      const teams = ctx.get('agentTeams');
      if (typeof teams?.setEnabled === 'function' && source.session.header.origin !== 'subagent') {
        await teams.setEnabled(child.agent, teams.isEnabled(source));
      }
      const title = plan.preserveFollowing === true ? undefined : renamedTitle(attach, plan.boundary);
      const titles = ctx.get('sessionTitle');
      if (title !== undefined && typeof titles?.rename === 'function') {
        // Cosmetic: a refused title never fails the version itself.
        try { titles.rename(child.agent.session, title); } catch (error) {
          ctx.logger?.warn?.(`[dsh-plugin-message-edit] failed to copy title to "${childId}": ${String(error)}`);
        }
      }
      for (const message of plan.queuedUsers) child.agent.followup(message);
      inverses.length = 0;
      await attachToParentWorkspace(ctx, sourceId, childId);
      if (sessionRecordId(attach) !== sourceId) {
        await attachToParentWorkspace(ctx, sessionRecordId(attach), childId);
      }
      return { sessionId: childId, queuedTurns: plan.queuedUsers.length };
    } catch (error) {
      try {
        await recoverOperation(inverses);
      } catch (recoveryError) {
        throw new AggregateError([error, recoveryError], '版本操作及其恢复均失败。');
      }
      throw error;
    }
  });
  let retiredSessionId;
  let effectiveRetire = retire;
  if (retire !== 'keep') {
    try {
      const outcome = await retireSourceSession(ctx, sourceId, retire, created.sessionId);
      effectiveRetire = outcome.mode;
      if (outcome.retired) retiredSessionId = sourceId;
    } catch (error) {
      ctx.logger?.warn?.(`[dsh-plugin-message-edit] failed to retire source session "${sourceId}" (${retire}): ${String(error)}`);
    }
  }
  return {
    ...created,
    retire: effectiveRetire,
    ...retiredSessionId === undefined ? {} : { retiredSessionId },
  };
}

/* ------------------------------------------------------- tree projection -- */

function ownVersionEvent({ header, events, inheritedEventCount: inherited }) {
  const ownEvents = events.filter((event) => event.type === 'message-tree/version'
    && (event.data?.sessionId === header.id
      || (event.data?.sessionId === undefined && event.seq >= inherited)));
  if (ownEvents.length === 0) return undefined;
  const event = ownEvents[0];
  const version = event.data;
  const parent = header.parentSession;
  if (version?.schemaVersion !== MESSAGE_TREE_SCHEMA) {
    throw new ActionError('version-corrupt', `会话 ${header.id} 使用不支持的版本效果结构。`);
  }
  if (version?.inverse?.kind !== 'restore-version' || parent === undefined || version.inverse.sessionId !== parent) {
    throw new ActionError('version-corrupt', `会话 ${header.id} 的版本效果与逆不匹配。`);
  }
  return { effect: version.effect, time: event.time };
}

const TREE_READ_CONCURRENCY = 4;
async function mapConcurrent(items, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const run = async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index]);
    }
  };
  const workers = Math.min(TREE_READ_CONCURRENCY, items.length);
  await Promise.all(Array.from({ length: workers }, () => run()));
  return results;
}

/** Extract all user turns from a session's event stream. */
function extractTurns(events) {
  if (!Array.isArray(events)) return [];
  const { hasReplace, activeSeqs } = activeSurfaceSeqs(events);
  const result = [];
  let current;
  for (const event of events) {
    if (event.type === 'turn/start') {
      current = { turn: event.data.turn, startSeq: event.seq, time: event.time };
      continue;
    }
    if (current === undefined) continue;
    if (event.type === 'user/message' && current.user === undefined && event.data?.source?.kind === 'user') {
      current.user = event;
      current.text = userText(event.data);
      current.time = event.time ?? current.time;
      continue;
    }
    if (event.type === 'turn/end' && event.data.turn === current.turn) {
      const shadowed = hasReplace && current.user !== undefined && !activeSeqs.has(current.user.seq);
      result.push({
        turn: current.turn,
        text: current.text ?? '',
        time: current.time ?? event.time,
        ...shadowed ? { shadowedByCompaction: true } : {},
      });
      current = undefined;
    }
  }
  if (current && current.user) {
    const shadowed = hasReplace && !activeSeqs.has(current.user.seq);
    result.push({
      turn: current.turn,
      text: current.text ?? '',
      time: current.time ?? Date.now(),
      ...shadowed ? { shadowedByCompaction: true } : {},
    });
  }
  return result;
}

const SESSION_CACHE_MAX = 500;
const sessionParsedCaches = new WeakMap();

async function sessionParsedData(ctx, record) {
  if (!record || !record.header) return { turns: [], effect: undefined, time: undefined };
  const id = record.header.id;
  let sessionParsedCache = sessionParsedCaches.get(ctx);
  if (!sessionParsedCache) sessionParsedCaches.set(ctx, sessionParsedCache = new Map());
  const live = ctx.sessions.get(id);
  // Header creation timestamps never change when a cold log grows. Read a
  // cold snapshot before caching by length; live logs expose a cheap count.
  const snapshot = live === undefined ? await loadSessionRecord(ctx, id) : undefined;
  const key = live === undefined ? snapshot.events.length : sessionEventCount(live);
  const cached = sessionParsedCache.get(id);
  if (cached !== undefined && cached.key === key && cached.live?.deref() === live) {
    return cached;
  }

  const source = snapshot ?? sessionRecord(live);
  const events = source.events;
  const turns = extractTurns(events);
  let effect;
  let time;
  try {
    const version = ownVersionEvent(source);
    effect = version?.effect;
    time = version?.time;
  } catch (error) {
    effect = undefined;
  }

  // Cache identity without keeping a disposed session's entire log alive.
  const entry = { key, live: live === undefined ? undefined : new WeakRef(live), turns, effect, time };
  if (sessionParsedCache.size >= SESSION_CACHE_MAX) {
    const firstKey = sessionParsedCache.keys().next().value;
    sessionParsedCache.delete(firstKey);
  }
  sessionParsedCache.set(id, entry);
  return entry;
}

async function tree(ctx, sessionId) {
  const { flat, recordsById } = await assembleFamily(ctx, sessionId);
  const archived = archivedSessionIdSet(ctx);
  const parsedLogs = await mapConcurrent(flat, async ({ entry }) => {
    if (entry.ghost) return null;
    const record = recordsById.get(entry.id);
    return record === undefined ? null : sessionParsedData(ctx, record);
  });
  const parentOf = new Map(flat.map(({ entry }) => [entry.id, entry.parentId]));
  const currentPath = new Set();
  let pathId = sessionId;
  while (pathId !== undefined && !currentPath.has(pathId)) {
    currentPath.add(pathId);
    pathId = parentOf.get(pathId);
  }
  const versions = flat.map(({ entry, depth }, index) => {
    let effect;
    let time;
    let turns = [];
    if (entry.ghost) {
      effect = entry.marker?.data?.effect;
      time = entry.marker?.time;
    } else {
      const parsed = parsedLogs[index];
      turns = parsed?.turns ?? [];
      effect = parsed?.effect;
      time = parsed?.time;
    }
    const record = entry.ghost ? undefined : recordsById.get(entry.id);
    return {
      sessionId: entry.id,
      ...entry.parentId === undefined ? {} : { parentSessionId: entry.parentId },
      createdAt: time ?? record?.header.createdAt ?? entry.createdAt,
      depth,
      current: entry.id === sessionId,
      onCurrentPath: currentPath.has(entry.id),
      ...entry.ghost ? { deleted: true } : {},
      ...archived.has(entry.id) ? { archived: true } : {},
      ...effect === undefined ? {} : {
        operation: effect.operation,
        targetTurn: effect.targetTurn,
        targetEventSeq: effect.targetEventSeq,
        ...effect.toolName === undefined ? {} : { toolName: effect.toolName },
        ...effect.before === undefined ? {} : { before: effect.before },
        ...effect.after === undefined ? {} : { after: effect.after },
      },
      turns,
    };
  });
  return { sessionId, versions };
}

async function inspectAssistant(ctx, sessionId, messageId, turnNumber, eventSeq) {
  const record = await loadSessionRecord(ctx, sessionId);
  const steps = closedAssistantSteps(record.events);
  let target;
  if (Number.isSafeInteger(eventSeq) && eventSeq >= 0) {
    target = steps.find((candidate) => candidate.event.seq === eventSeq);
  } else if (messageId !== null && messageId !== undefined && messageId !== '') {
    target = [...steps].reverse().find((candidate) => candidate.event.data?.message?.id === messageId);
  } else if (Number.isSafeInteger(turnNumber) && turnNumber >= 0) {
    const matches = steps.filter((candidate) => candidate.turn.turn === turnNumber);
    target = matches.at(-1);
  }
  if (target === undefined) {
    throw new ActionError('invalid-target', '未找到所属已落定回合的助手回复。', 404);
  }
  const content = target.event.data?.message?.content;
  const hasToolCalls = Array.isArray(content) && content.some((block) => block?.type === 'tool-call');
  return {
    sessionId,
    turn: target.turn.turn,
    step: target.step,
    eventSeq: target.event.seq,
    messageId: target.event.data?.message?.id,
    hasToolCalls,
    shadowedByCompaction: isShadowedByCompaction(record.events, target.event.seq),
    blocks: assistantBlocks(content),
  };
}

async function inspectTool(ctx, sessionId, callId) {
  if (typeof callId !== 'string' || callId.length === 0) {
    throw new TypeError('callId 必须是非空字符串。');
  }
  const record = await loadSessionRecord(ctx, sessionId);
  const target = findToolCallRecord(record.events, callId);
  const name = typeof target.toolCallBlock.name === 'string'
    ? target.toolCallBlock.name
    : (target.callEvent?.data?.name ?? '');
  const argsRaw = typeof target.toolCallBlock.arguments === 'string'
    ? target.toolCallBlock.arguments
    : (typeof target.callEvent?.data?.arguments === 'string' ? target.callEvent.data.arguments : '{}');
  const origResultMsg = target.resultEvent?.data?.message;
  const resultContent = origResultMsg?.content;
  const effectiveResultContent = target.effectiveResultEvent?.data?.message?.content;
  const { nonTextBlockCount, imageBlockCount } = toolResultNonTextCounts(resultContent);
  const callShadowed = isShadowedByCompaction(record.events, target.assistantEvent.seq);
  const resultShadowed = target.effectiveResultEvent !== undefined
    ? isShadowedByCompaction(record.events, target.effectiveResultEvent.seq)
    : callShadowed;
  const activeResultText = toolResultJoinedText(effectiveResultContent);
  const fullResultText = toolResultJoinedText(resultContent);
  return {
    sessionId,
    turn: target.turn.turn,
    step: target.step,
    callId: target.callId,
    name,
    arguments: argsRaw,
    assistantEventSeq: target.assistantEvent.seq,
    toolCallBlockIndex: target.toolCallBlockIndex,
    callEventSeq: target.callEvent?.seq ?? null,
    resultEventSeq: target.resultEvent?.seq ?? null,
    effectiveResultSeq: target.effectiveResultEvent?.seq ?? null,
    prunedByResultPruner: target.prunedResults.length > 0,
    hasResult: target.resultEvent !== undefined,
    isError: origResultMsg?.isError === true,
    error: target.resultEvent?.data?.error ?? null,
    resultBlocks: toolResultTextBlocks(resultContent),
    nonTextBlockCount,
    imageBlockCount,
    hasMeta: target.resultEvent?.data?.meta !== undefined,
    shadowedByCompaction: callShadowed && resultShadowed,
    estimatedCallTokens: argsRaw.length > 0 ? estimateTextTokens(ctx, `${name}\n${argsRaw}`) : 0,
    estimatedResultTokens: fullResultText.length > 0 ? estimateTextTokens(ctx, fullResultText) : 0,
    estimatedActiveResultTokens: activeResultText.length > 0 ? estimateTextTokens(ctx, activeResultText) : 0,
  };
}

async function inspectCompaction(ctx, sessionId, summarySeq) {
  const record = await loadSessionRecord(ctx, sessionId);
  const { summaryEvent, checkpointEvent } = findCompactionPair(record.events, summarySeq);
  const summaryText = compactionSummaryText(summaryEvent.data?.summary);
  const shadowedByCompaction = isShadowedByCompaction(record.events, checkpointEvent.seq);
  return {
    sessionId,
    summarySeq: summaryEvent.seq,
    checkpointSeq: checkpointEvent.seq,
    compactionId: summaryEvent.data?.compactionId,
    shadowedByCompaction,
    summaryText,
    estimatedTokens: estimateTextTokens(ctx, summaryText),
    shadowedTokenCount: summaryEvent.data?.shadowedTokenCount ?? null,
    shadowedItemCount: Array.isArray(summaryEvent.data?.shadowedSeqs) ? summaryEvent.data.shadowedSeqs.length : null,
  };
}

/* --------------------------------------------------------- HTTP plumbing -- */

function objectValue(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new TypeError('请求体必须是 JSON 对象。');
  return value;
}

function sessionIdOf(value) {
  if (typeof value !== 'string' || value.length === 0) throw new TypeError('sessionId 必须是非空字符串。');
  return value;
}

function integerOf(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`${label} 必须是非负安全整数。`);
  return value;
}

function retireOf(value) {
  if (value === undefined) return DEFAULT_RETIRE_MODE;
  if (typeof value !== 'string' || !RETIRE_MODES.has(value)) {
    throw new TypeError('retire 必须是 purge、archive 或 keep。');
  }
  return value;
}

function assistantBlocksPatchOf(record) {
  if (Array.isArray(record['blocks'])) {
    if (record['blocks'].length === 0) throw new TypeError('blocks 不能为空数组。');
    return record['blocks'].map((entry, idx) => {
      const patch = objectValue(entry);
      if (typeof patch['text'] !== 'string') throw new TypeError(`blocks[${idx}].text 必须是字符串。`);
      return {
        blockIndex: integerOf(patch['blockIndex'], `blocks[${idx}].blockIndex`),
        text: patch['text'],
      };
    });
  }
  if (typeof record['text'] === 'string') {
    return [{ blockIndex: integerOf(record['blockIndex'], 'blockIndex'), text: record['text'] }];
  }
  throw new TypeError('edit-assistant 需要提供 blocks 或 blockIndex/text。');
}

function toolResultBlocksPatchOf(value) {
  if (!Array.isArray(value)) throw new TypeError('resultBlocks 必须是数组。');
  return value.map((entry, idx) => {
    const patch = objectValue(entry);
    if (typeof patch['text'] !== 'string') throw new TypeError(`resultBlocks[${idx}].text 必须是字符串。`);
    return {
      blockIndex: integerOf(patch['blockIndex'], `resultBlocks[${idx}].blockIndex`),
      text: patch['text'],
    };
  });
}

function decodeOperation(value) {
  const record = objectValue(value);
  const sessionId = sessionIdOf(record['sessionId']);
  const retire = retireOf(record['retire']);
  switch (record['action']) {
    case 'edit':
      if (typeof record['text'] !== 'string' || record['text'].trim().length === 0) throw new TypeError('text 必须是非空字符串。');
      return {
        action: 'edit',
        sessionId,
        eventSeq: integerOf(record['eventSeq'], 'eventSeq'),
        blockIndex: integerOf(record['blockIndex'], 'blockIndex'),
        text: record['text'],
        preserveFollowing: record['preserveFollowing'] === true,
        stopPrevious: record['stopPrevious'] === true,
        retire,
      };
    case 'edit-assistant': {
      const eventSeq = record['eventSeq'] === undefined ? undefined : integerOf(record['eventSeq'], 'eventSeq');
      const messageId = record['messageId'] === undefined ? undefined : sessionIdOf(record['messageId']);
      if (eventSeq === undefined && messageId === undefined) {
        throw new TypeError('edit-assistant 需要提供 eventSeq 或 messageId。');
      }
      return {
        action: 'edit-assistant',
        sessionId,
        ...eventSeq === undefined ? {} : { eventSeq },
        ...messageId === undefined ? {} : { messageId },
        blocks: assistantBlocksPatchOf(record),
        preserveFollowing: record['preserveFollowing'] !== false,
        stopPrevious: record['stopPrevious'] === true,
        retire,
      };
    }
    case 'edit-tool': {
      const callId = sessionIdOf(record['callId']);
      let name;
      if (record['name'] !== undefined) {
        if (typeof record['name'] !== 'string' || record['name'].trim().length === 0) {
          throw new TypeError('name 必须是非空字符串。');
        }
        name = record['name'];
      }
      let args;
      if (record['arguments'] !== undefined) {
        if (typeof record['arguments'] !== 'string') {
          throw new TypeError('arguments 必须是字符串。');
        }
        args = record['arguments'];
      }
      const resultBlocks = record['resultBlocks'] === undefined
        ? undefined
        : toolResultBlocksPatchOf(record['resultBlocks']);
      let resultText;
      if (record['resultText'] !== undefined) {
        if (typeof record['resultText'] !== 'string') {
          throw new TypeError('resultText 必须是字符串。');
        }
        resultText = record['resultText'];
      }
      let isError;
      if (record['isError'] !== undefined) {
        if (typeof record['isError'] !== 'boolean') {
          throw new TypeError('isError 必须是布尔值。');
        }
        isError = record['isError'];
      }
      if (name === undefined && args === undefined && resultBlocks === undefined
        && resultText === undefined && isError === undefined) {
        throw new TypeError('edit-tool 至少需要提供 name、arguments、resultBlocks、resultText 或 isError 之一。');
      }
      return {
        action: 'edit-tool',
        sessionId,
        callId,
        ...name === undefined ? {} : { name },
        ...args === undefined ? {} : { arguments: args },
        ...resultBlocks === undefined ? {} : { resultBlocks },
        ...resultText === undefined ? {} : { resultText },
        ...isError === undefined ? {} : { isError },
        stopPrevious: record['stopPrevious'] === true,
        retire,
      };
    }
    case 'edit-compaction': {
      if (typeof record['text'] !== 'string' || record['text'].trim().length === 0) {
        throw new TypeError('text 必须是非空字符串。');
      }
      const summarySeq = record['summarySeq'] === undefined ? undefined : integerOf(record['summarySeq'], 'summarySeq');
      return {
        action: 'edit-compaction',
        sessionId,
        ...summarySeq === undefined ? {} : { summarySeq },
        text: record['text'],
        stopPrevious: record['stopPrevious'] === true,
        retire,
      };
    }
    case 'retry':
      return {
        action: 'retry',
        sessionId,
        turn: integerOf(record['turn'], 'turn'),
        stopPrevious: record['stopPrevious'] === true,
        retire,
      };
    default:
      throw new TypeError('action 必须是 edit、edit-assistant、edit-tool、edit-compaction 或 retry。');
  }
}

function assertSameOriginPost(request) {
  const headers = request.headers;
  if (!headers) return;
  const fetchSite = headers['sec-fetch-site'];
  if (typeof fetchSite === 'string' && fetchSite === 'cross-site') {
    throw new ActionError('cross-origin', '拒绝跨站 POST 请求。', 403);
  }
  const origin = headers.origin;
  const host = headers.host;
  if (typeof origin === 'string' && typeof host === 'string' && host.length > 0) {
    let parsed;
    try { parsed = new URL(origin); } catch {
      throw new ActionError('cross-origin', '无效的请求 Origin。', 403);
    }
    if (parsed.host !== host) {
      throw new ActionError('cross-origin', '拒绝跨源 POST 请求。', 403);
    }
  }
}

function requestJson(request) {
  return new Promise((resolve, reject) => {
    const decoder = new TextDecoder();
    let totalBytes = 0;
    let text = '';
    let settled = false;
    request.on('data', (chunk) => {
      if (settled) return;
      totalBytes += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length;
      if (totalBytes > MAX_REQUEST_BYTES) {
        settled = true;
        reject(new ActionError('payload-too-large', '请求体过大。', 413));
        return;
      }
      text += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    });
    request.on('end', () => {
      if (settled) return;
      try {
        text += decoder.decode();
        resolve(JSON.parse(text));
      } catch (error) {
        reject(error);
      }
    });
    request.on('error', (error) => {
      if (!settled) reject(error);
    });
  });
}

function respondJson(response, status, value) {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  response.end(JSON.stringify(value));
}

async function handleRoute(ctx, request, response) {
  try {
    if (request.method === 'GET') {
      const url = new URL(request.url ?? MESSAGE_TREE_PATH, 'http://message-tree.local');
      const sessionId = sessionIdOf(url.searchParams.get('sessionId'));
      const inspect = url.searchParams.get('inspect');
      if (inspect === 'assistant') {
        const messageId = url.searchParams.get('messageId');
        const rawTurn = url.searchParams.get('turn');
        const rawSeq = url.searchParams.get('eventSeq');
        const turnNum = rawTurn === null || rawTurn === '' ? undefined : Number(rawTurn);
        const eventSeq = rawSeq === null || rawSeq === '' ? undefined : integerOf(Number(rawSeq), 'eventSeq');
        respondJson(response, 200, await inspectAssistant(ctx, sessionId, messageId, turnNum, eventSeq));
        return;
      }
      if (inspect === 'tool') {
        const callId = url.searchParams.get('callId');
        respondJson(response, 200, await inspectTool(ctx, sessionId, callId));
        return;
      }
      if (inspect === 'compaction') {
        const rawSeq = url.searchParams.get('summarySeq');
        const summarySeq = rawSeq === null || rawSeq === '' ? undefined : integerOf(Number(rawSeq), 'summarySeq');
        respondJson(response, 200, await inspectCompaction(ctx, sessionId, summarySeq));
        return;
      }
      respondJson(response, 200, await tree(ctx, sessionId));
      return;
    }
    if (request.method === 'POST') {
      assertSameOriginPost(request);
      const body = await requestJson(request);
      // activate = make an archived version navigable again. Kept apart from
      // decodeOperation: it creates nothing, it only clears the archive flag.
      if (body !== null && typeof body === 'object' && body.action === 'activate') {
        respondJson(response, 200, await activateVersion(ctx, sessionIdOf(body.sessionId)));
        return;
      }
      respondJson(response, 200, await runOperation(ctx, decodeOperation(body)));
      return;
    }
    response.writeHead(405);
    response.end();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const status = error instanceof ActionError ? error.status
      : error instanceof TypeError ? 400 : 409;
    if (status >= 500 || (status === 409 && !(error instanceof ContextWindowError) && !(error instanceof ActionError))) {
      ctx?.logger?.warn?.(`[dsh-plugin-message-edit] route failed: ${error instanceof Error ? error.stack || error.message : String(error)}`);
    }
    respondJson(response, status, {
      error: message,
      ...error instanceof ContextWindowError ? { code: error.code, tokens: error.tokens, window: error.window }
        : error instanceof ActionError ? { code: error.code } : {},
    });
  }
}

function apply(ctx) {
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: MESSAGE_TREE_PATH,
    handler: (request, response) => handleRoute(ctx, request, response),
  }), 'message-tree: HTTP route');
  if (typeof ctx.on === 'function') {
    ctx.effect(() => ctx.on('session-persistence/removed', (sessionId) => {
      sessionParsedCaches.get(ctx)?.delete(sessionId);
    }), 'message-tree: persistence removal cache cleanup');
  }
}

export { MESSAGE_TREE_PATH, MESSAGE_TREE_SCHEMA, apply, inject, name };
