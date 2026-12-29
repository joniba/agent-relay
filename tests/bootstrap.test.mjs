import { test } from "node:test";
import assert from "node:assert/strict";

import { startRelaySession, activatePlugins } from "../extension/bootstrap.mjs";

// -- fakes (no SDK, no DB) ----------------------------------------------------

/**
 * A fake Transport that records lifecycle calls and FAITHFULLY models the seam's
 * init-once / stop-terminal contract: once stop() is called, startReceiving() is
 * inert and deliver() drops - exactly like the real Postgres transport's `stopped`
 * guard.
 */
function fakeTransport({ failInit = false, failRegister = false, label = "t" } = {}) {
  let onMsg = null;
  let stopped = false;
  const calls = { init: 0, register: 0, started: false, stopped: 0, registeredSelf: null, ctx: null };
  return {
    calls,
    get stopped() {
      return stopped;
    },
    deliver(message) {
      return !stopped && onMsg ? onMsg(message) : undefined;
    },
    async init(ctx) {
      calls.init += 1;
      calls.ctx = ctx;
      if (failInit) throw new Error(`${label} init boom`);
    },
    async register(self) {
      calls.register += 1;
      calls.registeredSelf = self;
      if (failRegister) throw new Error(`${label} register boom`);
    },
    async deregister() {},
    async listAgents() {
      return [];
    },
    async send(message) {
      return { accepted: true, id: message.id };
    },
    startReceiving(fn) {
      if (stopped) return; // terminal: a stopped transport never receives
      onMsg = fn;
      calls.started = true;
    },
    async stop() {
      stopped = true;
      calls.stopped += 1;
    },
  };
}

function fakeSession({ sessionId = "sess-1" } = {}) {
  const wakes = [];
  const logs = [];
  return {
    sessionId,
    wakes,
    logs,
    async send(arg) {
      wakes.push(arg);
      return "ok";
    },
    async log(msg, opts) {
      logs.push({ msg, opts });
    },
  };
}

const fakeIdentity = (name) => ({
  async resolve(session) {
    return { id: session.sessionId, name };
  },
});

const noCreds = { async get() { return null; } };

// A plain composed config (NOT a factory) - mirrors what createConfig now returns.
function configFor(transport, { credentials = noCreds, interceptors = [] } = {}) {
  return { identity: fakeIdentity("gull"), credentials, transport, interceptors };
}

async function withEnv(vars, fn) {
  const prior = {};
  for (const [k, v] of Object.entries(vars)) {
    prior[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(prior)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

// -- happy path + identity ----------------------------------------------------

test("brings the transport online linearly: init -> register -> startReceiving", async () => {
  const t = fakeTransport();
  const res = await startRelaySession({ session: fakeSession(), config: configFor(t), log() {} });
  assert.equal(t.calls.init, 1);
  assert.equal(t.calls.register, 1);
  assert.equal(t.calls.started, true);
  assert.equal(res.transport, t);
  assert.equal(res.self.name, "gull");
  assert.equal(t.stopped, false);
});

test("passes the resolved credentials into the transport's init ctx", async () => {
  const creds = { async get() { return "tok"; } };
  const t = fakeTransport();
  await startRelaySession({ session: fakeSession(), config: configFor(t, { credentials: creds }), log() {} });
  assert.equal(t.calls.ctx.credentials, creds);
  assert.equal(t.calls.ctx.self.name, "gull");
});

test("registration notifications cross the transport seam and cannot break registration", async () => {
  const t = fakeTransport();
  const seen = [];
  const logs = [];
  const registered = await startRelaySession({
    session: fakeSession(), config: configFor(t),
    onRegistered: (identity) => {
      seen.push(identity.name);
      if (identity.name === "changed") throw new Error("display unavailable");
    },
    log: (message) => logs.push(message),
  });
  assert.deepEqual(seen, ["gull"], "initial registration notifies once even if transport omits ctx.onRegistered");
  assert.doesNotThrow(() => t.calls.ctx.onRegistered({ ...registered.self, name: "changed" }));
  t.calls.ctx.onRegistered({ id: "other-session", name: "wrong-peer" });
  t.calls.ctx.onRegistered({ id: "", name: "empty-id-peer" });
  t.calls.ctx.onRegistered({ name: "missing-id-peer" });
  assert.deepEqual(seen, ["gull", "changed"], "mismatched, empty, or missing session id is ignored");
  assert.equal(registered.self.name, "changed");
  assert.match(logs[0], /registration notification failed: display unavailable/);
  assert.equal(t.stopped, false);
});

test("arbitrary observer failures and broken diagnostics cannot break committed registration", async () => {
  for (const thrown of [null, undefined, "unavailable"]) {
    const t = fakeTransport();
    t.register = async (self) => t.calls.ctx.onRegistered(self);
    await assert.doesNotReject(startRelaySession({
      session: fakeSession(), config: configFor(t),
      onRegistered: () => { throw thrown; },
      log: () => { throw new Error("log unavailable"); },
    }));
    assert.equal(t.stopped, false);
  }
});

test("the started relay is live and delivers a message to the session", async () => {
  const t = fakeTransport();
  const session = fakeSession();
  await startRelaySession({ session, config: configFor(t), log() {} });
  await t.deliver({
    id: "m1",
    from: "pebble",
    to: "gull",
    body: "ping",
    ts: new Date().toISOString(),
    meta: {},
  });
  assert.equal(session.wakes.length, 1);
  assert.match(session.wakes[0].prompt, /pebble/);
  assert.match(session.wakes[0].prompt, /ping/);
});

// -- partial-boot cleanup / no retry ------------------------------------------

test("init failure stops the transport and propagates (no retry, single attempt)", async () => {
  const t = fakeTransport({ failInit: true, label: "solo" });
  await assert.rejects(
    () => startRelaySession({ session: fakeSession(), config: configFor(t), log() {} }),
    /solo init boom/,
  );
  assert.equal(t.calls.init, 1, "a single attempt - no retry loop");
  assert.equal(t.calls.register, 0, "register is not reached when init throws");
  assert.equal(t.calls.stopped, 1, "the transport is stopped on partial-boot failure");
  assert.equal(t.calls.started, false, "the relay never starts receiving");
});

test("register failure (after a successful init) stops the transport and propagates", async () => {
  const t = fakeTransport({ failRegister: true, label: "reg" });
  await assert.rejects(
    () => startRelaySession({ session: fakeSession(), config: configFor(t), log() {} }),
    /reg register boom/,
  );
  assert.equal(t.calls.init, 1);
  assert.equal(t.calls.register, 1);
  assert.equal(t.calls.stopped, 1, "a half-opened transport is released");
  assert.equal(t.calls.started, false);
});

test("isStopped during identity resolution aborts before transport init or receiving", async () => {
  const t = fakeTransport();
  let stopped = false;
  const config = {
    ...configFor(t),
    identity: {
      async resolve(session) {
        stopped = true;
        return { id: session.sessionId, name: "gull" };
      },
    },
  };
  await assert.rejects(
    () => startRelaySession({ session: fakeSession(), config, log() {}, isStopped: () => stopped }),
    /stopped during startup/,
  );
  assert.equal(t.calls.init, 0);
  assert.equal(t.calls.register, 0);
  assert.equal(t.calls.started, false);
});

test("isStopped during register deregisters and stops without starting delivery", async () => {
  const t = fakeTransport();
  let stopped = false;
  let deregistered = 0;
  const origRegister = t.register;
  t.register = async (self) => {
    await origRegister(self);
    stopped = true;
  };
  t.deregister = async () => { deregistered += 1; };
  await assert.rejects(
    () => startRelaySession({ session: fakeSession(), config: configFor(t), log() {}, isStopped: () => stopped }),
    /stopped during startup/,
  );
  assert.equal(deregistered, 1);
  assert.equal(t.calls.stopped, 1);
  assert.equal(t.calls.started, false);
});

test("onRegistered with a cloned identity synchronizes self.name for relay and logs", async () => {
  const t = fakeTransport();
  const seen = [];
  const started = await startRelaySession({
    session: fakeSession(),
    config: configFor(t),
    onRegistered: (id) => seen.push(id.name),
    log() {},
  });
  t.calls.ctx.onRegistered({ ...started.self, name: "liam" });
  assert.equal(started.self.name, "liam");
  assert.deepEqual(seen, ["gull", "liam"]);
});

test("activatePlugins stops before invoking remaining plugins when isStopped turns true", async () => {
  const ran = [];
  let stopped = false;
  await activatePlugins({
    plugins: [
      { name: "first", activate: async () => { ran.push("first"); stopped = true; } },
      { name: "second", activate: async () => { ran.push("second"); } },
    ],
    relay: {},
    self: { id: "s1", name: "gull" },
    isStopped: () => stopped,
  });
  assert.deepEqual(ran, ["first"]);
});

test("frozen fixed-alias identity succeeds without throwing on unchanged name", async () => {
  const t = fakeTransport();
  const seen = [];
  const config = {
    ...configFor(t),
    identity: {
      async resolve(session) {
        return Object.freeze({ id: session.sessionId, name: "fixed-alias" });
      },
    },
  };
  const started = await startRelaySession({
    session: fakeSession(),
    config,
    onRegistered: (id) => seen.push(id.name),
    log() {},
  });
  assert.equal(started.self.name, "fixed-alias");
  assert.deepEqual(seen, ["fixed-alias"]);
});

test("a remote transport can choose a new alias without an identity observer", async () => {
  const proposal = Object.freeze({ id: "test", name: "first", candidates: ["first", "other"] });
  const transport = fakeTransport();
  transport.register = async self => { self.name = self.candidates[1]; };
  const started = await startRelaySession({
    session: fakeSession(),
    config: { ...configFor(transport), remote: true, identity: { resolve: () => proposal } },
  });
  assert.equal(started.self.name, "other");
  assert.equal(proposal.name, "first");
  await started.relay.stop();
});

test("failed or cancelled proposal capture prevents transport initialization", async () => {
  for (const cancel of [false, true]) {
    const transport = fakeTransport();
    let stopped = false;
    await assert.rejects(startRelaySession({
      session: fakeSession(), config: configFor(transport), isStopped: () => stopped,
      onIdentityResolved() {
        if (!cancel) throw new Error("proposal capture failed");
        stopped = true;
      },
    }), cancel ? /stopped during startup/ : /proposal capture failed/);
    assert.equal(transport.calls.init, 0);
    assert.equal(transport.calls.register, 0);
  }
});

test("frozen proposals and captured mutable proposals independently isolate alias changes", async () => {
  for (const frozen of [false, true]) {
    const transport = fakeTransport();
    const proposal = { id: "test", name: "first", candidates: ["first", "other"] };
    if (frozen) Object.freeze(proposal);
    transport.register = async self => { self.name = "other"; };
    let captured;
    const started = await startRelaySession({
      session: fakeSession(), config: { ...configFor(transport), identity: { resolve: () => proposal } },
      onIdentityResolved: frozen ? undefined : value => { captured = value; },
    });
    assert.equal(proposal.name, "first");
    if (!frozen) assert.equal(captured.name, "first");
    assert.equal(started.self.name, "other");
    await started.relay.stop();
  }
});

test("notification of a committed registration requires deregistration even if the promise rejects", async () => {
  const t = fakeTransport();
  let offline = 0;
  t.register = async self => {
    t.calls.ctx.onRegistered(self);
    throw new Error("post-commit failure");
  };
  t.deregister = async () => { offline++; };
  await assert.rejects(startRelaySession({ session: fakeSession(), config: configFor(t) }), /post-commit failure/);
  assert.equal(offline, 1);
  assert.equal(t.calls.stopped, 1);
});

test("error during startReceiving after register deregisters and stops transport", async () => {
  const t = fakeTransport();
  let deregistered = 0;
  t.deregister = async () => { deregistered += 1; };
  t.startReceiving = () => { throw new Error("receiver boom"); };
  await assert.rejects(
    () => startRelaySession({ session: fakeSession(), config: configFor(t), log() {} }),
    /receiver boom/,
  );
  assert.equal(deregistered, 1);
  assert.equal(t.calls.stopped, 1);
});

test("stalled deregister during post-register failure respects deregisterTimeoutMs and still stops transport", async () => {
  const t = fakeTransport();
  t.deregister = () => new Promise(() => {});
  t.startReceiving = () => { throw new Error("receiver boom"); };
  await assert.rejects(
    () => startRelaySession({
      session: fakeSession(),
      config: configFor(t),
      log() {},
      deregisterTimeoutMs: 20,
    }),
    /receiver boom/,
  );
  assert.equal(t.calls.stopped, 1);
});