import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { apply } from '../lib/index.js';
import { createLocale } from './fixtures/locale-runtime.mjs';

const CLIENT_BUNDLE = new URL('../lib/client.js', import.meta.url);
const DSH_ROOT = 'D:/Git/deepseek-harness';

function createHostHarness(options = {}) {
  const records = new Map();
  const agents = new Map();
  const disposedAgents = [];
  const removedSessions = [];
  const archivedSessions = [];
  const detachedFromWorkspaces = [];
  const workspaceSessions = new Set();
  const pinnedSessionIds = [];
  let route;

  function makeRecord(id, events = [], meta = {}, inheritedEventCount = 0) {
    const header = { id, createdAt: events.length + 1, cwd: '/qa-rp', isSeeded: meta.isSeeded ?? false, ...meta };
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

  function append(record, type, data, extra) {
    const event = {
      seq: record.events.length,
      time: record.events.length + 100,
      type,
      data,
      ...extra === undefined ? {} : { extra },
    };
    record.events.push(event);
    return event;
  }

  function makeAgent(record) {
    const agent = {
      session: record.session,
      options: { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' },
      inbox: {
        clear() {},
      },
      runMaintenance: (fn) => fn(),
      cancel() {},
      whenIdle: async () => {},
      followup(message) {
        const nextTurn = (record.events.findLast((e) => e.type === 'turn/start')?.data.turn ?? 0) + 1;
        append(record, 'turn/start', { turn: nextTurn });
        append(record, 'user/message', message, { surfaceOp: 'append' });
        append(record, 'turn/end', { turn: nextTurn, reason: { kind: 'completed' } });
      },
    };
    agents.set(record.session.id, agent);
    return agent;
  }

  const root = makeRecord('s-root', []);
  append(root, 'request/header', { header: { config: { provider: 'deepseek', model: 'deepseek-reasoner' } } });
  append(root, 'turn/start', { turn: 1 });
  const u1 = append(root, 'user/message', {
    id: 'msg-u1', role: 'user', source: { kind: 'user' },
    content: [{ type: 'text', text: 'Enter the tavern.' }],
  }, { surfaceOp: 'append' });
  append(root, 'step/start', { turn: 1, step: 1 });
  const a1 = append(root, 'assistant/message', {
    turn: 1,
    step: 1,
    stream: { thinking: 'Think original', text: 'Original reply' },
    message: {
      id: 'msg-a1',
      role: 'assistant',
      source: { kind: 'model', provider: 'deepseek', model: 'deepseek-reasoner', replayState: { signature: 'sig-old' } },
      content: [
        { type: 'reasoning', text: 'Think original' },
        { type: 'text', text: 'Original reply' },
      ],
    },
  });
  append(root, 'step/end', { turn: 1, step: 1 });
  append(root, 'turn/end', { turn: 1, reason: { kind: 'completed' } });
  makeAgent(root);

  const registryState = {
    archivedSessionIds: [],
    pinnedSessionIds,
  };

  const persistence = {
    ...(options.withoutRemove ? {} : {
      async remove(id) {
        removedSessions.push(id);
        const rec = records.get(id);
        if (!rec) return false;
        rec.live = false;
        records.delete(id);
        return true;
      },
    }),
  };

  const ctx = {
    logger: { warn: () => {}, error: () => {} },
    get(name) { return this[name]; },
    effect(fn) { fn(); },
    webServer: { register(spec) { route = spec.handler; return () => {}; } },
    sessions: {
      get(id) { const r = records.get(id); return r?.live ? r.session : undefined; },
      flush: async () => {},
    },
    sessionPersistence: persistence,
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
      get archivedSessionIds() { return registryState.archivedSessionIds; },
      list: () => [{
        sessionIds: [...workspaceSessions],
        async attachSession(id) { workspaceSessions.add(id); },
        async detachSession(id) { detachedFromWorkspaces.push(id); workspaceSessions.delete(id); },
      }],
      requireState: () => registryState,
      async setState(next) {
        registryState.archivedSessionIds = next.archivedSessionIds;
        registryState.pinnedSessionIds = next.pinnedSessionIds;
      },
      enqueueOperation: (fn) => fn(),
      async archiveSession(id) {
        archivedSessions.push(id);
        if (!registryState.archivedSessionIds.includes(id)) registryState.archivedSessionIds.push(id);
      },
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

  async function invoke(method, url, body, headers) {
    const payload = body === undefined ? [] : [typeof body === 'string' ? body : JSON.stringify(body)];
    const req = Readable.from(payload);
    req.method = method;
    req.url = url;
    req.headers = headers;
    let status = 0;
    let json = {};
    await route(req, {
      writeHead(code) { status = code; },
      end(raw) { json = raw ? JSON.parse(raw) : {}; },
    });
    return { status, json };
  }

  return {
    records,
    agents,
    disposedAgents,
    removedSessions,
    archivedSessions,
    detachedFromWorkspaces,
    u1,
    a1,
    makeRecord,
    makeAgent,
    append,
    invoke,
  };
}

test('inspect=assistant and edit-assistant support reasoning + text edits, clear empty thinking, and drop replayState', async () => {
  const h = createHostHarness();
  const inspected = await h.invoke('GET', '/message-tree?inspect=assistant&sessionId=s-root&messageId=msg-a1');
  assert.equal(inspected.status, 200);
  assert.equal(inspected.json.turn, 1);
  assert.equal(inspected.json.messageId, 'msg-a1');
  assert.equal(inspected.json.hasToolCalls, false);
  assert.deepEqual(inspected.json.blocks, [
    { blockIndex: 0, type: 'reasoning', text: 'Think original' },
    { blockIndex: 1, type: 'text', text: 'Original reply' },
  ]);

  const edited = await h.invoke('POST', '/message-tree', {
    action: 'edit-assistant',
    sessionId: 's-root',
    messageId: 'msg-a1',
    retire: 'keep',
    blocks: [
      { blockIndex: 0, text: '   ' },
      { blockIndex: 1, text: 'Edited RP reply' },
    ],
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.json));
  assert.equal(edited.json.retire, 'keep');
  assert.equal(edited.json.retiredSessionId, undefined);

  const childRec = h.records.get(edited.json.sessionId);
  assert.ok(childRec, 'child session must exist');
  const assistantEvent = childRec.events.findLast((e) => e.type === 'assistant/message');
  assert.equal(assistantEvent.data.message.source.replayState, undefined, 'replayState must be stripped');
  assert.deepEqual(assistantEvent.data.message.content, [{ type: 'text', text: 'Edited RP reply' }]);
  assert.ok(Array.isArray(assistantEvent.data.stream));
  assert.equal(childRec.events.filter((e) => e.type === 'turn/end').length, 1);
  assert.equal(childRec.events.at(-1).type, 'message-tree/version');

  const emptyRejected = await h.invoke('POST', '/message-tree', {
    action: 'edit-assistant',
    sessionId: 's-root',
    messageId: 'msg-a1',
    blocks: [
      { blockIndex: 0, text: '' },
      { blockIndex: 1, text: '   ' },
    ],
  });
  assert.equal(emptyRejected.status, 400);
  assert.equal(emptyRejected.json.code, 'empty-text');
});

test('edit-assistant supports preserveFollowing on steps with tool calls while refusing truncation', async () => {
  const h = createHostHarness();
  const toolRec = h.makeRecord('s-tools', []);
  h.append(toolRec, 'request/header', { header: { config: { provider: 'deepseek', model: 'deepseek-reasoner' } } });
  h.append(toolRec, 'turn/start', { turn: 1 });
  h.append(toolRec, 'user/message', {
    id: 'u-tool', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Run tool' }],
  });
  h.append(toolRec, 'step/start', { turn: 1, step: 1 });
  h.append(toolRec, 'assistant/message', {
    turn: 1,
    step: 1,
    message: {
      id: 'a-tool',
      role: 'assistant',
      source: { kind: 'model', provider: 'deepseek', model: 'deepseek-reasoner', replayState: { sig: 'old' } },
      content: [
        { type: 'reasoning', text: 'Initial thought' },
        { type: 'text', text: 'Checking...' },
        { type: 'tool-call', id: 'tc1', name: 'read', arguments: '{"file_path":"a.txt"}' },
      ],
    },
  });
  h.append(toolRec, 'tool/call', { turn: 1, step: 1, callId: 'tc1', name: 'read', arguments: '{"file_path":"a.txt"}' });
  h.append(toolRec, 'tool/result', {
    turn: 1,
    step: 1,
    message: { id: 'tr1', role: 'tool', toolCallId: 'tc1', source: { kind: 'tool', callId: 'tc1' }, isError: false, content: [{ type: 'text', text: 'file body' }] },
  });
  h.append(toolRec, 'step/end', { turn: 1, step: 1 });
  h.append(toolRec, 'turn/end', { turn: 1, reason: { kind: 'completed' } });
  h.makeAgent(toolRec);

  const inspected = await h.invoke('GET', '/message-tree?inspect=assistant&sessionId=s-tools&messageId=a-tool');
  assert.equal(inspected.status, 200);
  assert.equal(inspected.json.hasToolCalls, true);

  // Truncating a step with tool calls must still be refused so no dangling tool-call is created.
  const denied = await h.invoke('POST', '/message-tree', {
    action: 'edit-assistant',
    sessionId: 's-tools',
    messageId: 'a-tool',
    preserveFollowing: false,
    blocks: [{ blockIndex: 1, text: 'Changed' }],
  });
  assert.equal(denied.status, 409);
  assert.equal(denied.json.code, 'invalid-target');

  // Preserving following history edits reasoning/text in place while keeping tool-call & tool/result intact.
  const allowed = await h.invoke('POST', '/message-tree', {
    action: 'edit-assistant',
    sessionId: 's-tools',
    messageId: 'a-tool',
    retire: 'keep',
    blocks: [
      { blockIndex: 0, text: 'Refined intermediate thought' },
      { blockIndex: 1, text: '   ' },
    ],
  });
  assert.equal(allowed.status, 200, JSON.stringify(allowed.json));
  const editedRec = h.records.get(allowed.json.sessionId);
  const editedAsst = editedRec.events.find((e) => e.type === 'assistant/message');
  assert.equal(editedAsst.data.message.source.replayState, undefined);
  assert.deepEqual(editedAsst.data.message.content, [
    { type: 'reasoning', text: 'Refined intermediate thought' },
    { type: 'tool-call', id: 'tc1', name: 'read', arguments: '{"file_path":"a.txt"}' },
  ]);
  const keptResult = editedRec.events.find((e) => e.type === 'tool/result');
  assert.equal(keptResult.data.message.content[0].text, 'file body');
});

test('default retire="purge" disposes live agent, removes source, and omits parentSession to prevent ghost bloat; surviving sibling keeps bridge', async () => {
  const h = createHostHarness();

  // Turn 1 assistant reroll with omitted retire -> defaults to purge on solo source
  const purged = await h.invoke('POST', '/message-tree', {
    action: 'edit-assistant',
    sessionId: 's-root',
    messageId: 'msg-a1',
    blocks: [
      { blockIndex: 0, text: 'Better thinking' },
      { blockIndex: 1, text: 'Better reply' },
    ],
  });
  assert.equal(purged.status, 200, JSON.stringify(purged.json));
  assert.equal(purged.json.retire, 'purge');
  assert.equal(purged.json.retiredSessionId, 's-root');
  assert.deepEqual(h.disposedAgents, ['s-root']);
  assert.deepEqual(h.removedSessions, ['s-root']);
  assert.deepEqual(h.detachedFromWorkspaces, ['s-root']);
  assert.equal(h.records.has('s-root'), false);

  const childId = purged.json.sessionId;
  const childHeader = h.records.get(childId).session.header;
  assert.equal(childHeader.parentSession, undefined, 'Purged solo root leaves clean new root without parentSession');

  const tree = await h.invoke('GET', `/message-tree?sessionId=${childId}`);
  assert.equal(tree.status, 200);
  assert.equal(tree.json.versions.some((v) => v.deleted), false, 'Zero ghost tombstones left after RP purge');

  // Now create two surviving siblings under childId using keep, then purge childId -> remaining sibling still bridges
  const inspectedChild = await h.invoke('GET', `/message-tree?inspect=assistant&sessionId=${childId}&turn=1`);
  assert.equal(inspectedChild.status, 200);
  const childMsgId = inspectedChild.json.messageId;

  const sib = await h.invoke('POST', '/message-tree', {
    action: 'edit-assistant',
    sessionId: childId,
    messageId: childMsgId,
    retire: 'keep',
    blocks: [{ blockIndex: 1, text: 'Sibling keep' }],
  });
  assert.equal(sib.status, 200, JSON.stringify(sib.json));
  assert.equal(h.records.get(sib.json.sessionId).session.header.parentSession, childId);

  const second = await h.invoke('POST', '/message-tree', {
    action: 'edit-assistant',
    sessionId: childId,
    messageId: childMsgId,
    retire: 'purge',
    blocks: [{ blockIndex: 1, text: 'Replaced child' }],
  });
  assert.equal(second.status, 200, JSON.stringify(second.json));
  assert.equal(h.records.get(second.json.sessionId).session.header.parentSession, childId,
    'When source has another surviving child, parentSession is kept so sibling family remains connected');
});

test('retire="archive", retire fallback without persistence.remove, and user-edit followed by edit-assistant preserve edited prompt', async () => {
  // Fallback when persistence.remove does not exist
  const noRemove = createHostHarness({ withoutRemove: true });
  const fallback = await noRemove.invoke('POST', '/message-tree', {
    action: 'edit-assistant',
    sessionId: 's-root',
    messageId: 'msg-a1',
    blocks: [{ blockIndex: 1, text: 'Fallback archive' }],
  });
  assert.equal(fallback.status, 200);
  assert.equal(fallback.json.retire, 'archive');
  assert.equal(fallback.json.retiredSessionId, 's-root');
  assert.deepEqual(noRemove.archivedSessions, ['s-root']);
  assert.equal(noRemove.records.has('s-root'), true);

  // Explicit archive mode even when persistence.remove exists
  const h = createHostHarness();
  const arch = await h.invoke('POST', '/message-tree', {
    action: 'edit-assistant',
    sessionId: 's-root',
    messageId: 'msg-a1',
    retire: 'archive',
    blocks: [{ blockIndex: 1, text: 'Explicit archive' }],
  });
  assert.equal(arch.status, 200);
  assert.equal(arch.json.retire, 'archive');
  assert.equal(arch.json.retiredSessionId, 's-root');
  assert.deepEqual(h.removedSessions, []);
  assert.deepEqual(h.archivedSessions, ['s-root']);

  // User prompt edited with keep, then assistant reply edited on that child preserves edited user prompt
  const editedUser = await h.invoke('POST', '/message-tree', {
    action: 'edit',
    sessionId: 's-root',
    eventSeq: h.u1.seq,
    blockIndex: 0,
    text: 'Enter the secret library.',
    retire: 'keep',
  });
  assert.equal(editedUser.status, 200);
  const userBranchId = editedUser.json.sessionId;
  const branchRec = h.records.get(userBranchId);
  if (branchRec.events.at(-1)?.type === 'turn/end') branchRec.events.pop();
  h.append(branchRec, 'step/start', { turn: 1, step: 1 });
  h.append(branchRec, 'assistant/message', {
    turn: 1,
    step: 1,
    message: {
      id: 'msg-a1-branch',
      role: 'assistant',
      content: [{ type: 'text', text: 'Dusty shelves await.' }],
    },
  });
  h.append(branchRec, 'step/end', { turn: 1, step: 1 });
  h.append(branchRec, 'turn/end', { turn: 1, reason: { kind: 'completed' } });

  const editedAsst = await h.invoke('POST', '/message-tree', {
    action: 'edit-assistant',
    sessionId: userBranchId,
    messageId: 'msg-a1-branch',
    retire: 'keep',
    blocks: [{ blockIndex: 0, text: 'Whispering scrolls await.' }],
  });
  assert.equal(editedAsst.status, 200);
  const asstBranchRec = h.records.get(editedAsst.json.sessionId);
  const keptUserEvent = asstBranchRec.events.find((e) => e.type === 'user/message');
  assert.equal(keptUserEvent.data.content[0].text, 'Enter the secret library.');
  assert.equal(asstBranchRec.session.header.parentSession, userBranchId);
});

test('HTTP route rejects cross-origin POST (403) and oversized POST (413), and build-client --check reports stale bundle cleanly', async () => {
  const h = createHostHarness();
  const crossSite = await h.invoke('POST', '/message-tree', { action: 'activate', sessionId: 's-root' }, {
    'sec-fetch-site': 'cross-site',
    host: '127.0.0.1:3080',
  });
  assert.equal(crossSite.status, 403);
  assert.equal(crossSite.json.code, 'cross-origin');

  const mismatchOrigin = await h.invoke('POST', '/message-tree', { action: 'activate', sessionId: 's-root' }, {
    origin: 'https://evil.example',
    host: '127.0.0.1:3080',
  });
  assert.equal(mismatchOrigin.status, 403);
  assert.equal(mismatchOrigin.json.code, 'cross-origin');

  const huge = 'x'.repeat(4 * 1024 * 1024 + 32);
  const oversized = await h.invoke('POST', '/message-tree', huge, { host: '127.0.0.1:3080' });
  assert.equal(oversized.status, 413);
  assert.equal(oversized.json.code, 'payload-too-large');

  // Verify scripts/build-client.mjs --check fails cleanly with exit 1 when lib/client.js is absent
  const tempPkg = mkdtempSync(join(tmpdir(), 'msg-edit-build-check-'));
  try {
    cpSync(new URL('../package.json', import.meta.url), join(tempPkg, 'package.json'));
    cpSync(new URL('../scripts/build-client.mjs', import.meta.url), join(tempPkg, 'scripts/build-client.mjs'));
    cpSync(new URL('../plugin.client.js', import.meta.url), join(tempPkg, 'plugin.client.js'));
    let exitStatus = 0;
    let output = '';
    try {
      execFileSync(process.execPath, ['scripts/build-client.mjs', '--check'], { cwd: tempPkg, encoding: 'utf8' });
    } catch (error) {
      exitStatus = error.status;
      output = `${error.stderr ?? ''}\n${error.stdout ?? ''}`;
    }
    assert.equal(exitStatus, 1);
    assert.match(output, /stale/i);
  } finally {
    rmSync(tempPkg, { recursive: true, force: true });
  }
});

test('real DSH 0.4.0-alpha.1 JSONL & SQLite persistence runtime supports edit-assistant + purge/archive + turn continuation + cold restore + evaluatePluginCompatibility', async (t) => {
  assert.ok(existsSync(`${DSH_ROOT}/packages/core/session-store/lib/index.js`), 'Expected built DSH 0.4.0-alpha.1 packages');
  const { Context } = await import(pathToFileURL(`${DSH_ROOT}/packages/core/session/node_modules/@deepseek-ai/cordis/lib/index.js`).href);
  const { readFileSync } = await import('node:fs');
  const sessionStoreMod = await import(pathToFileURL(`${DSH_ROOT}/packages/core/session-store/lib/index.js`).href);
  const sessionDataMod = await import(pathToFileURL(`${DSH_ROOT}/packages/session/session-data-persisted/lib/index.js`).href);
  const jsonlMod = await import(pathToFileURL(`${DSH_ROOT}/packages/session/session-persistence-jsonl/lib/index.js`).href);
  const sqliteMod = await import(pathToFileURL(`${DSH_ROOT}/packages/session/session-persistence-sqlite/lib/index.js`).href);
  const appBootMod = await import(pathToFileURL(`${DSH_ROOT}/packages/boot/app-boot/lib/index.js`).href);
  const pluginManifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(appBootMod.evaluatePluginCompatibility(pluginManifest, {}, '0.4.0-alpha.1'), undefined);

  for (const mode of ['jsonl', 'sqlite']) {
    const dir = mkdtempSync(join(tmpdir(), `msg-edit-dsh-${mode}-`));
    const ctx = new Context();
    let route;
    const liveAgents = new Map();
    const dataHandles = new Map();
    const detachers = new Map();
    const archivedSessions = [];
    const removedEvents = [];

    t.after(async () => {
      for (const detach of detachers.values()) {
        try { detach(); } catch {}
      }
      for (const d of dataHandles.values()) {
        try { await d.close(); } catch {}
      }
      await ctx.fiber.dispose();
      rmSync(dir, { recursive: true, force: true });
    });

    await ctx.plugin(sessionStoreMod.default);
    await ctx.plugin(sessionDataMod.default);
    if (mode === 'jsonl') {
      await ctx.plugin(jsonlMod, { root: dir, compression: 'none' });
    } else {
      await ctx.plugin(sqliteMod, { root: dir, compression: 'none' });
    }
    ctx.on('session-persistence/removed', (id) => { removedEvents.push(id); });
    ctx.provide('sessionQuery', {
      async listSessions() {
        return ctx.sessionPersistence.list();
      },
      async readSession(id) {
        const data = await ctx.sessionData.open(id, { mode: 'read' });
        return {
          session: data.header,
          events: await data.readEvents(),
          inheritedEventCount: data.inheritedEventCount,
          persistedEventCount: data.persistedEventCount,
        };
      },
    });
    ctx.provide('webServer', { register(spec) { route = spec.handler; return () => {}; } });
    ctx.provide('workspaceRegistry', {
      archivedSessionIds: archivedSessions,
      list: () => [],
      async archiveSession(id) {
        if (!archivedSessions.includes(id)) archivedSessions.push(id);
      },
    });

    async function mountSessionData(data, agentOptions = { provider: 'deepseek', model: 'deepseek-reasoner' }) {
      const sessionId = data.header.id;
      const session = ctx.sessions.prepare(data, { mode: 'create' });
      await data.flush();
      dataHandles.set(sessionId, data);
      const detach = ctx.sessions.enter(session);
      detachers.set(sessionId, detach);
      ctx.sessions.announce(session);
      const agent = {
        session,
        options: agentOptions,
        inbox: { clear() {} },
        runMaintenance: (fn) => fn(),
        cancel() {},
        whenIdle: async () => {},
        followup(message) {
          const nextTurn = (session.snapshotEvents().findLast((e) => e.type === 'turn/start')?.data.turn ?? 0) + 1;
          session.append('turn/start', { turn: nextTurn });
          session.append('user/message', message, { surfaceOp: 'append' });
          session.append('turn/end', { turn: nextTurn, reason: { kind: 'completed' } });
        },
      };
      liveAgents.set(sessionId, agent);
      return agent;
    }

    async function enterDurableAgent(sessionId, opts = {}) {
      const data = await ctx.sessionData.create(sessionId, { cwd: dir, ...opts.meta });
      return mountSessionData(data, opts.agentOptions);
    }

    async function disposeDurableAgent(sessionId) {
      liveAgents.delete(sessionId);
      const session = ctx.sessions.get(sessionId);
      if (session) await ctx.sessions.flush(session);
      const detach = detachers.get(sessionId);
      if (detach) {
        detachers.delete(sessionId);
        detach();
      }
      const data = dataHandles.get(sessionId);
      if (data) {
        dataHandles.delete(sessionId);
        await data.close();
      }
      return true;
    }

    ctx.provide('agents', {
      get: (id) => liveAgents.get(id),
      async create() {
        throw new Error('AGENT_INVALID_OPTIONS: 0.4.0-alpha.1 must use sessionData.create + agents.createFromData');
      },
      async createFromData(data, opts = {}) {
        const agent = await mountSessionData(data, opts.agentOptions);
        await opts.setup?.({}, agent);
        return {
          agent,
          async dispose() { await disposeDurableAgent(data.header.id); },
        };
      },
      async dispose(id) {
        return disposeDurableAgent(id);
      },
    });

    apply({
      logger: console,
      get: (name) => ctx.get(name),
      on: (event, listener) => ctx.on(event, listener),
      effect: (fn) => fn(),
      webServer: ctx.get('webServer'),
      sessions: ctx.get('sessions'),
      sessionPersistence: ctx.get('sessionPersistence'),
      sessionQuery: ctx.get('sessionQuery'),
      workspaceRegistry: ctx.get('workspaceRegistry'),
      agents: ctx.get('agents'),
    });

    const sourceAgent = await enterDurableAgent(`src-${mode}`, { meta: { cwd: dir } });
    const source = sourceAgent.session;
    source.append('turn/start', { turn: 1 });
    source.append('user/message', {
      id: `u1-${mode}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Hello' }],
    }, { surfaceOp: 'append' });
    source.append('step/start', { turn: 1, step: 1 });
    source.append('assistant/message', {
      turn: 1,
      step: 1,
      stream: [],
      message: {
        id: `a1-${mode}`,
        role: 'assistant',
        source: { kind: 'model', provider: 'deepseek', model: 'deepseek-reasoner', replayState: { opaque: 'drop-me' } },
        content: [{ type: 'reasoning', text: 'Old chain' }, { type: 'text', text: 'Old answer' }],
      },
    }, { surfaceOp: 'append' });
    source.append('step/end', { turn: 1, step: 1 });
    source.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
    await ctx.sessions.flush(source);

    const req = Readable.from([JSON.stringify({
      action: 'edit-assistant',
      sessionId: `src-${mode}`,
      messageId: `a1-${mode}`,
      blocks: [
        { blockIndex: 0, text: 'Rewritten chain' },
        { blockIndex: 1, text: 'Rewritten answer' },
      ],
    })]);
    req.method = 'POST';
    req.url = '/message-tree';
    let status = 0;
    let body = {};
    await route(req, {
      writeHead(s) { status = s; },
      end(raw) { body = JSON.parse(raw); },
    });
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.retiredSessionId, `src-${mode}`);
    if (mode === 'jsonl') {
      assert.equal(body.retire, 'purge');
      assert.equal(ctx.sessions.get(`src-${mode}`), undefined);
      assert.ok(removedEvents.includes(`src-${mode}`), 'JSONL reserveDeletion must emit session-persistence/removed');
      const listed = await ctx.sessionQuery.listSessions();
      assert.equal(listed.some((s) => s.header.id === `src-${mode}`), false, 'jsonl: source must be purged from listSessions');
    } else {
      assert.equal(body.retire, 'archive');
      assert.ok(archivedSessions.includes(`src-${mode}`), 'sqlite: delete:false must degrade gracefully to archiveSession');
    }

    // Child can append turn 2, derive edited thinking+reply for LLM context, and survive cold restore
    const child = ctx.sessions.get(body.sessionId);
    assert.ok(child);
    child.append('turn/start', { turn: 2 });
    child.append('user/message', {
      id: `u2-${mode}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Follow up' }],
    }, { surfaceOp: 'append' });
    child.append('turn/end', { turn: 2, reason: { kind: 'completed' } });
    await ctx.sessions.flush(child);

    const derived = child.deriveMessages();
    assert.deepEqual(derived[1].content, [
      { type: 'reasoning', text: 'Rewritten chain' },
      { type: 'text', text: 'Rewritten answer' },
    ]);
    assert.equal(derived[1].source.replayState, undefined);
    assert.equal(derived[2].content[0].text, 'Follow up');

    // Also verify rewind fork (`preserveFollowing: false`) passes real checkForkSource with parentSource.continuation
    const rewindReq = Readable.from([JSON.stringify({
      action: 'edit',
      sessionId: child.id,
      eventSeq: child.snapshotEvents().find((e) => e.type === 'user/message' && e.data.id === `u2-${mode}`).seq,
      blockIndex: 0,
      text: 'Rewound follow up',
      preserveFollowing: false,
      retire: 'keep',
    })]);
    rewindReq.method = 'POST';
    rewindReq.url = '/message-tree';
    let rewindStatus = 0;
    let rewindBody = {};
    await route(rewindReq, {
      writeHead(s) { rewindStatus = s; },
      end(raw) { rewindBody = JSON.parse(raw); },
    });
    assert.equal(rewindStatus, 200, JSON.stringify(rewindBody));
    const rewound = ctx.sessions.get(rewindBody.sessionId);
    assert.ok(rewound);
    assert.equal(rewound.snapshotEvents().findLast((e) => e.type === 'user/message').data.content[0].text, 'Rewound follow up');

    // Cold restore via real sessionData.open('write') + Session.fromData('restore')
    await disposeDurableAgent(rewound.id);
    await disposeDurableAgent(child.id);
    const restoreData = await ctx.sessionData.open(child.id, { mode: 'write' });
    try {
      const restored = sessionStoreMod.Session.fromData(restoreData, { mode: 'restore' });
      assert.equal(restored.deriveMessages()[1].content[1].text, 'Rewritten answer');
    } finally {
      await restoreData.close();
    }
  }
});

test('client assistant editor UI & settings default to purge and submit edit-assistant cleanly', async (t) => {
  const { readFileSync } = await import('node:fs');
  const { runInNewContext } = await import('node:vm');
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
  dom.window.fetch = async (url, init) => {
    if (String(url).includes('inspect=assistant')) {
      return {
        ok: true,
        json: async () => ({
          sessionId: 's1',
          turn: 1,
          step: 1,
          eventSeq: 4,
          messageId: 'a1',
          hasToolCalls: false,
          blocks: [
            { blockIndex: 0, type: 'reasoning', text: 'Initial think' },
            { blockIndex: 1, type: 'text', text: 'Initial reply' },
          ],
        }),
      };
    }
    if (init?.method === 'POST') {
      const payload = JSON.parse(init.body);
      posts.push(payload);
      return {
        ok: true,
        json: async () => ({ sessionId: 's2', retire: payload.retire, retiredSessionId: 's1' }),
      };
    }
    return { ok: true, json: async () => ({ versions: [{ sessionId: 's2', createdAt: 2 }] }) };
  };

  let plugin;
  dom.window.__ModuleLoader__ = {
    load({ factory }) {
      plugin = factory((name) => {
        if (name === 'react') return React;
        return {};
      });
    },
  };
  runInNewContext(bundle, { window: dom.window, console });

  const entries = new Map();
  const locale = createLocale(['en']);
  const sessions = {
    list: {
      getSnapshot: () => ({ phase: 'ready', ids: ['s1', 's2'], byId: { s1: { id: 's1', running: false }, s2: { id: 's2', running: false } } }),
      subscribe: () => () => {},
    },
  };
  plugin.apply({
    get: (name) => ({
      locale,
      sessions,
      uiWorkspace: { openSession(id) { opens.push(id); } },
      slots: {
        inject: (_name, fn) => fn(),
        register(spec, component) {
          entries.set(spec.name, component);
          return () => {};
        },
      },
    })[name],
    effect: (fn) => fn(),
  });

  const Settings = entries.get('settings.section');
  const ActionBtn = entries.get('conversation.chat.assistant-actions');
  const TailEditor = entries.get('conversation.chat.turnTail');
  assert.ok(Settings && ActionBtn && TailEditor);

  await act(async () => {
    root.render(React.createElement('div', null,
      React.createElement(Settings, null),
      React.createElement(ActionBtn, { sessionId: 's1', messageId: 'a1' }),
      React.createElement(TailEditor, { sessionId: 's1', turn: 1 })
    ));
  });

  const retireLabel = locale.bind('dsh-plugin-message-tree')('retireLabel');
  const select = dom.window.document.querySelector(`select.mtx-select[aria-label="${retireLabel}"]`);
  assert.ok(select, 'Retire select control must render in settings');
  assert.equal(select.value, 'purge', 'Settings UI must default retireMode to purge');

  const editBtn = dom.window.document.querySelector('button.mtx-native-act');
  assert.ok(editBtn);
  await act(async () => { editBtn.click(); });

  const textareas = dom.window.document.querySelectorAll('textarea.mtx-asst-textarea');
  assert.equal(textareas.length, 2, 'Both thinking and reply blocks must render');

  // Edit both blocks using React's native value setter pattern
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value').set;
  await act(async () => {
    setter.call(textareas[0], 'Edited thinking in UI');
    textareas[0].dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    setter.call(textareas[1], 'Edited reply in UI');
    textareas[1].dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  });

  const saveBtn = dom.window.document.querySelector('.mtx-asst-actions button[data-primary]');
  assert.ok(saveBtn && !saveBtn.disabled);
  await act(async () => { saveBtn.click(); });

  assert.equal(posts.length, 1);
  assert.equal(posts[0].action, 'edit-assistant');
  assert.equal(posts[0].preserveFollowing, true);
  assert.equal(posts[0].retire, 'purge');
  assert.deepEqual(posts[0].blocks, [
    { blockIndex: 0, text: 'Edited thinking in UI' },
    { blockIndex: 1, text: 'Edited reply in UI' },
  ]);
  assert.deepEqual(opens, ['s2']);
});

test('real DSH 0.4.0-alpha.1 multi-compaction (A -> C1 -> B -> C2 -> C -> C3 -> D): edit B preserves tail & cache, edit C3 updates active model context (JSONL & SQLite)', async (t) => {
  assert.ok(existsSync(`${DSH_ROOT}/packages/core/session-store/lib/index.js`), 'Expected built DSH 0.4.0-alpha.1 packages');
  const { Context } = await import(pathToFileURL(`${DSH_ROOT}/packages/core/session/node_modules/@deepseek-ai/cordis/lib/index.js`).href);
  const sessionStoreMod = await import(pathToFileURL(`${DSH_ROOT}/packages/core/session-store/lib/index.js`).href);
  const sessionDataMod = await import(pathToFileURL(`${DSH_ROOT}/packages/session/session-data-persisted/lib/index.js`).href);
  const jsonlMod = await import(pathToFileURL(`${DSH_ROOT}/packages/session/session-persistence-jsonl/lib/index.js`).href);
  const sqliteMod = await import(pathToFileURL(`${DSH_ROOT}/packages/session/session-persistence-sqlite/lib/index.js`).href);

  for (const mode of ['jsonl', 'sqlite']) {
    const dir = mkdtempSync(join(tmpdir(), `msg-edit-comp-${mode}-`));
    const ctx = new Context();
    let route;
    const liveAgents = new Map();
    const dataHandles = new Map();
    const detachers = new Map();
    const archivedSessions = [];

    t.after(async () => {
      for (const detach of detachers.values()) { try { detach(); } catch {} }
      for (const d of dataHandles.values()) { try { await d.close(); } catch {} }
      await ctx.fiber.dispose();
      rmSync(dir, { recursive: true, force: true });
    });

    await ctx.plugin(sessionStoreMod.default);
    await ctx.plugin(sessionDataMod.default);
    await ctx.plugin(mode === 'jsonl' ? jsonlMod : sqliteMod, { root: dir, compression: 'none' });
    ctx.provide('sessionQuery', {
      async listSessions() { return ctx.sessionPersistence.list(); },
      async readSession(id) {
        const data = await ctx.sessionData.open(id, { mode: 'read' });
        return {
          session: data.header,
          events: await data.readEvents(),
          inheritedEventCount: data.inheritedEventCount,
          persistedEventCount: data.persistedEventCount,
        };
      },
    });
    ctx.provide('webServer', { register(spec) { route = spec.handler; return () => {}; } });
    ctx.provide('workspaceRegistry', {
      archivedSessionIds: archivedSessions,
      list: () => [],
      async archiveSession(id) {
        if (!archivedSessions.includes(id)) archivedSessions.push(id);
      },
    });

    async function mountSessionData(data, agentOptions = { provider: 'deepseek', model: 'deepseek-reasoner' }) {
      const sessionId = data.header.id;
      const session = ctx.sessions.prepare(data, { mode: 'create' });
      await data.flush();
      dataHandles.set(sessionId, data);
      detachers.set(sessionId, ctx.sessions.enter(session));
      ctx.sessions.announce(session);
      const agent = {
        session,
        options: agentOptions,
        inbox: { clear() {} },
        runMaintenance: (fn) => fn(),
        cancel() {},
        whenIdle: async () => {},
        followup() {},
      };
      liveAgents.set(sessionId, agent);
      return agent;
    }

    async function enterDurable(sessionId, opts = {}) {
      const data = await ctx.sessionData.create(sessionId, { cwd: dir, ...opts.meta });
      return mountSessionData(data, opts.agentOptions);
    }

    async function disposeDurable(sessionId) {
      liveAgents.delete(sessionId);
      const s = ctx.sessions.get(sessionId);
      if (s) await ctx.sessions.flush(s);
      const d = detachers.get(sessionId);
      if (d) { detachers.delete(sessionId); d(); }
      const h = dataHandles.get(sessionId);
      if (h) { dataHandles.delete(sessionId); await h.close(); }
      return true;
    }

    ctx.provide('agents', {
      get: (id) => liveAgents.get(id),
      async create() {
        throw new Error('AGENT_INVALID_OPTIONS: 0.4.0-alpha.1 must use sessionData.create + agents.createFromData');
      },
      async createFromData(data, opts = {}) {
        const agent = await mountSessionData(data, opts.agentOptions);
        await opts.setup?.({}, agent);
        return { agent, async dispose() { await disposeDurable(data.header.id); } };
      },
      async dispose(id) { return disposeDurable(id); },
    });

    apply({
      logger: console,
      get: (name) => ctx.get(name),
      on: (event, listener) => ctx.on(event, listener),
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

    const srcId = `rp-${mode}`;
    const { session } = await enterDurable(srcId, { meta: { cwd: dir } });

    function appendTurn(turn, uText, aText) {
      session.append('turn/start', { turn });
      if (turn === 1) {
        session.append('step/start', { turn: 1, step: 1 });
        session.append('system/message', {
          turn: 1,
          step: 1,
          message: { id: 'sys-0', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'System rules' }] },
        }, { surfaceOp: 'append' });
      }
      const u = session.append('user/message', {
        id: `u-${turn}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: uText }],
      }, { surfaceOp: 'append' });
      if (turn !== 1) session.append('step/start', { turn, step: 1 });
      const a = session.append('assistant/message', {
        turn, step: 1, stream: [],
        message: {
          id: `a-${turn}`, role: 'assistant',
          source: { kind: 'model', provider: 'deepseek', model: 'deepseek-reasoner', replayState: { sig: `s${turn}` } },
          content: [{ type: 'reasoning', text: `think-${turn}` }, { type: 'text', text: aText }],
        },
      }, { surfaceOp: 'append' });
      session.append('step/end', { turn, step: 1 });
      session.append('turn/end', { turn, reason: { kind: 'completed' } });
      return { u, a };
    }

    function appendCompaction(id, summaryText, startSeq, endSeq, shadowedSeqs) {
      const start = session.append('compaction/start', { compactionId: id, turn: null });
      const summary = session.append('compaction/summary', {
        compactionId: id,
        summary: [{ type: 'text', text: summaryText }],
        shadowedRange: { start: startSeq, end: endSeq },
        shadowedSeqs,
        shadowedTokenCount: 1200,
        provider: 'deepseek',
        model: 'deepseek-reasoner',
      });
      const checkpoint = session.append('user/message', {
        id: `cp-${id}`,
        role: 'user',
        source: { kind: 'compaction', compactionId: id },
        content: [
          { type: 'text', text: 'Checkpoint preamble\n\n<compacted-summary>' },
          { type: 'text', text: summaryText },
          { type: 'text', text: '</compacted-summary>' },
        ],
      }, {
        surfaceOp: { op: 'replace', startSeq, endSeq },
        sourceEventSeqs: [start.seq, summary.seq, ...shadowedSeqs],
      });
      session.append('compaction/end', { compactionId: id, turn: null });
      return { summary, checkpoint };
    }

    const tA = appendTurn(1, 'Scene A', 'Reply A');
    const c1 = appendCompaction('c1', '## Summary 1\n- A happened', tA.u.seq, tA.a.seq, [tA.u.seq, tA.a.seq]);
    const tB = appendTurn(2, 'Context conflict phrasing B', 'Reply B');
    const c2 = appendCompaction('c2', '## Summary 2\n- A and B happened', c1.checkpoint.seq, tB.a.seq, [c1.checkpoint.seq, tB.u.seq, tB.a.seq]);
    const tC = appendTurn(3, 'Scene C', 'Reply C');
    const c3 = appendCompaction('c3', '## Summary 3\n- A, B, C happened', c2.checkpoint.seq, tC.a.seq, [c2.checkpoint.seq, tC.u.seq, tC.a.seq]);
    const tD1 = appendTurn(4, 'Scene D1', 'Reply D1');
    const tD2 = appendTurn(5, 'Scene D2', 'Reply D2');
    await ctx.sessions.flush(session);

    const activeContextBeforeEditB = structuredClone(session.deriveMessages());
    assert.equal(activeContextBeforeEditB.length, 6, 'system + c3 + D1(u,a) + D2(u,a)');

    // Tree marks A, B, C shadowed by compaction, while D1 & D2 are active
    const treeBefore = await callRoute('GET', `/message-tree?sessionId=${srcId}`);
    assert.equal(treeBefore.status, 200);
    const turnsMeta = treeBefore.json.versions[0].turns;
    assert.equal(turnsMeta.find((x) => x.turn === 2).shadowedByCompaction, true);
    assert.equal(turnsMeta.find((x) => x.turn === 4).shadowedByCompaction, undefined);

    // 1) Polish shadowed user prompt B with preserveFollowing: true & default purge
    const editB = await callRoute('POST', '/message-tree', {
      action: 'edit',
      sessionId: srcId,
      eventSeq: tB.u.seq,
      blockIndex: 0,
      text: 'Polished phrasing B without losing C/D',
      preserveFollowing: true,
    });
    assert.equal(editB.status, 200, JSON.stringify(editB.json));
    assert.equal(editB.json.retire, mode === 'jsonl' ? 'purge' : 'archive');
    assert.equal(editB.json.retiredSessionId, srcId);
    const sAfterB = ctx.sessions.get(editB.json.sessionId);
    assert.ok(sAfterB);
    assert.equal(sAfterB.snapshotEvents()[tB.u.seq].data.content[0].text, 'Polished phrasing B without losing C/D');
    assert.equal(sAfterB.snapshotEvents()[tD2.a.seq].data.message.content[1].text, 'Reply D2');
    // KV cache invariant: active model messages [system, c3, D1, D2] are byte-for-byte unchanged!
    assert.deepEqual(sAfterB.deriveMessages(), activeContextBeforeEditB);

    // 2) Edit active assistant D1 while preserving D2
    const editD1 = await callRoute('POST', '/message-tree', {
      action: 'edit-assistant',
      sessionId: sAfterB.id,
      messageId: 'a-4',
      blocks: [
        { blockIndex: 0, text: 'Refined thought D1' },
        { blockIndex: 1, text: 'Refined reply D1' },
      ],
    });
    assert.equal(editD1.status, 200, JSON.stringify(editD1.json));
    const sAfterD1 = ctx.sessions.get(editD1.json.sessionId);
    assert.equal(sAfterD1.deriveMessages()[3].content[1].text, 'Refined reply D1');
    assert.equal(sAfterD1.deriveMessages()[3].source.replayState, undefined);
    assert.equal(sAfterD1.deriveMessages()[5].content[1].text, 'Reply D2', 'D2 must remain intact after editing D1');

    // 3) Inspect C1 (shadowed) vs C3 (active), then edit C3 with ## Pinned block while preserving D1 & D2
    const inspC1 = await callRoute('GET', `/message-tree?inspect=compaction&sessionId=${sAfterD1.id}&summarySeq=${c1.summary.seq}`);
    assert.equal(inspC1.status, 200);
    assert.equal(inspC1.json.shadowedByCompaction, true);

    const inspC3 = await callRoute('GET', `/message-tree?inspect=compaction&sessionId=${sAfterD1.id}&summarySeq=${c3.summary.seq}`);
    assert.equal(inspC3.status, 200);
    assert.equal(inspC3.json.shadowedByCompaction, false);
    assert.equal(inspC3.json.summaryText, '## Summary 3\n- A, B, C happened');

    const revisedSummary = '## Summary 3 (Edited)\n- A, B, C happened with lore fixed\n\n## Pinned\n- Protagonist never betrays the guild';
    const editC3 = await callRoute('POST', '/message-tree', {
      action: 'edit-compaction',
      sessionId: sAfterD1.id,
      summarySeq: c3.summary.seq,
      text: revisedSummary,
    });
    assert.equal(editC3.status, 200, JSON.stringify(editC3.json));
    assert.equal(editC3.json.retire, mode === 'jsonl' ? 'purge' : 'archive');
    const sAfterC3 = ctx.sessions.get(editC3.json.sessionId);
    const derivedAfterC3 = sAfterC3.deriveMessages();
    assert.equal(derivedAfterC3.length, 6, 'system + revised C3 + D1(u,a) + D2(u,a)');
    assert.equal(derivedAfterC3[1].content[0].text, 'Checkpoint preamble\n\n<compacted-summary>');
    assert.equal(derivedAfterC3[1].content[1].text, revisedSummary);
    assert.equal(derivedAfterC3[1].content[2].text, '</compacted-summary>');
    assert.equal(derivedAfterC3[3].content[1].text, 'Refined reply D1');
    assert.equal(derivedAfterC3[5].content[1].text, 'Reply D2');

    // Cold restore reproduces the edited compaction summary & preserved tail
    await disposeDurable(sAfterC3.id);
    const restoreData = await ctx.sessionData.open(sAfterC3.id, { mode: 'write' });
    try {
      const restored = sessionStoreMod.Session.fromData(restoreData, { mode: 'restore' });
      assert.equal(restored.deriveMessages()[1].content[1].text, revisedSummary);
      assert.equal(restored.deriveMessages()[5].content[1].text, 'Reply D2');
    } finally {
      await restoreData.close();
    }
  }
});

test('client UserMessageView sends preserveFollowing + shows shadowed hint, and CompactionSummaryEditor edits summary with Pinned insert', async (t) => {
  const { readFileSync } = await import('node:fs');
  const { runInNewContext } = await import('node:vm');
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
  dom.window.fetch = async (url, init) => {
    if (String(url).includes('inspect=compaction')) {
      return {
        ok: true,
        json: async () => ({
          sessionId: 's1',
          summarySeq: 29,
          checkpointSeq: 30,
          shadowedByCompaction: false,
          summaryText: '## Summary\n- Old bullet',
          estimatedTokens: 120,
        }),
      };
    }
    if (init?.method === 'POST') {
      const payload = JSON.parse(init.body);
      posts.push(payload);
      return {
        ok: true,
        json: async () => ({ sessionId: payload.action === 'edit-compaction' ? 's3' : 's2', retire: payload.retire, retiredSessionId: 's1' }),
      };
    }
    return {
      ok: true,
      json: async () => ({
        sessionId: 's1',
        versions: [{
          sessionId: 's1',
          createdAt: 1,
          turns: [{ turn: 1, text: 'Old B', time: 1, shadowedByCompaction: true }],
        }],
      }),
    };
  };

  let plugin;
  dom.window.__ModuleLoader__ = {
    load({ factory }) {
      plugin = factory((name) => (name === 'react' ? React : {}));
    },
  };
  runInNewContext(bundle, { window: dom.window, console });

  const entries = new Map();
  const locale = createLocale(['en']);
  const sessions = {
    list: {
      getSnapshot: () => ({ phase: 'ready', ids: ['s1', 's2', 's3'], byId: { s1: { id: 's1', running: false }, s2: { id: 's2', running: false }, s3: { id: 's3', running: false } } }),
      subscribe: () => () => {},
    },
  };
  plugin.apply({
    get: (name) => ({
      locale,
      sessions,
      uiWorkspace: { openSession(id) { opens.push(id); } },
      slots: {
        inject: (_name, fn) => fn(),
        register(spec, component) {
          entries.set(spec.name, component);
          return () => {};
        },
      },
    })[name],
    effect: (fn) => fn(),
  });

  const UserView = entries.get('conversation.chat.node');
  const CompactionEditor = entries.get('sidebar.right.tab.compaction-summary.actions');
  assert.ok(UserView && CompactionEditor);

  await act(async () => {
    root.render(React.createElement('div', null,
      React.createElement(UserView, {
        sessionId: 's1',
        node: {
          kind: 'user',
          location: { kind: 'turn', turn: 1 },
          data: { seq: 12, content: [{ type: 'text', text: 'Old B' }] },
        },
      }),
      React.createElement(CompactionEditor, {
        sessionId: 's1',
        summarySeq: 29,
        summaryMarkdown: '## Summary\n- Old bullet',
      })
    ));
  });

  // 1) Click edit on shadowed user message -> verifies shadowed hint & single Save button sending preserveFollowing: true
  const userEditBtn = dom.window.document.querySelector('button.mtx-act[data-act="edit"]');
  assert.ok(userEditBtn);
  await act(async () => { userEditBtn.click(); });
  assert.match(dom.window.document.body.textContent, /Superseded by a later compaction/);

  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value').set;
  const userTextarea = dom.window.document.querySelector('textarea.mtx-textarea');
  await act(async () => {
    setter.call(userTextarea, 'Polished B');
    userTextarea.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  });
  const userSaveBtn = dom.window.document.querySelector('.mtx-editor-actions button[data-primary]');
  assert.equal(userSaveBtn.textContent, 'Save');
  await act(async () => { userSaveBtn.click(); });

  assert.equal(posts[0].action, 'edit');
  assert.equal(posts[0].preserveFollowing, true);
  assert.equal(posts[0].retire, 'purge');

  // 2) Open compaction summary editor -> insert ## Pinned -> save
  const compBar = dom.window.document.querySelector('.mtx-comp-wrap');
  assert.ok(compBar);
  assert.match(compBar.textContent, /Active in context/);
  const compEditBtn = compBar.querySelector('.mtx-comp-bar button.mtx-btn');
  await act(async () => { compEditBtn.click(); });

  const pinBtn = compBar.querySelector('.mtx-comp-tools button.mtx-btn');
  assert.ok(pinBtn);
  await act(async () => { pinBtn.click(); });

  const compTextarea = compBar.querySelector('textarea.mtx-comp-textarea');
  assert.match(compTextarea.value, /## Pinned\n- /);
  await act(async () => {
    setter.call(compTextarea, compTextarea.value + 'Never break canon');
    compTextarea.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  });

  const compSaveBtn = compBar.querySelector('.mtx-asst-actions button[data-primary]');
  await act(async () => { compSaveBtn.click(); });

  assert.equal(posts.length, 2);
  assert.equal(posts[1].action, 'edit-compaction');
  assert.equal(posts[1].summarySeq, 29);
  assert.equal(posts[1].retire, 'purge');
  assert.match(posts[1].text, /## Pinned\n- Never break canon/);
  assert.deepEqual(opens, ['s2', 's3']);
});
