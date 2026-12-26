import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { apply } from '../lib/index.js';
import { buildTurnTree } from '../lib/tree-logic.js';
import { createLocale } from './fixtures/locale-runtime.mjs';

const CLIENT_BUNDLE = new URL('../lib/client.js', import.meta.url);
const DSH_ROOT = 'D:/Git/deepseek-harness';

function createToolHostHarness() {
  const records = new Map();
  const agents = new Map();
  const disposedAgents = [];
  const removedSessions = [];
  const workspaceSessions = new Set();
  let route;

  function makeRecord(id, events = [], meta = {}, inheritedEventCount = 0) {
    const header = { id, createdAt: events.length + 1, cwd: '/workspace/demo', isSeeded: meta.isSeeded ?? false, ...meta };
    const session = {
      id,
      header,
      inheritedEventCount,
      snapshotEvents: () => Object.freeze(structuredClone(events)),
    };
    Object.defineProperty(session, 'seq', { get: () => events.length });
    const record = { session, events, live: true };
    records.set(id, record);
    workspaceSessions.add(id);
    return record;
  }

  function append(record, type, data, extra = {}) {
    const event = {
      seq: record.events.length,
      time: record.events.length + 100,
      type,
      data,
      ...extra,
    };
    record.events.push(event);
    return event;
  }

  function makeAgent(record) {
    const agent = {
      session: record.session,
      options: { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' },
      inbox: { clear() {} },
      runMaintenance: (fn) => fn(),
      cancel() {},
      whenIdle: async () => {},
      followup() {},
    };
    agents.set(record.session.id, agent);
    return agent;
  }

  const root = makeRecord('s-root', []);
  append(root, 'request/header', { header: { config: { provider: 'deepseek', model: 'deepseek-reasoner' } }, reason: 'initial' });
  append(root, 'turn/start', { turn: 1 });
  append(root, 'user/message', {
    id: 'msg-u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Inspect files and run test' }],
  }, { surfaceOp: 'append' });
  append(root, 'step/start', { turn: 1, step: 1 });
  const a1 = append(root, 'assistant/message', {
    turn: 1,
    step: 1,
    stream: [{ type: 'text', text: 'Running tools' }],
    message: {
      id: 'msg-a1',
      role: 'assistant',
      source: { kind: 'model', provider: 'deepseek', model: 'deepseek-reasoner', replayState: { sig: 'step1-sig' } },
      content: [
        { type: 'reasoning', text: 'Need to run bash and read file' },
        { type: 'text', text: 'Running tools' },
        { type: 'tool-call', id: 'call-bash', name: 'bash', arguments: '{"command":"npm test","description":"Run tests"}' },
        { type: 'tool-call', id: 'call-read', name: 'read', arguments: '{"file_path":"src/app.ts"}' },
      ],
    },
  }, { surfaceOp: 'append' });
  const cBash = append(root, 'tool/call', {
    turn: 1, step: 1, callId: 'call-bash', name: 'bash', arguments: '{"command":"npm test","description":"Run tests"}',
  });
  const cRead = append(root, 'tool/call', {
    turn: 1, step: 1, callId: 'call-read', name: 'read', arguments: '{"file_path":"src/app.ts"}',
  });
  const rBash = append(root, 'tool/result', {
    turn: 1,
    step: 1,
    message: {
      id: 'msg-r-bash',
      role: 'tool',
      toolCallId: 'call-bash',
      source: { kind: 'tool', callId: 'call-bash' },
      isError: true,
      content: [{ type: 'text', text: 'Command failed: exit 1' }],
    },
    error: { name: 'ShellError', code: 'NON_ZERO_EXIT', reason: 'exit 1' },
    meta: { cwd: '/workspace/demo', stopped: true },
  }, { surfaceOp: 'append', sourceEventSeqs: [cBash.seq] });
  const rRead = append(root, 'tool/result', {
    turn: 1,
    step: 1,
    message: {
      id: 'msg-r-read',
      role: 'tool',
      toolCallId: 'call-read',
      source: { kind: 'tool', callId: 'call-read' },
      isError: false,
      content: [
        { type: 'text', text: '<path>src/app.ts</path>\n<type>file</type>\n<content>\n1|const x = 1;\n</content>' },
        { type: 'image', attachment: { attachmentId: 'img-1', mediaType: 'image/png', bytes: 128, width: 10, height: 10 } },
      ],
    },
    meta: { path: '/workspace/demo/src/app.ts', offset: 1, totalLines: 1, lines: [{ number: 1, text: 'const x = 1;' }] },
  }, { surfaceOp: 'append', sourceEventSeqs: [cRead.seq] });
  append(root, 'step/end', { turn: 1, step: 1 });
  append(root, 'step/start', { turn: 1, step: 2 });
  append(root, 'assistant/message', {
    turn: 1,
    step: 2,
    stream: [],
    message: {
      id: 'msg-a2',
      role: 'assistant',
      source: { kind: 'model', provider: 'deepseek', model: 'deepseek-reasoner' },
      content: [{ type: 'text', text: 'Done checking.' }],
    },
  }, { surfaceOp: 'append' });
  append(root, 'step/end', { turn: 1, step: 2 });
  append(root, 'turn/end', { turn: 1, reason: { kind: 'completed' } });
  makeAgent(root);

  const ctx = {
    logger: { warn: () => {}, error: () => {} },
    get(name) { return this[name]; },
    effect(fn) { fn(); },
    webServer: { register(spec) { route = spec.handler; return () => {}; } },
    sessions: {
      get(id) { const r = records.get(id); return r?.live ? r.session : undefined; },
      flush: async () => {},
    },
    sessionPersistence: {
      async remove(id) {
        removedSessions.push(id);
        const rec = records.get(id);
        if (!rec) return false;
        rec.live = false;
        records.delete(id);
        return true;
      },
    },
    sessionQuery: {
      listSessions: async () => [...records.values()].map((r) => ({ header: r.session.header })),
      async readSession(id) {
        const rec = records.get(id);
        if (!rec) throw new Error(`session "${id}" not found`);
        return {
          session: rec.session.header,
          events: structuredClone(rec.events),
          inheritedEventCount: rec.session.inheritedEventCount,
        };
      },
    },
    workspaceRegistry: {
      archivedSessionIds: [],
      list: () => [{
        sessionIds: [...workspaceSessions],
        async attachSession(id) { workspaceSessions.add(id); },
        async detachSession(id) { workspaceSessions.delete(id); },
      }],
    },
    agents: {
      get: (id) => agents.get(id),
      async dispose(id) {
        disposedAgents.push(id);
        const rec = records.get(id);
        if (rec) rec.live = false;
        return agents.delete(id);
      },
      async create(opts) {
        const seed = structuredClone(opts.seed);
        if (!seed.some((e) => e.type === 'session/end-seed')) {
          seed.push({ seq: seed.length, time: Date.now(), type: 'session/end-seed', data: { inherited: true } });
        }
        const rec = makeRecord(opts.sessionId, seed, opts.meta, opts.inheritedEventCount);
        const agent = makeAgent(rec);
        await opts.setup({}, agent);
        return { agent, async dispose() { await ctx.agents.dispose(opts.sessionId); } };
      },
    },
  };

  apply(ctx);

  async function invoke(method, url, body) {
    const payload = body === undefined ? [] : [typeof body === 'string' ? body : JSON.stringify(body)];
    const req = Readable.from(payload);
    req.method = method;
    req.url = url;
    let status = 0;
    let json = {};
    await route(req, {
      writeHead(code) { status = code; },
      end(raw) { json = raw ? JSON.parse(raw) : {}; },
    });
    return { status, json };
  }

  return { records, disposedAgents, removedSessions, makeRecord, makeAgent, append, invoke, a1, cBash, cRead, rBash, rRead };
}

test('inspect=tool returns complete metadata, and result-only edit preserves assistant replayState and non-text image blocks', async () => {
  const h = createToolHostHarness();

  const inspected = await h.invoke('GET', '/message-tree?inspect=tool&sessionId=s-root&callId=call-read');
  assert.equal(inspected.status, 200);
  assert.equal(inspected.json.turn, 1);
  assert.equal(inspected.json.step, 1);
  assert.equal(inspected.json.callId, 'call-read');
  assert.equal(inspected.json.name, 'read');
  assert.equal(inspected.json.arguments, '{"file_path":"src/app.ts"}');
  assert.equal(inspected.json.hasResult, true);
  assert.equal(inspected.json.isError, false);
  assert.equal(inspected.json.imageBlockCount, 1);
  assert.equal(inspected.json.nonTextBlockCount, 1);
  assert.equal(inspected.json.hasMeta, true);
  assert.equal(inspected.json.prunedByResultPruner, false);
  assert.equal(inspected.json.shadowedByCompaction, false);
  assert.equal(inspected.json.resultBlocks.length, 1);
  assert.equal(inspected.json.resultBlocks[0].blockIndex, 0);

  // Result-only edit (no name/arguments change): assistant/message replayState stays intact,
  // image block is preserved, stale read meta.lines is stripped while meta.path is kept.
  const edited = await h.invoke('POST', '/message-tree', {
    action: 'edit-tool',
    sessionId: 's-root',
    callId: 'call-read',
    retire: 'keep',
    resultBlocks: [{ blockIndex: 0, text: '[omitted large file]' }],
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.json));

  const child = h.records.get(edited.json.sessionId);
  const asst = child.events[h.a1.seq];
  assert.deepEqual(asst.data.message.source.replayState, { sig: 'step1-sig' }, 'replayState must be preserved when call head is untouched');
  const readRes = child.events[h.rRead.seq];
  assert.equal(readRes.data.message.content.length, 2);
  assert.equal(readRes.data.message.content[0].text, '[omitted large file]');
  assert.equal(readRes.data.message.content[1].type, 'image');
  assert.equal(readRes.data.message.content[1].attachment.attachmentId, 'img-1');
  assert.deepEqual(readRes.data.meta, { path: '/workspace/demo/src/app.ts' }, 'stale lines/totalLines stripped while location path kept');
  // Sibling parallel call must stay completely untouched
  assert.deepEqual(child.events[h.rBash.seq].data.message.content, [{ type: 'text', text: 'Command failed: exit 1' }]);

  // Version tree reflects edit-tool with toolName
  const treeRes = await h.invoke('GET', `/message-tree?sessionId=${edited.json.sessionId}`);
  assert.equal(treeRes.status, 200);
  const childVer = treeRes.json.versions.find((v) => v.sessionId === edited.json.sessionId);
  assert.equal(childVer.operation, 'edit-tool');
  assert.equal(childVer.toolName, 'read');
  const turnNodes = buildTurnTree(treeRes.json.versions, edited.json.sessionId);
  assert.equal(turnNodes.find((n) => n.sessionId === edited.json.sessionId && n.turn === 1).toolName, 'read');
});

test('edit-tool updates assistant tool-call + tool/call + tool/result together, clears data.error when isError flips false, and validates JSON arguments', async () => {
  const h = createToolHostHarness();

  // Reject malformed JSON and non-object JSON arguments
  for (const badArgs of ['{broken', '[1,2,3]', '"string"', 'null', '42']) {
    const bad = await h.invoke('POST', '/message-tree', {
      action: 'edit-tool',
      sessionId: 's-root',
      callId: 'call-bash',
      arguments: badArgs,
    });
    assert.equal(bad.status, 400, `expected 400 for args=${badArgs}`);
    assert.equal(bad.json.code, 'invalid-arguments');
  }

  // Reject unknown callId & missing payload fields
  const notFound = await h.invoke('GET', '/message-tree?inspect=tool&sessionId=s-root&callId=no-such-call');
  assert.equal(notFound.status, 404);
  const emptyEdit = await h.invoke('POST', '/message-tree', { action: 'edit-tool', sessionId: 's-root', callId: 'call-bash' });
  assert.equal(emptyEdit.status, 400);

  // Edit bash name/arguments (pretty-printed JSON -> canonicalized) + output + flip isError true -> false
  const edited = await h.invoke('POST', '/message-tree', {
    action: 'edit-tool',
    sessionId: 's-root',
    callId: 'call-bash',
    retire: 'purge',
    name: 'pwsh',
    arguments: '{\n  "command": "npm test -- --grep smoke",\n  "description": "Run smoke tests"\n}',
    resultText: 'All smoke tests passed\n[exit code: 0]',
    isError: false,
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.json));
  assert.equal(edited.json.retire, 'purge');
  assert.equal(edited.json.retiredSessionId, 's-root');

  const child = h.records.get(edited.json.sessionId);
  const asst = child.events[h.a1.seq];
  assert.equal(asst.data.message.source.replayState, undefined, 'replayState must drop when tool-call head changes');
  assert.deepEqual(asst.data.stream, []);
  const bashBlock = asst.data.message.content.find((b) => b.type === 'tool-call' && b.id === 'call-bash');
  assert.equal(bashBlock.name, 'pwsh');
  assert.equal(bashBlock.arguments, '{"command":"npm test -- --grep smoke","description":"Run smoke tests"}');
  // Sibling call-read block in the same assistant message must be untouched
  const readBlock = asst.data.message.content.find((b) => b.type === 'tool-call' && b.id === 'call-read');
  assert.equal(readBlock.name, 'read');
  assert.equal(readBlock.arguments, '{"file_path":"src/app.ts"}');

  // tool/call event must stay in lockstep with assistant tool-call block
  const callEv = child.events[h.cBash.seq];
  assert.equal(callEv.data.name, 'pwsh');
  assert.equal(callEv.data.arguments, '{"command":"npm test -- --grep smoke","description":"Run smoke tests"}');

  // tool/result must have isError: false, NO data.error, meta.stopped stripped, meta.cwd kept (workdir unchanged)
  const resEv = child.events[h.rBash.seq];
  assert.equal(resEv.data.message.isError, false);
  assert.equal(resEv.data.error, undefined, 'data.error must be cleared when isError flips false');
  assert.deepEqual(resEv.data.meta, { cwd: '/workspace/demo' }, 'cwd preserved while stopped flag cleared');
  assert.deepEqual(resEv.data.message.content, [{ type: 'text', text: 'All smoke tests passed\n[exit code: 0]' }]);
});

test('edit-tool allows editing result on malformed-args call, supports empty result append, and handles missing result gracefully', async () => {
  const h = createToolHostHarness();
  const rec = h.makeRecord('s-edge', []);
  h.append(rec, 'request/header', { header: { config: { provider: 'deepseek', model: 'deepseek-reasoner' } }, reason: 'initial' });
  h.append(rec, 'turn/start', { turn: 1 });
  h.append(rec, 'user/message', { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] }, { surfaceOp: 'append' });
  h.append(rec, 'step/start', { turn: 1, step: 1 });
  h.append(rec, 'assistant/message', {
    turn: 1,
    step: 1,
    stream: [],
    message: {
      id: 'a-edge',
      role: 'assistant',
      source: { kind: 'model', provider: 'deepseek', model: 'deepseek-reasoner' },
      content: [
        { type: 'tool-call', id: 'call-malformed', name: 'custom', arguments: '{"truncated": ' },
        { type: 'tool-call', id: 'call-no-res', name: 'orphan', arguments: '{"a":1}' },
      ],
    },
  }, { surfaceOp: 'append' });
  const rMalformed = h.append(rec, 'tool/result', {
    turn: 1,
    step: 1,
    message: { id: 'r-mal', role: 'tool', toolCallId: 'call-malformed', source: { kind: 'tool', callId: 'call-malformed' }, isError: false, content: [] },
  }, { surfaceOp: 'append' });
  h.append(rec, 'step/end', { turn: 1, step: 1 });
  h.append(rec, 'turn/end', { turn: 1, reason: { kind: 'completed' } });
  h.makeAgent(rec);

  // Result edit on malformed original arguments succeeds when arguments are untouched, and appends text to empty content[]
  const ok = await h.invoke('POST', '/message-tree', {
    action: 'edit-tool',
    sessionId: 's-edge',
    callId: 'call-malformed',
    retire: 'keep',
    resultText: 'Recovered output',
    isError: true,
  });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  const edited = h.records.get(ok.json.sessionId);
  assert.deepEqual(edited.events[rMalformed.seq].data.message.content, [{ type: 'text', text: 'Recovered output' }]);
  assert.equal(edited.events[rMalformed.seq].data.message.isError, true);

  // Call with no tool/result: editing arguments succeeds, editing result rejects 404
  const noResFail = await h.invoke('POST', '/message-tree', {
    action: 'edit-tool',
    sessionId: 's-edge',
    callId: 'call-no-res',
    resultText: 'nope',
  });
  assert.equal(noResFail.status, 404);
  const noResArgsOk = await h.invoke('POST', '/message-tree', {
    action: 'edit-tool',
    sessionId: 's-edge',
    callId: 'call-no-res',
    retire: 'keep',
    arguments: '{"a":2}',
  });
  assert.equal(noResArgsOk.status, 200, JSON.stringify(noResArgsOk.json));
});

test('real DSH 0.2.3-alpha.3 JSONL & SQLite: edit tool call/result, pruner replacement chain, image/offload projection, compaction shadow, LLM serialization & cold restore', async (t) => {
  assert.ok(existsSync(`${DSH_ROOT}/packages/core/session/lib/index.js`), 'Expected built DSH 0.2.3-alpha.3 packages');
  const { Context } = await import(pathToFileURL(`${DSH_ROOT}/packages/core/session/node_modules/@deepseek-ai/cordis/lib/index.js`).href);
  const sessionMod = await import(pathToFileURL(`${DSH_ROOT}/packages/core/session/lib/index.js`).href);
  const jsonlMod = await import(pathToFileURL(`${DSH_ROOT}/packages/session/session-persistence-jsonl/lib/index.js`).href);
  const sqliteMod = await import(pathToFileURL(`${DSH_ROOT}/packages/session/session-persistence-sqlite/lib/index.js`).href);
  const deepseekSerializeMod = await import(pathToFileURL(`${DSH_ROOT}/packages/llm/llm-deepseek/lib/types/serialize.js`).href);
  const piContextMod = await import(pathToFileURL(`${DSH_ROOT}/packages/llm/llm-pi-ai/lib/types/context.js`).href);
  const imageOffloadMod = await import(pathToFileURL(`${DSH_ROOT}/packages/compaction/compaction-image-offload/lib/types/projection.js`).href);

  for (const mode of ['jsonl', 'sqlite']) {
    const dir = mkdtempSync(join(tmpdir(), `msg-edit-tool-${mode}-`));
    const ctx = new Context();
    let route;
    const liveAgents = new Map();
    const writers = new Map();
    const detachers = new Map();

    t.after(async () => {
      for (const detach of detachers.values()) { try { detach(); } catch {} }
      for (const w of writers.values()) { try { await w.close(); } catch {} }
      await ctx.fiber.dispose();
      rmSync(dir, { recursive: true, force: true });
    });

    await ctx.plugin(sessionMod.default);
    ctx.sessions.registerMessageProjection(imageOffloadMod.imageOffloadProjection);
    await ctx.plugin(mode === 'jsonl' ? jsonlMod : sqliteMod, { root: dir, compression: 'none' });
    ctx.provide('sessionQuery', {
      async listSessions() { return ctx.sessionPersistence.list(); },
      async readSession(id) {
        const reader = await ctx.sessionPersistence.open(id, 'read');
        try {
          const read = await reader.read();
          return { session: reader.header, events: read.events, inheritedEventCount: reader.inheritedEventCount };
        } finally {
          await reader.close();
        }
      },
    });
    ctx.provide('webServer', { register(spec) { route = spec.handler; return () => {}; } });
    ctx.provide('workspaceRegistry', { archivedSessionIds: [], list: () => [] });

    async function enterDurable(sessionId, opts = {}) {
      const persistence = ctx.get('sessionPersistence');
      const header = {
        version: sessionMod.SESSION_FORMAT_VERSION,
        id: sessionId,
        createdAt: Date.now(),
        cwd: dir,
        isSeeded: Array.isArray(opts.seed),
        ...opts.meta,
      };
      const session = sessionMod.Session.create(
        sessionId,
        opts.seed,
        header,
        opts.inheritedEventCount ?? 0,
        ctx.sessions.messageProjections,
      );
      const writer = await persistence.create(session.header, {
        ...opts.inheritedEventCount === undefined ? {} : { inheritedEventCount: opts.inheritedEventCount },
        ...opts.parentSource === undefined ? {} : { parentSource: opts.parentSource },
      });
      if (!opts.parentSource) {
        const initEvents = session.snapshotEvents();
        if (initEvents.length > 0) {
          await writer.append(initEvents);
          await writer.flush();
        }
      } else {
        await writer.flush();
      }
      writers.set(sessionId, writer);
      const detach = ctx.sessions.enter(session);
      detachers.set(sessionId, detach);
      ctx.sessions.announce(session);

      const agent = {
        session,
        options: { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' },
        inbox: { clear() {} },
        runMaintenance: (fn) => fn(),
        cancel() {},
        whenIdle: async () => {},
        followup() {},
      };
      liveAgents.set(sessionId, agent);
      return agent;
    }

    async function disposeDurable(sessionId) {
      liveAgents.delete(sessionId);
      const s = ctx.sessions.get(sessionId);
      if (s) await ctx.sessions.flush(s);
      const d = detachers.get(sessionId);
      if (d) { detachers.delete(sessionId); d(); }
      const w = writers.get(sessionId);
      if (w) { writers.delete(sessionId); await w.close(); }
      return true;
    }

    ctx.provide('agents', {
      get: (id) => liveAgents.get(id),
      async create(opts) {
        const agent = await enterDurable(opts.sessionId, {
          ...opts,
          parentSource: opts.parentSource ? {
            sessionId: opts.parentSource.sessionId,
            endSeq: opts.parentSource.endSeq,
            events: opts.seed,
          } : undefined,
        });
        await opts.setup({}, agent);
        return { agent, async dispose() { await disposeDurable(opts.sessionId); } };
      },
      async dispose(id) { return disposeDurable(id); },
    });

    apply({
      logger: console,
      get: (name) => ctx.get(name),
      effect: (fn) => fn(),
      webServer: ctx.get('webServer'),
      sessions: ctx.get('sessions'),
      sessionPersistence: ctx.get('sessionPersistence'),
      sessionQuery: ctx.get('sessionQuery'),
      workspaceRegistry: ctx.get('workspaceRegistry'),
      agents: ctx.get('agents'),
    });

    async function callRoute(method, url, body) {
      const req = Readable.from(body === undefined ? [] : [JSON.stringify(body)]);
      req.method = method;
      req.url = url;
      let status = 0;
      let json = {};
      await route(req, { writeHead(s) { status = s; }, end(raw) { json = JSON.parse(raw); } });
      return { status, json };
    }

    const srcId = `tool-e2e-${mode}`;
    const { session } = await enterDurable(srcId, { meta: { cwd: dir } });

    // Turn 1 (will be shadowed by compaction): user + tool call + tool result + final reply
    session.append('turn/start', { turn: 1 });
    session.append('step/start', { turn: 1, step: 1 });
    session.append('system/message', {
      turn: 1, step: 1,
      message: { id: 'sys-0', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'System' }] },
    }, { surfaceOp: 'append' });
    const u1 = session.append('user/message', {
      id: 'u-1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Early task' }],
    }, { surfaceOp: 'append' });
    const a1s1 = session.append('assistant/message', {
      turn: 1, step: 1, stream: [],
      message: {
        id: 'a-1-1', role: 'assistant',
        source: { kind: 'model', provider: 'deepseek', model: 'deepseek-reasoner' },
        content: [{ type: 'tool-call', id: 'call-old', name: 'bash', arguments: '{"command":"echo old","description":"Old"}' }],
      },
    }, { surfaceOp: 'append' });
    const cOld = session.append('tool/call', { turn: 1, step: 1, callId: 'call-old', name: 'bash', arguments: '{"command":"echo old","description":"Old"}' });
    const rOld = session.append('tool/result', {
      turn: 1, step: 1,
      message: { id: 'tr-old', role: 'tool', toolCallId: 'call-old', source: { kind: 'tool', callId: 'call-old' }, isError: false, content: [{ type: 'text', text: 'old output' }] },
      meta: { cwd: dir },
    }, { surfaceOp: 'append', sourceEventSeqs: [cOld.seq] });
    session.append('step/end', { turn: 1, step: 1 });
    session.append('step/start', { turn: 1, step: 2 });
    const a1s2 = session.append('assistant/message', {
      turn: 1, step: 2, stream: [],
      message: { id: 'a-1-2', role: 'assistant', source: { kind: 'model', provider: 'deepseek', model: 'deepseek-reasoner' }, content: [{ type: 'text', text: 'Turn 1 done' }] },
    }, { surfaceOp: 'append' });
    session.append('step/end', { turn: 1, step: 2 });
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });

    // Compaction replacing Turn 1
    const cStart = session.append('compaction/start', { compactionId: 'cmp-1', turn: null });
    const cSum = session.append('compaction/summary', {
      compactionId: 'cmp-1',
      summary: [{ type: 'text', text: '## Summary\n- Turn 1 finished' }],
      shadowedRange: { start: u1.seq, end: a1s2.seq },
      shadowedSeqs: [u1.seq, a1s1.seq, rOld.seq, a1s2.seq],
      shadowedTokenCount: 500,
      provider: 'deepseek',
      model: 'deepseek-reasoner',
    });
    session.append('user/message', {
      id: 'cp-1', role: 'user', source: { kind: 'compaction', compactionId: 'cmp-1' },
      content: [
        { type: 'text', text: 'Preamble\n\n<compacted-summary>' },
        { type: 'text', text: '## Summary\n- Turn 1 finished' },
        { type: 'text', text: '</compacted-summary>' },
      ],
    }, {
      surfaceOp: { op: 'replace', startSeq: u1.seq, endSeq: a1s2.seq },
      sourceEventSeqs: [cStart.seq, cSum.seq, u1.seq, a1s1.seq, rOld.seq, a1s2.seq],
    });
    session.append('compaction/end', { compactionId: 'cmp-1', turn: null });

    // Turn 2 (active): multi-step with parallel bash (later pruned by tool-result-pruner) + read_image (later image/offload)
    session.append('turn/start', { turn: 2 });
    session.append('user/message', {
      id: 'u-2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Check logs and screenshot' }],
    }, { surfaceOp: 'append' });
    session.append('step/start', { turn: 2, step: 1 });
    const a2s1 = session.append('assistant/message', {
      turn: 2, step: 1, stream: [],
      message: {
        id: 'a-2-1', role: 'assistant',
        source: { kind: 'model', provider: 'deepseek', model: 'deepseek-reasoner', replayState: { sig: 'active-step1' } },
        content: [
          { type: 'reasoning', text: 'Inspecting log and screenshot' },
          { type: 'text', text: 'Checking both.' },
          { type: 'tool-call', id: 'call-pruned', name: 'bash', arguments: '{"command":"cat huge.log","description":"Read huge log"}' },
          { type: 'tool-call', id: 'call-img', name: 'read_image', arguments: '{"file_path":"shot.png"}' },
        ],
      },
    }, { surfaceOp: 'append' });
    const cPruned = session.append('tool/call', { turn: 2, step: 1, callId: 'call-pruned', name: 'bash', arguments: '{"command":"cat huge.log","description":"Read huge log"}' });
    const cImg = session.append('tool/call', { turn: 2, step: 1, callId: 'call-img', name: 'read_image', arguments: '{"file_path":"shot.png"}' });
    const rPruned = session.append('tool/result', {
      turn: 2, step: 1,
      message: {
        id: 'tr-pruned', role: 'tool', toolCallId: 'call-pruned', source: { kind: 'tool', callId: 'call-pruned' }, isError: true,
        content: [{ type: 'text', text: 'FULL HUGE LOG OUTPUT LINE 1..9999\n[exit code: 2]' }],
      },
      error: { name: 'BashError', code: 'EXIT_2' },
      meta: { cwd: dir, stopped: true },
    }, { surfaceOp: 'append', sourceEventSeqs: [cPruned.seq] });
    const rImg = session.append('tool/result', {
      turn: 2, step: 1,
      message: {
        id: 'tr-img', role: 'tool', toolCallId: 'call-img', source: { kind: 'tool', callId: 'call-img' }, isError: false,
        content: [
          { type: 'text', text: '<path>shot.png</path>\n<type>image</type>\n<content>\nimage\n</content>' },
          { type: 'image', attachment: { attachmentId: 'att-shot', mediaType: 'image/png', bytes: 2048, width: 100, height: 100 } },
        ],
      },
      meta: { path: `${dir}/shot.png` },
    }, { surfaceOp: 'append', sourceEventSeqs: [cImg.seq] });
    session.append('step/end', { turn: 2, step: 1 });

    // Simulate compaction-tool-result-pruner replacing rPruned on surface
    session.append('compaction/prune', {
      shadowedRange: { start: rPruned.seq, end: rPruned.seq },
      shadowedSeqs: [rPruned.seq],
      shadowedTokenCount: 8000,
    });
    const rPrunedReplacement = session.append('tool/result', {
      turn: 2, step: 1,
      message: {
        id: 'tr-pruned', role: 'tool', toolCallId: 'call-pruned', source: { kind: 'tool', callId: 'call-pruned' }, isError: true,
        content: [{ type: 'text', text: 'FULL HUGE...[pruned]...[exit code: 2]' }],
      },
      error: { name: 'BashError', code: 'EXIT_2' },
      meta: { cwd: dir, stopped: true },
    }, { surfaceOp: { op: 'replace', startSeq: rPruned.seq, endSeq: rPruned.seq }, sourceEventSeqs: [rPruned.seq] });

    // Simulate image/offload on rImg
    session.append('image/offload', { targets: [{ seq: rImg.seq, imageIndexes: [0] }] });

    session.append('step/start', { turn: 2, step: 2 });
    session.append('assistant/message', {
      turn: 2, step: 2, stream: [],
      message: { id: 'a-2-2', role: 'assistant', source: { kind: 'model', provider: 'deepseek', model: 'deepseek-reasoner' }, content: [{ type: 'text', text: 'Final summary.' }] },
    }, { surfaceOp: 'append' });
    session.append('step/end', { turn: 2, step: 2 });
    session.append('turn/end', { turn: 2, reason: { kind: 'completed' } });
    await ctx.sessions.flush(session);

    const activeBeforeShadowedEdit = structuredClone(session.deriveMessages());

    // 1) Inspect shadowed Turn 1 tool call & edit it -> zero active context change (KV cache safe!)
    const inspOld = await callRoute('GET', `/message-tree?inspect=tool&sessionId=${srcId}&callId=call-old`);
    assert.equal(inspOld.status, 200);
    assert.equal(inspOld.json.shadowedByCompaction, true);
    const editOld = await callRoute('POST', '/message-tree', {
      action: 'edit-tool',
      sessionId: srcId,
      callId: 'call-old',
      resultText: 'edited historical output',
    });
    assert.equal(editOld.status, 200, JSON.stringify(editOld.json));
    const s1 = ctx.sessions.get(editOld.json.sessionId);
    assert.equal(s1.snapshotEvents()[rOld.seq].data.message.content[0].text, 'edited historical output');
    assert.deepEqual(s1.deriveMessages(), activeBeforeShadowedEdit, 'Editing compaction-shadowed tool must not alter active context');

    // 2) Inspect pruned Turn 2 bash call (NOT shadowed by compaction, flagged prunedByResultPruner)
    const inspPruned = await callRoute('GET', `/message-tree?inspect=tool&sessionId=${s1.id}&callId=call-pruned`);
    assert.equal(inspPruned.status, 200);
    assert.equal(inspPruned.json.shadowedByCompaction, false);
    assert.equal(inspPruned.json.prunedByResultPruner, true);
    assert.equal(inspPruned.json.effectiveResultSeq, rPrunedReplacement.seq);
    assert.equal(inspPruned.json.resultBlocks[0].text, 'FULL HUGE LOG OUTPUT LINE 1..9999\n[exit code: 2]');

    // Edit pruned bash call arguments + output + flip isError true -> false
    // Must pass real Session assertToolResultRewrite (isDeepEqualJson) & update active surface!
    const editPruned = await callRoute('POST', '/message-tree', {
      action: 'edit-tool',
      sessionId: s1.id,
      callId: 'call-pruned',
      arguments: '{"command":"tail -n 5 huge.log","description":"Read tail of log"}',
      resultBlocks: [{ blockIndex: 0, text: 'OK: last 5 lines clean\n[exit code: 0]' }],
      isError: false,
    });
    assert.equal(editPruned.status, 200, JSON.stringify(editPruned.json));
    const s2 = ctx.sessions.get(editPruned.json.sessionId);
    const msgs2 = s2.deriveMessages();
    const derivedAsst2 = msgs2.find((m) => m.id === 'a-2-1');
    const derivedBashCall = derivedAsst2.content.find((b) => b.type === 'tool-call' && b.id === 'call-pruned');
    assert.equal(derivedBashCall.arguments, '{"command":"tail -n 5 huge.log","description":"Read tail of log"}');
    const derivedBashRes = msgs2.find((m) => m.role === 'tool' && m.toolCallId === 'call-pruned');
    assert.equal(derivedBashRes.isError, false);
    assert.deepEqual(derivedBashRes.content, [{ type: 'text', text: 'OK: last 5 lines clean\n[exit code: 0]' }]);
    assert.equal(s2.snapshotEvents()[rPruned.seq].data.error, undefined);
    assert.equal(s2.snapshotEvents()[rPrunedReplacement.seq].data.error, undefined);
    assert.deepEqual(s2.snapshotEvents()[rPrunedReplacement.seq].data.meta, { cwd: dir });

    // 3) Edit read_image result text while image/offload projection stays valid!
    const editImg = await callRoute('POST', '/message-tree', {
      action: 'edit-tool',
      sessionId: s2.id,
      callId: 'call-img',
      resultBlocks: [{ blockIndex: 0, text: '<path>shot.png</path>\n<type>image</type>\n<content>\nedited note\n</content>' }],
    });
    assert.equal(editImg.status, 200, JSON.stringify(editImg.json));
    const s3 = ctx.sessions.get(editImg.json.sessionId);
    const derivedImgRes = s3.deriveMessages().find((m) => m.role === 'tool' && m.toolCallId === 'call-img');
    assert.equal(derivedImgRes.content[0].text, '<path>shot.png</path>\n<type>image</type>\n<content>\nedited note\n</content>');
    assert.equal(derivedImgRes.content[1].type, 'image');
    assert.equal(derivedImgRes.content[1].offloaded, true, 'image/offload projection must remain intact after editing text block');

    // 4) Edit intermediate assistant step (a-2-1) thinking & text while keeping tool-calls intact
    const editStep = await callRoute('POST', '/message-tree', {
      action: 'edit-assistant',
      sessionId: s3.id,
      eventSeq: a2s1.seq,
      messageId: 'a-2-1',
      blocks: [
        { blockIndex: 0, text: 'Refined intermediate reasoning' },
        { blockIndex: 1, text: 'Refined step announcement.' },
      ],
    });
    assert.equal(editStep.status, 200, JSON.stringify(editStep.json));
    const s4 = ctx.sessions.get(editStep.json.sessionId);
    const finalMessages = s4.deriveMessages();
    const finalStepAsst = finalMessages.find((m) => m.id === 'a-2-1');
    assert.equal(finalStepAsst.content[0].text, 'Refined intermediate reasoning');
    assert.equal(finalStepAsst.content[1].text, 'Refined step announcement.');
    assert.equal(finalStepAsst.content.filter((b) => b.type === 'tool-call').length, 2);

    // 5) Validate wire serialization through BOTH real DSH LLM adapters (DeepSeek Messages + pi-ai)
    // Project offloaded images to text placeholders as LlmRuntime does before adapter serialization
    const textMessages = finalMessages.map((m) => ({
      ...m,
      content: m.content.map((b) => b.type === 'image' && b.offloaded ? { type: 'text', text: '[offloaded image]' } : b),
    }));
    const dsWire = deepseekSerializeMod.serialize(
      { model: 'deepseek-reasoner', messages: textMessages, reasoningEffort: 'high' },
      { models: [{ id: 'deepseek-reasoner', maxTokens: 8192 }], defaults: { reasoningEffort: 'high' }, maxTokens: 8192 },
      textMessages,
      new Map(),
      () => undefined,
    );
    assert.ok(dsWire.messages.length > 0, 'DeepSeek Messages serialization must succeed');
    const piWire = piContextMod.toPiContext({ model: 'gpt-5', messages: textMessages });
    assert.ok(piWire.messages.length > 0, 'pi-ai context conversion must succeed');

    // 6) Cold restore from persistence (JSONL & SQLite) with imageOffloadProjection reproduces identical active history
    await disposeDurable(s4.id);
    const cold = await ctx.sessionQuery.readSession(s4.id);
    const restored = sessionMod.Session.fromRestore(
      s4.id,
      cold.events,
      cold.session,
      cold.inheritedEventCount,
      'detached',
      ctx.sessions.messageProjections,
    );
    assert.deepEqual(restored.deriveMessages(), finalMessages, `Cold restore (${mode}) must match live derived messages`);
  }
});

test('client UI wraps tool-call and intermediate assistant-step renderers, validates JSON, omits output, preserves replayState on result-only edits, and restores cleanly on dispose', async (t) => {
  const bundle = readFileSync(CLIENT_BUNDLE, 'utf8');
  const dom = new JSDOM('<!doctype html><html><head></head><body><div id="root"></div></body></html>', {
    url: 'https://message-edit.test/',
  });
  const previous = new Map();
  for (const [k, v] of Object.entries({ window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true })) {
    previous.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v });
  }
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(dom.window.document.getElementById('root'));
  t.after(async () => {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [k, d] of previous) {
      if (d) Object.defineProperty(globalThis, k, d);
      else delete globalThis[k];
    }
  });

  const posts = [];
  const opens = [];
  let rowClicks = 0;

  dom.window.fetch = async (url, init) => {
    const u = String(url);
    if (u.includes('inspect=tool') && u.includes('callId=call-1')) {
      return {
        ok: true,
        json: async () => ({
          sessionId: 's1',
          turn: 1,
          step: 1,
          callId: 'call-1',
          name: 'bash',
          arguments: '{"command":"ls -la","description":"List files"}',
          hasResult: true,
          isError: false,
          resultBlocks: [{ blockIndex: 0, type: 'text', text: 'fileA\nfileB\n'.repeat(200) }],
          nonTextBlockCount: 1,
          imageBlockCount: 1,
          prunedByResultPruner: true,
          shadowedByCompaction: false,
          estimatedCallTokens: 15,
          estimatedActiveResultTokens: 500,
        }),
      };
    }
    if (u.includes('inspect=tool') && u.includes('callId=call-2')) {
      return {
        ok: true,
        json: async () => ({
          sessionId: 's1',
          turn: 1,
          step: 1,
          callId: 'call-2',
          name: 'read',
          arguments: '{"file_path":"a.ts"}',
          hasResult: true,
          isError: false,
          resultBlocks: [{ blockIndex: 0, type: 'text', text: 'original read body' }],
          nonTextBlockCount: 0,
          imageBlockCount: 0,
          prunedByResultPruner: false,
          shadowedByCompaction: false,
          estimatedCallTokens: 8,
          estimatedActiveResultTokens: 10,
        }),
      };
    }
    if (u.includes('inspect=assistant') && u.includes('messageId=a-mid')) {
      return {
        ok: true,
        json: async () => ({
          sessionId: 's1',
          turn: 1,
          step: 1,
          eventSeq: 5,
          messageId: 'a-mid',
          hasToolCalls: true,
          shadowedByCompaction: false,
          blocks: [
            { blockIndex: 0, type: 'reasoning', text: 'Mid thought' },
            { blockIndex: 1, type: 'text', text: 'Mid text' },
          ],
        }),
      };
    }
    if (init?.method === 'POST') {
      const payload = JSON.parse(init.body);
      posts.push(payload);
      return {
        ok: true,
        json: async () => ({ sessionId: `s-next-${posts.length}`, retire: payload.retire, retiredSessionId: 's1' }),
      };
    }
    return {
      ok: true,
      json: async () => ({ sessionId: 's1', versions: [{ sessionId: 's1', createdAt: 1, turns: [] }] }),
    };
  };

  let plugin;
  dom.window.__ModuleLoader__ = {
    load({ factory }) {
      plugin = factory((name) => (name === 'react' ? React : {}));
    },
  };
  runInNewContext(bundle, { window: dom.window, console });

  // Build mock native entries for tool-call and assistant-step in conversation.chat.node
  function OriginalToolCallTree(props) {
    return React.createElement('div', {
      className: 'native-tool-row',
      onClick: () => { rowClicks += 1; },
    }, `NativeTool:${props.node.data.root.callId}`);
  }
  function OriginalAssistantNodeView(props) {
    return React.createElement('div', { className: 'native-asst-step' }, `NativeStep:${props.node.data.finalNode?.messageId}`);
  }
  const chatNodeEntries = [
    { options: { key: 'tool-call' }, component: OriginalToolCallTree },
    { options: { key: 'assistant-step' }, component: OriginalAssistantNodeView },
  ];
  const disposers = [];
  const locale = createLocale(['en']);
  const sessions = {
    list: {
      getSnapshot: () => ({
        phase: 'ready',
        ids: ['s1', 's-next-1', 's-next-2', 's-next-3'],
        byId: {
          s1: { id: 's1', running: false },
          's-next-1': { id: 's-next-1', running: false },
          's-next-2': { id: 's-next-2', running: false },
          's-next-3': { id: 's-next-3', running: false },
        },
      }),
      subscribe: () => () => {},
    },
  };
  plugin.apply({
    get: (name) => ({
      locale,
      sessions,
      uiWorkspace: { openSession(id) { opens.push(id); } },
      slots: {
        entriesOfSlot: (slotName) => (slotName === 'conversation.chat.node' ? chatNodeEntries : []),
        inject: (_name, fn) => {
          const dispose = fn();
          if (typeof dispose === 'function') disposers.push(dispose);
          return dispose;
        },
        register: () => () => {},
      },
    })[name],
    effect: (fn) => {
      const dispose = fn();
      if (typeof dispose === 'function') disposers.push(dispose);
    },
  });

  const WrappedToolTree = chatNodeEntries[0].component;
  const WrappedAssistantStep = chatNodeEntries[1].component;
  assert.notEqual(WrappedToolTree, OriginalToolCallTree);
  assert.notEqual(WrappedAssistantStep, OriginalAssistantNodeView);

  const settledTurn = { turn: 1, status: 'closed' };
  const openTurn = { turn: 2, status: 'open' };
  const closingTail = { closing: { finalNode: { seq: 20, messageId: 'a-final' } } };

  await act(async () => {
    root.render(React.createElement('div', null,
      // 1) Running / open-turn tool call -> must NOT render edit button
      React.createElement(WrappedToolTree, {
        sessionId: 's1',
        node: { kind: 'tool-call', location: { kind: 'step', turn: openTurn }, data: { root: { kind: 'tool-result', callId: 'call-open', subCalls: [] } } },
      }),
      // 2) Settled pruned bash call
      React.createElement(WrappedToolTree, {
        sessionId: 's1',
        node: { kind: 'tool-call', location: { kind: 'step', turn: settledTurn }, data: { root: { kind: 'tool-result', callId: 'call-1', subCalls: [] } } },
      }),
      // 3) Settled read call (for result-only edit test)
      React.createElement(WrappedToolTree, {
        sessionId: 's1',
        node: { kind: 'tool-call', location: { kind: 'step', turn: settledTurn }, data: { root: { kind: 'tool-result', callId: 'call-2', subCalls: [] } } },
      }),
      // 4) Intermediate assistant step split into reasoning + response parts -> only response part renders button
      React.createElement(WrappedAssistantStep, {
        sessionId: 's1',
        groupPart: 'reasoning',
        useTurnData: () => closingTail,
        node: {
          kind: 'assistant-step',
          location: { kind: 'step', turn: settledTurn },
          data: { status: 'settled', finalNode: { seq: 5, messageId: 'a-mid' }, blocks: [{ kind: 'reasoning', text: 'Mid thought' }, { kind: 'text', text: 'Mid text' }] },
        },
      }),
      React.createElement(WrappedAssistantStep, {
        sessionId: 's1',
        groupPart: 'response',
        useTurnData: () => closingTail,
        node: {
          kind: 'assistant-step',
          location: { kind: 'step', turn: settledTurn },
          data: { status: 'settled', finalNode: { seq: 5, messageId: 'a-mid' }, blocks: [{ kind: 'reasoning', text: 'Mid thought' }, { kind: 'text', text: 'Mid text' }] },
        },
      }),
      // 5) Closing assistant step -> must NOT render duplicate step button
      React.createElement(WrappedAssistantStep, {
        sessionId: 's1',
        useTurnData: () => closingTail,
        node: {
          kind: 'assistant-step',
          location: { kind: 'step', turn: settledTurn },
          data: { status: 'settled', finalNode: { seq: 20, messageId: 'a-final' }, blocks: [{ kind: 'text', text: 'Final' }] },
        },
      }),
    ));
  });

  // Verify exact edit button counts
  assert.equal(dom.window.document.querySelectorAll('button.mtx-tool-edit-btn').length, 2, 'Only settled closed-turn root tool calls get edit buttons');
  assert.equal(dom.window.document.querySelectorAll('button.mtx-step-edit-btn').length, 1, 'Intermediate step renders exactly one edit button across split parts and skips closing step');

  // Open call-1 editor; clicking edit button must not trigger underlying native row click
  const call1Btn = dom.window.document.querySelector('[data-mtx-tool-call="call-1"] > button.mtx-tool-edit-btn');
  await act(async () => { call1Btn.click(); });
  assert.equal(rowClicks, 0, 'Edit button click must not bubble to native tool row');

  const editor1 = dom.window.document.querySelector('.mtx-tool-editor[data-tool-editor="call-1"]');
  assert.ok(editor1, 'ToolCallEditor must mount inline below tool call');
  assert.match(editor1.textContent, /Pruned in context/);
  assert.match(editor1.textContent, /1 image\(s\) kept as-is/);

  const argsArea = editor1.querySelector('textarea[data-tool-field="arguments"]');
  assert.match(argsArea.value, /\n {2}"command": "ls -la"/, 'Arguments should be pretty-printed in editor');

  // Invalid JSON disables Save button and shows inline validation error
  const taSetter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value').set;
  await act(async () => {
    taSetter.call(argsArea, '{invalid');
    argsArea.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  });
  let saveBtn = editor1.querySelector('.mtx-asst-actions button[data-primary]');
  assert.equal(saveBtn.disabled, true);
  assert.match(editor1.textContent, /Arguments must be a valid JSON object/);

  // Fix JSON, format it, check Mark as error, click Replace with [omitted], and Save
  await act(async () => {
    taSetter.call(argsArea, '{"command":"ls","description":"Short"}');
    argsArea.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  });
  const formatBtn = editor1.querySelector('button[data-tool-act="format-json"]');
  await act(async () => { formatBtn.click(); });
  assert.match(argsArea.value, /\n {2}"command": "ls"/);

  const errCheckbox = editor1.querySelector('input[data-tool-field="is-error"]');
  await act(async () => { errCheckbox.click(); });
  const omitBtn = editor1.querySelector('button[data-tool-act="omit-output"]');
  await act(async () => { omitBtn.click(); });

  saveBtn = editor1.querySelector('.mtx-asst-actions button[data-primary]');
  assert.equal(saveBtn.disabled, false);
  await act(async () => { saveBtn.click(); });

  assert.equal(posts.length, 1);
  assert.equal(posts[0].action, 'edit-tool');
  assert.equal(posts[0].callId, 'call-1');
  assert.equal(posts[0].arguments, '{"command":"ls","description":"Short"}');
  assert.equal(posts[0].isError, true);
  assert.deepEqual(posts[0].resultBlocks, [{ blockIndex: 0, text: '[omitted]' }]);

  // Open call-2 editor and edit ONLY result -> payload must omit arguments and name (preserving replayState on host)
  const call2Btn = dom.window.document.querySelector('[data-mtx-tool-call="call-2"] > button.mtx-tool-edit-btn');
  await act(async () => { call2Btn.click(); });
  const editor2 = dom.window.document.querySelector('.mtx-tool-editor[data-tool-editor="call-2"]');
  assert.ok(editor2);
  const saveBtn2Initial = editor2.querySelector('.mtx-asst-actions button[data-primary]');
  assert.equal(saveBtn2Initial.disabled, true, 'Save stays disabled when nothing changed on non-pruned call');
  const resArea2 = editor2.querySelector('textarea[data-tool-field="result"]');
  await act(async () => {
    taSetter.call(resArea2, 'edited read body');
    resArea2.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  });
  await act(async () => { editor2.querySelector('.mtx-asst-actions button[data-primary]').click(); });

  assert.equal(posts.length, 2);
  assert.equal(posts[1].action, 'edit-tool');
  assert.equal(posts[1].callId, 'call-2');
  assert.equal(posts[1].name, undefined);
  assert.equal(posts[1].arguments, undefined, 'Unchanged pretty-printed arguments must not be sent as a call edit');
  assert.deepEqual(posts[1].resultBlocks, [{ blockIndex: 0, text: 'edited read body' }]);

  // Open intermediate assistant step editor -> clear both thinking & text (allowed because hasToolCalls: true) -> Save
  const stepBtn = dom.window.document.querySelector('[data-mtx-assistant-step="a-mid"] > button.mtx-step-edit-btn');
  await act(async () => { stepBtn.click(); });
  const stepEditor = dom.window.document.querySelector('[data-mtx-assistant-step="a-mid"] .mtx-asst-editor');
  assert.ok(stepEditor, 'Intermediate step editor must mount inline');
  const stepAreas = stepEditor.querySelectorAll('textarea.mtx-asst-textarea');
  assert.equal(stepAreas.length, 2);
  await act(async () => {
    taSetter.call(stepAreas[0], '');
    stepAreas[0].dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    taSetter.call(stepAreas[1], 'Updated mid step');
    stepAreas[1].dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  });
  await act(async () => { stepEditor.querySelector('.mtx-asst-actions button[data-primary]').click(); });

  assert.equal(posts.length, 3);
  assert.equal(posts[2].action, 'edit-assistant');
  assert.equal(posts[2].messageId, 'a-mid');
  assert.equal(posts[2].eventSeq, 5);
  assert.equal(posts[2].preserveFollowing, true);
  assert.deepEqual(posts[2].blocks, [
    { blockIndex: 0, text: '' },
    { blockIndex: 1, text: 'Updated mid step' },
  ]);
  assert.deepEqual(opens, ['s-next-1', 's-next-2', 's-next-3']);

  // Disposing restores original native components cleanly
  for (const dispose of disposers.reverse()) dispose();
  assert.equal(chatNodeEntries[0].component, OriginalToolCallTree);
  assert.equal(chatNodeEntries[1].component, OriginalAssistantNodeView);
});
