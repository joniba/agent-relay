import { test } from "node:test";
import assert from "node:assert/strict";

import { createExtensionRuntime } from "../extension/entry.mjs";
import { activatePlugins, startRelaySession } from "../extension/bootstrap.mjs";

// The boot sequence used to be top-level in extension.mjs and therefore untestable.
// These exercise the part that matters most about the reorder: plugins now load
// BEFORE joinSession, because tool declarations are one-shot in the join payload.

// -- harness ------------------------------------------------------------------

const aTool = (name) => ({
  name,
  description: `does ${name}`,
  parameters: { type: "object", properties: {} },
  handler: async () => ({ textResultForLlm: name, resultType: "success" }),
});

function harness(overrides = {}) {
  const order = [];
  const lines = [];
  const deregistered = [];
  const names = [];
  let stopped = 0;

  const session = { sessionId: "abcdef01-2345-6789", log: async () => {} };
  const relay = {
    sendMessage: async () => ({ ok: true, id: "m1" }),
    listAgents: async () => [{ id: "s2", name: "gull", self: false }],
    stop: async () => { stopped += 1; },
  };
  const transport = { deregister: async (self) => { deregistered.push(self.id); } };
  const self = { id: "s1-aaaaaaaa", name: "loon" };

  const config = {
    tools: [],
    briefings: [],
    plugins: [],
    interceptors: [],
    remote: false,
    ...(overrides.config ?? {}),
  };

  const deps = {
    joinSession: async (cfg) => {
      order.push("joinSession");
      joined.push(cfg);
      return session;
    },
    createConfig: async (opts) => {
      order.push("createConfig");
      createConfigOpts.push(opts);
      // Plugins log while no tagged logger exists yet; this must survive to the real log.
      opts.log("plugin loaded: fake");
      return config;
    },
    startRelaySession: async () => {
      order.push("startRelaySession");
      return { relay, self, transport };
    },
    resolveDataDir: () => "C:/data",
    createRollingFileLog: () => () => {},
    // Capture the booting state per line. Discarding `isBooting` is how a whole
    // class of "logged, but nowhere anyone reads" bugs stays invisible.
    createRelayLog: ({ isBooting }) => (msg) => lines.push({ msg, booting: isBooting() }),
    createRegisteredNamePublisher: () => ({
      publish: (name) => names.push(name),
      close: () => {},
    }),
    env: {},
  };

  const joined = [];
  const createConfigOpts = [];
  Object.assign(deps, overrides.deps ?? {});

  return {
    deps,
    order,
    lines,
    joined,
    createConfigOpts,
    session,
    self,
    stopped: () => stopped,
    deregistered,
    names,
  };
}

// -- ordering: the whole point of the phase -----------------------------------

test("plugins load BEFORE joinSession — tool declarations are one-shot in the join payload", async () => {
  const h = harness();
  await createExtensionRuntime(h.deps).start();

  assert.deepEqual(h.order, ["createConfig", "joinSession", "startRelaySession"]);
});

test("the session is joined exactly once", async () => {
  const h = harness();
  await createExtensionRuntime(h.deps).start();
  assert.equal(h.joined.length, 1);
});

// -- tools --------------------------------------------------------------------

test("core tools are registered, and a plugin's tools are appended after them", async () => {
  const h = harness({
    config: {
      tools: [],
      briefings: [],
      plugins: [{ name: "roles", tools: [aTool("assign_role")], briefing: null, activate: null }],
    },
  });
  await createExtensionRuntime(h.deps).start();

  const names = h.joined[0].tools.map((t) => t.name);
  assert.deepEqual(names, ["send_message", "list_relay_agents", "assign_role"]);
});

test("core's own tool names are handed to the loader as reserved", async () => {
  const h = harness();
  await createExtensionRuntime(h.deps).start();

  assert.deepEqual(h.createConfigOpts[0].reservedToolNames, ["send_message", "list_relay_agents"]);
});

// -- fail-loud, but still reportable ------------------------------------------

test("a bad plugin still joins with core tools, so send_message can report the failure", async () => {
  const h = harness({
    deps: {
      createConfig: async () => {
        throw new Error('agent-relay: plugin "broken" failed to load: boom');
      },
    },
  });
  const runtime = createExtensionRuntime(h.deps);
  await runtime.start();

  // The join still happened, with core's tools only.
  assert.equal(h.joined.length, 1);
  assert.deepEqual(h.joined[0].tools.map((t) => t.name), ["send_message", "list_relay_agents"]);

  // And the failure is reportable THROUGH those tools rather than being silent.
  const sendMessage = h.joined[0].tools.find((t) => t.name === "send_message");
  const res = await sendMessage.handler({ to: "gull", content: "hi" });
  assert.equal(res.resultType, "failure");
  assert.match(res.textResultForLlm, /failed to start.*plugin "broken".*boom/);

  // The relay never came up.
  assert.equal(runtime.state().ready, false);
  assert.match(runtime.state().bootError, /plugin "broken"/);
});

test("a bad plugin means startRelaySession is never attempted", async () => {
  const h = harness({
    deps: { createConfig: async () => { throw new Error("nope"); } },
  });
  await createExtensionRuntime(h.deps).start();
  assert.deepEqual(h.order, ["joinSession"]);
});

test("before the relay is ready, tools report a TRANSIENT not-ready state", async () => {
  const h = harness({
    deps: { startRelaySession: async () => { throw new Error("transport down"); } },
  });
  const runtime = createExtensionRuntime(h.deps);

  // Grab a handler before start() so we can call it pre-boot.
  const { coreTools } = runtime.state();
  const listAgents = coreTools.find((t) => t.name === "list_relay_agents");
  const early = await listAgents.handler({});
  assert.match(early.textResultForLlm, /still connecting/);
  // Says HOW LONG: "in a moment" invited an immediate retry that fails identically.
  assert.match(early.textResultForLlm, /more than a minute/);

  // After a terminal boot failure the message becomes the actual cause, not "try again".
  await runtime.start();
  const late = await listAgents.handler({});
  assert.match(late.textResultForLlm, /failed to start.*transport down/);
});

test("a plugin that throws a bare string still produces an attributed failure, not a null dereference", async () => {
  // `createConfig` can throw something without a `.message` — a plugin factory may
  // throw anything, and transport.create() runs outside the loader's own try/catch.
  // Testing bootError instead of config would let boot continue with config === null
  // and replace the plugin's error with a TypeError.
  const h = harness({ deps: { createConfig: async () => { throw "kaboom"; } } });
  const runtime = createExtensionRuntime(h.deps);
  await runtime.start();

  assert.deepEqual(h.order, ["joinSession"], "startRelaySession must not run without a config");
  assert.equal(runtime.state().bootError, "kaboom");

  const sendMessage = h.joined[0].tools.find((t) => t.name === "send_message");
  const res = await sendMessage.handler({ to: "gull", content: "hi" });
  assert.match(res.textResultForLlm, /failed to start: kaboom/);
  assert.doesNotMatch(res.textResultForLlm, /Cannot read properties/);
});

test("a throw after the relay is built leaves the session NOT ready", async () => {
  // Everything between `startRelaySession` returning and `ready = true` can throw —
  // a malformed identity, for instance. Reporting ready anyway would leave tools
  // dereferencing a relay that never came up.
  const h = harness();
  h.deps.startRelaySession = async () => ({
    relay: { stop: async () => {} },
    self: null, // reading self.id throws
    transport: { deregister: async () => {} },
  });
  const runtime = createExtensionRuntime(h.deps);
  await runtime.start();

  assert.equal(runtime.state().ready, false);
  assert.ok(runtime.state().bootError, "the failure must be recorded");

  const listAgents = runtime.state().coreTools.find((t) => t.name === "list_relay_agents");
  const res = await listAgents.handler({});
  assert.equal(res.resultType, "failure");
  assert.doesNotMatch(res.textResultForLlm, /still connecting/);
});

// -- briefing -----------------------------------------------------------------

test("the briefing composes core's text with every plugin's, in order", async () => {
  const h = harness({
    config: {
      tools: [],
      plugins: [
        { name: "a", tools: [], briefing: "Use assign_role to tag a session.", activate: null },
        { name: "b", tools: [], briefing: "Second plugin note.", activate: null },
      ],
    },
  });
  const runtime = createExtensionRuntime(h.deps);
  await runtime.start();

  const { additionalContext } = await runtime.state().hooks.onSessionStart();
  assert.match(additionalContext, /connected to agent-relay as "loon"/);
  assert.match(additionalContext, /Use assign_role to tag a session\./);
  assert.match(additionalContext, /Second plugin note\./);
  // Core first, plugins after, in load order.
  assert.ok(
    additionalContext.indexOf("assign_role") < additionalContext.indexOf("Second plugin note"),
    "plugin briefings must keep load order",
  );
});

test("a plugin that failed to activate is left OUT of the briefing", async () => {
  // Tools and briefing travel together at load; they have to travel together at
  // failure too, or the consumer is told to reach for tools that always fail.
  const h = harness({
    config: {
      tools: [],
      plugins: [
        {
          name: "broken",
          tools: [],
          briefing: "Use assign_role to tag a session.",
          activate: () => {
            throw new Error("boom");
          },
        },
        { name: "fine", tools: [], briefing: "Second plugin note.", activate: null },
      ],
    },
  });
  const runtime = createExtensionRuntime(h.deps);
  await runtime.start();

  const { additionalContext } = await runtime.state().hooks.onSessionStart();
  assert.doesNotMatch(additionalContext, /assign_role/, "a dead plugin must not be advertised");
  assert.match(additionalContext, /Second plugin note\./);
});

test("no briefing is advertised until the relay is ready", async () => {
  const h = harness({ config: { tools: [], briefings: ["never seen"], plugins: [] } });
  const runtime = createExtensionRuntime(h.deps);

  assert.deepEqual(await runtime.state().hooks.onSessionStart(), {});
});

// -- plugin tools vs. boot state ----------------------------------------------

test("a plugin tool reports the BOOT failure, not a transient retry, when boot failed", async () => {
  // The relay never came up, so this plugin's activate never ran and no activation
  // failure was recorded. Falling through to the raw handler here let the plugin
  // report its own "try again in a moment" for a state that never resolves.
  let ran = false;
  const h = harness({
    config: {
      tools: [],
      plugins: [
        {
          name: "p",
          tools: [
            {
              name: "p_tool",
              description: "",
              parameters: { type: "object", properties: {} },
              handler: async () => {
                ran = true;
                return { textResultForLlm: "RAW", resultType: "success" };
              },
            },
          ],
          briefing: null,
          activate: null,
        },
      ],
    },
  });
  h.deps.startRelaySession = async () => {
    throw new Error("transport down");
  };
  const runtime = createExtensionRuntime(h.deps);
  await runtime.start();

  const tool = h.joined[0].tools.find((t) => t.name === "p_tool");
  const res = await tool.handler({});
  assert.equal(ran, false, "the raw handler must not run against a dead relay");
  assert.match(res.textResultForLlm, /failed to start: transport down/);
  assert.doesNotMatch(res.textResultForLlm, /try again in a moment/);
});

test("an activation failure is recorded IMMEDIATELY, not after the whole loop", async () => {
  // The relay is already delivering messages during activation, so a later plugin's
  // slow activate leaves a window in which an earlier failure must already be visible.
  const failures = new Map();
  const broken = {
    name: "broken",
    tools: [],
    briefing: null,
    activate: () => {
      throw new Error("boom");
    },
  };
  let seenDuringSlowActivate = null;
  const slow = {
    name: "slow",
    tools: [],
    briefing: null,
    activate: async () => {
      seenDuringSlowActivate = failures.get(broken);
    },
  };

  await activatePlugins({ plugins: [broken, slow], relay: {}, self: {}, failures });

  assert.equal(seenDuringSlowActivate, "boom", "the failure must be visible before the loop ends");
  assert.equal(failures.get(slow), undefined);
});

test("a plugin whose activate HANGS is bounded, so boot cannot stall forever", async () => {
  // A hang is not a throw. Without a ceiling the boot loop never finishes and every
  // core tool reports "still starting up" for the life of the session.
  const failures = new Map();
  const hanging = { name: "hanging", tools: [], briefing: null, activate: () => new Promise(() => {}) };

  await activatePlugins({
    plugins: [hanging],
    relay: {},
    self: {},
    failures,
    timeoutMs: 20,
  });

  assert.match(failures.get(hanging), /did not finish within 20ms/);
});

test("one plugin's failure does not disable a same-named plugin's tools", async () => {
  // Plugin names come from a file or folder name and are not unique — two entries in
  // AGENT_RELAY_PLUGINS are both called index.mjs.
  const mk = (toolName, activate) => ({
    name: "index.mjs",
    tools: [
      {
        name: toolName,
        description: "",
        parameters: { type: "object", properties: {} },
        handler: async () => ({ textResultForLlm: "RAN", resultType: "success" }),
      },
    ],
    briefing: null,
    activate,
  });
  const h = harness({
    config: {
      tools: [],
      plugins: [
        mk("a_tool", () => {
          throw new Error("boom");
        }),
        mk("b_tool", null),
      ],
    },
  });
  const runtime = createExtensionRuntime(h.deps);
  await runtime.start();

  const a = await h.joined[0].tools.find((t) => t.name === "a_tool").handler({});
  const b = await h.joined[0].tools.find((t) => t.name === "b_tool").handler({});
  assert.match(a.textResultForLlm, /failed to activate: boom/);
  assert.equal(b.textResultForLlm, "RAN", "the healthy namesake must still work");
});

// -- buffered diagnostics -----------------------------------------------------

test("registration publishes the chosen name, not the environment's preview", async () => {
  const h = harness({ deps: { env: { AGENT_RELAY_NAME: "preview" } } });
  h.deps.startRelaySession = async () => {
    assert.deepEqual(h.names, [], "must not publish before registration");
    return { self: h.self, relay: {}, transport: {} };
  };
  await createExtensionRuntime(h.deps).start();
  assert.deepEqual(h.names, ["loon"]);
});

test("transport re-registration refreshes the published name, but never after shutdown", async () => {
  const h = harness();
  let onRegistered;
  h.deps.startRelaySession = async (args) => {
    onRegistered = args.onRegistered;
    return { self: h.self, relay: {}, transport: {} };
  };
  const runtime = createExtensionRuntime(h.deps);
  await runtime.start();
  onRegistered({ ...h.self, name: "liam" });
  assert.deepEqual(h.names, ["loon", "liam"]);
  await runtime.shutdown();
  onRegistered({ ...h.self, name: "rick" });
  assert.deepEqual(h.names, ["loon", "liam"]);
});

test("statusline publication failures are logged without disabling messaging", async () => {
  for (const failAt of ["initialize", "publish"]) {
    const h = harness({
      deps: {
        createRegisteredNamePublisher: () => {
          if (failAt === "initialize") throw new Error("read-only directory");
          return {
            publish: () => { throw new Error("disk full"); },
            close: () => {},
          };
        },
      },
    });
    const runtime = createExtensionRuntime(h.deps);
    await runtime.start();
    assert.equal(runtime.state().ready, true);
    assert.ok(h.lines.some(({ msg }) => msg.includes(`could not ${failAt} registered statusline name`)));
  }
});

test("failed registration publishes no name and closes its snapshot lifetime", async () => {
  let closed = 0;
  const h = harness({
    deps: {
      startRelaySession: async () => { throw new Error("registration failed"); },
      createRegisteredNamePublisher: () => ({
        publish: (name) => h.names.push(name),
        close: () => { closed += 1; },
      }),
    },
  });
  await createExtensionRuntime(h.deps).start();
  assert.deepEqual(h.names, []);
  assert.equal(closed, 1);
});

test("diagnostic tags use the session id before registration and chosen name afterwards", async () => {
  const tags = [];
  const h = harness({
    deps: {
      env: { AGENT_RELAY_NAME: "preview" },
      createRollingFileLog: ({ tag }) => () => tags.push(tag()),
      createRelayLog: ({ fileLog }) => fileLog,
    },
  });
  await createExtensionRuntime(h.deps).start();
  assert.equal(tags[0], h.session.sessionId.slice(0, 8));
  assert.equal(tags.at(-1), `loon ${h.session.sessionId.slice(0, 8)}`);
  assert.ok(tags.every((tag) => !tag.includes("preview")));
});

test("plugin-load diagnostics are buffered and replayed inside the booting window", async () => {
  const h = harness();
  await createExtensionRuntime(h.deps).start();

  // The boot line establishes context and must come first; the buffered plugin
  // line follows it rather than being lost to a logger that did not exist yet.
  assert.match(h.lines[0].msg, /^boot datadir=/);
  const replayed = h.lines.find((l) => l.msg === "plugin loaded: fake");
  assert.ok(replayed, "buffered plugin line was not replayed");
  // It has to land while `booting` is still true, or a warning that the booting
  // window exists to surface would be filed away silently instead.
  assert.equal(replayed.booting, true);
});

test("the logger handed to plugins keeps working AFTER boot — it is retained for the session", async () => {
  // A plugin transport logs from background poll/sweep timers for the whole session,
  // and a plugin factory keeps `ctx.log` indefinitely. A buffer drained once and then
  // never read again would swallow all of it, silently.
  const h = harness();
  await createExtensionRuntime(h.deps).start();

  const pluginLog = h.createConfigOpts[0].log;
  pluginLog("postgres sweep: removed 3 message(s)");

  const late = h.lines.find((l) => l.msg === "postgres sweep: removed 3 message(s)");
  assert.ok(late, "a plugin logging after boot reached nobody");
  assert.equal(late.booting, false, "the booting window should be closed by now");
});

test("a transport warning during startRelaySession still surfaces inside the booting window", async () => {
  // This is the real shape of the bug: a remote transport's init() retries and warns
  // while connecting, which happens after the buffer would have been drained.
  const h = harness();
  h.deps.startRelaySession = async ({ log }) => {
    void log;
    h.createConfigOpts[0].log("connect attempt 1 failed, retrying", { level: "warning" });
    return {
      relay: { sendMessage: async () => ({}), listAgents: async () => [], stop: async () => {} },
      self: h.self,
      transport: { deregister: async () => {} },
    };
  };
  await createExtensionRuntime(h.deps).start();

  const warned = h.lines.find((l) => l.msg === "connect attempt 1 failed, retrying");
  assert.ok(warned, "the transport's connect warning was lost");
  assert.equal(warned.booting, true, "it must surface while booting, not be filed away");
});

// -- shutdown -----------------------------------------------------------------

test("shutdown deregisters presence then stops the relay, and is idempotent", async () => {
  const h = harness();
  let closed = 0;
  h.deps.createRegisteredNamePublisher = () => ({
    publish: () => {},
    close: () => { closed += 1; },
  });
  const runtime = createExtensionRuntime(h.deps);
  await runtime.start();

  await runtime.shutdown();
  await runtime.shutdown();

  assert.deepEqual(h.deregistered, [h.self.id]);
  assert.equal(h.stopped(), 1);
  assert.equal(closed, 1);
});

test("graceful shutdown waits for delivery before closing credentials even past the deregistration deadline", async () => {
  const draining = Promise.withResolvers();
  const release = Promise.withResolvers();
  let closed = false;
  const h = harness({
    config: { credentials: { close: () => { closed = true; } } },
    deps: { deregisterTimeoutMs: 5, startRelaySession: async () => ({
      relay: { stop: async () => { draining.resolve(); await release.promise; } },
      self: { id: "s", name: "s" }, transport: { deregister() {} },
    }) },
  });
  const runtime = createExtensionRuntime(h.deps);
  await runtime.start();
  const stopping = runtime.shutdown();
  await draining.promise;
  try {
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(closed, false);
  } finally {
    release.resolve();
    await stopping;
  }
  assert.equal(closed, true);
});

test("shutdown before the relay exists does not throw", async () => {
  const h = harness();
  await createExtensionRuntime(h.deps).shutdown();
  assert.deepEqual(h.deregistered, []);
});

test("shutdown stops a transport while authorization is still pending", async () => {
  let announce;
  let release;
  const pending = new Promise(resolve => { announce = resolve; });
  const stopped = new Promise(resolve => { release = resolve; });
  let stops = 0;
  const h = harness({
    config: { transport: { stop: async () => { stops++; release(); } } },
    deps: {
      startRelaySession: async () => {
        announce();
        await stopped;
        throw new Error("authorization cancelled");
      },
    },
  });
  const runtime = createExtensionRuntime(h.deps);
  const boot = runtime.start();
  await pending;
  await runtime.shutdown();
  await boot;
  assert.ok(stops >= 1);
  assert.match(runtime.state().bootError, /authorization cancelled/);
});

test("tools are joined before deferred logging and registered-name code loads", async () => {
  const h = harness();
  const later = [];
  const publisher = h.deps.createRegisteredNamePublisher;
  h.deps.createRollingFileLog = async () => { later.push(h.joined.length); return () => {}; };
  h.deps.createRelayLog = async ({ isBooting }) => {
    later.push(h.joined.length);
    return msg => h.lines.push({ msg, booting: isBooting() });
  };
  h.deps.createRegisteredNamePublisher = async () => {
    later.push(h.joined.length);
    return publisher();
  };
  await createExtensionRuntime(h.deps).start();
  assert.deepEqual(later, [1, 1, 1]);
  assert.equal(h.joined[0].tools.length, 2);
  assert.deepEqual(h.names, ["loon"]);
});

test("shutdown during deferred publisher loading clears it without connecting", async () => {
  const loading = Promise.withResolvers();
  const loaded = Promise.withResolvers();
  let closed = 0;
  const h = harness({
    config: { transport: { stop: async () => {} } },
    deps: {
      createRegisteredNamePublisher: async () => {
        loading.resolve();
        await loaded.promise;
        return {
          publish: (name) => h.names.push(name),
          close: () => { closed++; },
        };
      },
    },
  });
  const runtime = createExtensionRuntime(h.deps);
  const boot = runtime.start();
  await loading.promise;
  await runtime.shutdown();
  loaded.resolve();
  await boot;
  assert.deepEqual(h.order, ["createConfig", "joinSession"]);
  assert.deepEqual(h.names, []);
  assert.equal(closed, 1);
  assert.equal(runtime.state().ready, false);
});

test("a teardown requested DURING boot is honoured once boot completes", async () => {
  const h = harness();
  let runtime;
  h.deps.startRelaySession = async () => {
    h.order.push("startRelaySession");
    // Simulates onSessionEnd arriving while the transport is still coming up: at
    // this moment there is nothing to deregister, so the request must be replayed.
    await runtime.shutdown();
    return {
      relay: { sendMessage: async () => ({}), listAgents: async () => [], stop: async () => {} },
      self: h.self,
      transport: { deregister: async (s) => h.deregistered.push(s.id) },
    };
  };
  runtime = createExtensionRuntime(h.deps);
  await runtime.start();

  assert.deepEqual(h.deregistered, [h.self.id], "teardown during boot was dropped");
});

test("a teardown requested during a FAILING boot is still honoured", async () => {
  // A transport can half-open before throwing, so the replay belongs in `finally`
  // rather than on the success path only.
  const h = harness();
  let runtime;
  let stopped = 0;
  h.deps.startRelaySession = async () => {
    await runtime.shutdown();
    throw new Error("transport down");
  };
  runtime = createExtensionRuntime(h.deps);
  await runtime.start();

  // Nothing was assigned, so shutdown is a no-op — but it must have been ATTEMPTED
  // rather than skipped, and the boot failure must still be recorded.
  assert.equal(runtime.state().ready, false);
  assert.match(runtime.state().bootError, /transport down/);
  assert.equal(stopped, 0);
});

test("shutdown clears ready and stops startup during identity resolution without connecting", async () => {
  const resolving = Promise.withResolvers();
  const resolved = Promise.withResolvers();
  const calls = [];
  const { startRelaySession } = await import("../extension/bootstrap.mjs");
  const transport = {
    init: async () => calls.push("init"),
    register: async () => calls.push("register"),
    startReceiving: () => calls.push("receiving"),
    deregister: async () => calls.push("deregister"),
    stop: async () => calls.push("stop"),
  };
  const h = harness({
    config: {
      transport,
      credentials: { get: async () => null },
      identity: {
        resolve: async () => {
          resolving.resolve();
          await resolved.promise;
          return h.self;
        },
      },
    },
    deps: { startRelaySession },
  });
  const runtime = createExtensionRuntime(h.deps);
  const boot = runtime.start();
  await resolving.promise;
  await runtime.shutdown();
  resolved.resolve();
  await boot;
  assert.deepEqual(calls, ["stop"]);
  assert.equal(runtime.state().ready, false);
  assert.ok(h.lines.every(({ msg }) => !msg.includes("connected to")));
  assert.ok(h.lines.every(({ msg }) => !msg.includes("failed to start")));
  const afterStop = await h.joined[0].tools.find((t) => t.name === "list_relay_agents").handler({});
  assert.equal(afterStop.resultType, "failure");
  assert.match(afterStop.textResultForLlm, /shut down/i);
});

test("deferred createRelayLog failure records bootError so tools report startup failure", async () => {
  const sessionLogs = [];
  const h = harness({
    deps: {
      createRelayLog: async () => { throw new Error("logger module unavailable"); },
    },
  });
  h.session.log = async (msg, opts) => sessionLogs.push({ msg, opts });
  const runtime = createExtensionRuntime(h.deps);
  await runtime.start();
  assert.equal(runtime.state().ready, false);
  assert.match(runtime.state().bootError, /logger module unavailable/);
  const listAgents = h.joined[0].tools.find((t) => t.name === "list_relay_agents");
  const res = await listAgents.handler({});
  assert.equal(res.resultType, "failure");
  assert.match(res.textResultForLlm, /failed to start.*logger module unavailable/);
  assert.ok(sessionLogs.some((e) => e.msg.includes("logger module unavailable") && e.opts?.level === "error"));
});

test("explicit use after a DNS failure rebuilds one connection without rejoining or replaying a send", async () => {
  const release = Promise.withResolvers();
  let firstRegistration;
  let identities = 0;
  let publishers = 0;
  class PluginIdentity {
    get id() { return "s"; }
    name = "fixture";
    privateHelper = () => {};
  }
  let activations = 0;
  let attempts = 0;
  let sends = 0;
  const closed = [];
  const createCredentials = () => {
    const generation = ++attempts;
    return { get: async () => generation, close: async () => closed.push(generation) };
  };
  const createTransport = () => ({
    async init({ credentials, onRegistered }) {
      if (await credentials.get() === 1) {
        firstRegistration = onRegistered;
        throw Object.assign(new Error("lookup failed"), { code: "ENOTFOUND" });
      }
      await release.promise;
    },
    async register(self) {
      assert.equal(self.id, "s");
      self.name = "recovered";
    },
    async deregister() {},
    async listAgents() { return [{ id: "peer", name: "peer" }]; },
    async send() { sends++; throw Object.assign(new Error("delivery uncertain"), { code: "ECONNRESET" }); },
    startReceiving() {},
    async stop() {},
  });
  const h = harness({
    config: {
      remote: true, identity: { resolve: async () => {
        identities++;
        return Object.freeze(new PluginIdentity());
      } },
      credentials: createCredentials(), transport: createTransport(), createTransport, createCredentials,
      plugins: [{ name: "test", tools: [aTool("extra")], activate: () => { activations++; } }],
    },
    deps: { startRelaySession },
  });
  const publisher = h.deps.createRegisteredNamePublisher;
  h.deps.createRegisteredNamePublisher = () => { publishers++; return publisher(); };
  const runtime = createExtensionRuntime(h.deps);
  await runtime.start();
  const [send, list, extra] = h.joined[0].tools;
  const args = { to: "peer", content: "once" };
  assert.deepEqual(closed, [1]);
  assert.equal(attempts, 1);
  assert.deepEqual(await runtime.state().hooks.onSessionStart(), {});
  const replies = await Promise.all([send.handler(args), list.handler({}), extra.handler({})]);
  assert.ok(replies.every(r => r.resultType === "failure"));
  for (const reply of replies) assert.match(reply.textResultForLlm, /lookup failed.*not run or queued/);
  assert.equal(attempts, 1, "factories run after the tool response");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(attempts, 2);
  release.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.joined.length, 1);
  assert.equal(identities, 1);
  assert.equal(publishers, 1);
  assert.equal(activations, 1);
  firstRegistration({ id: "s", name: "obsolete" });
  assert.deepEqual(h.names, ["recovered"]);
  assert.equal((await extra.handler({})).resultType, "success");
  assert.match((await list.handler({})).textResultForLlm, /peer/);
  assert.equal(sends, 0);
  const uncertain = await send.handler(args);
  assert.equal(uncertain.resultType, "failure");
  assert.match(uncertain.textResultForLlm, /Delivery is uncertain.*before resending/);
  assert.equal(sends, 1);
  assert.equal(attempts, 2);
  await runtime.shutdown();
  assert.deepEqual(closed, [1, 2]);
});

test("the first remote registration can resolve a collision on a frozen identity", async () => {
  const proposal = Object.freeze({ id: "s", name: "first", candidates: Object.freeze(["first", "second"]) });
  const h = harness({
    config: {
      remote: true, identity: { resolve: () => proposal },
      transport: {
        async init() {},
        async register(self) { self.name = self.candidates[1]; },
        startReceiving() {},
        async deregister() {},
        async stop() {},
      },
    },
    deps: { startRelaySession },
  });
  const runtime = createExtensionRuntime(h.deps);
  await runtime.start();
  assert.equal(runtime.state().ready, true);
  assert.deepEqual(h.names, ["second"]);
  assert.equal(proposal.name, "first");
  await runtime.shutdown();
});

test("older remote plugins retain reload guidance without running another startup", async () => {
  let attempts = 0;
  const h = harness({
    config: { remote: true },
    deps: { startRelaySession: async () => {
      attempts++;
      throw Object.assign(new Error("lookup failed"), { code: "ENOTFOUND" });
    } },
  });
  const runtime = createExtensionRuntime(h.deps);
  await runtime.start();
  const result = await h.joined[0].tools[1].handler({});
  assert.equal(result.resultType, "failure");
  assert.match(result.textResultForLlm, /lookup failed.*Reload extensions/);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(attempts, 1);
  await runtime.shutdown();
});

test("a stopped helper can retry on demand but a subsequent sign-in failure stays actionable", async () => {
  let attempts = 0;
  const h = harness({
    config: { remote: true, createTransport: () => ({}), createCredentials: () => ({}) },
    deps: { startRelaySession: async () => {
      if (++attempts === 1) throw Object.assign(new Error("deadline"), {
        retryable: false, retryOnDemand: true, recoveryKind: "authorization-timeout",
      });
      throw Object.assign(new Error("run the repair command"), { retryable: false });
    } },
  });
  const runtime = createExtensionRuntime(h.deps);
  await runtime.start();
  const list = h.joined[0].tools[1];
  assert.match((await list.handler({})).textResultForLlm, /Authorization timed out.*reconnecting/);
  await new Promise(resolve => setImmediate(resolve));
  assert.match((await list.handler({})).textResultForLlm, /run the repair command/);
  assert.equal(attempts, 2);
  await runtime.shutdown();
});

test("deferred startup respects the provider delay and shutdown cancels pending recovery", async t => {
  let attempts = 0;
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const started = Promise.withResolvers();
  const cancelled = Promise.withResolvers();
  const h = harness({
    config: {
      remote: true, createTransport: () => ({ stop: () => cancelled.resolve() }), createCredentials: () => ({}),
    },
    deps: { startRelaySession: async () => {
      if (++attempts === 1) throw Object.assign(new Error("busy"), { authorizationDeferred: true, retryAfterMs: 6000 });
      started.resolve();
      await cancelled.promise;
      throw Object.assign(new Error("stopped"), { code: "EAI_AGAIN" });
    } },
  });
  const runtime = createExtensionRuntime(h.deps);
  await runtime.start();
  const list = h.joined[0].tools[1];
  assert.match((await list.handler({})).textResultForLlm, /authorization availability.*6 seconds/);
  now = 6000;
  assert.equal(attempts, 1);
  assert.match((await list.handler({})).textResultForLlm, /reconnecting/);
  await started.promise;
  await runtime.shutdown();
  await new Promise(resolve => setImmediate(resolve));
  assert.match((await list.handler({})).textResultForLlm, /shut down/);
  assert.equal(attempts, 2);
  assert.deepEqual(h.names, []);
});

test("legacy deferrals preserve the delay without suggesting unsupported retries", async () => {
  const h = harness({
    config: { remote: true },
    deps: { startRelaySession: async () => {
      throw Object.assign(new Error("Retry this request shortly."), { authorizationDeferred: true, retryAfterMs: 6050 });
    } },
  });
  const runtime = createExtensionRuntime(h.deps);
  await runtime.start();
  const res = await h.joined[0].tools[1].handler({});
  assert.match(res.textResultForLlm, /7 seconds.*Reload extensions/);
  assert.doesNotMatch(res.textResultForLlm, /Retry this request/);
  await runtime.shutdown();
});

test("a failed stop or credential cleanup prevents replacing the previous connection", async () => {
  for (const phase of ["stop", "close", "stall"]) {
    let attempts = 0;
    const h = harness({
      config: {
        remote: true, createTransport: () => ({}), createCredentials: () => ({}),
        transport: { async stop() { if (phase === "stop") throw new Error("cleanup failed"); } },
        credentials: { async close() {
          if (phase === "close") throw new Error("cleanup failed");
          if (phase === "stall") await new Promise(() => {});
        } },
      },
      deps: { deregisterTimeoutMs: 10, startRelaySession: async () => {
        attempts++;
        throw Object.assign(new Error("timeout"), { code: "ETIMEDOUT" });
      } },
    });
    const runtime = createExtensionRuntime(h.deps);
    await runtime.start();
    const res = await h.joined[0].tools[1].handler({});
    assert.match(res.textResultForLlm, /Cleanup was incomplete/);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(attempts, 1);
    await runtime.shutdown();
  }
});

test("shutdown during registration retires committed presence once before stopping the transport", async () => {
  for (const announceFirst of [true, false]) {
    const started = Promise.withResolvers();
    const finish = Promise.withResolvers();
    const events = [];
    let notify;
    const h = harness({
      config: {
        remote: true, identity: { resolve: () => ({ id: "s", name: "fixture" }) },
        createTransport: () => ({}), createCredentials: () => ({}),
        transport: {
          async init(ctx) { notify = ctx.onRegistered; },
          async register(self) {
            if (announceFirst) notify(self);
            started.resolve();
            await finish.promise;
            if (!announceFirst) notify(self);
            throw Object.assign(new Error("post-commit disconnect"), { code: "ECONNRESET" });
          },
          async deregister() { events.push("offline"); },
          async stop() { events.push("stop"); },
        },
      },
      deps: { startRelaySession },
    });
    const runtime = createExtensionRuntime(h.deps);
    const boot = runtime.start();
    await started.promise;
    const stopping = runtime.shutdown();
    await new Promise(resolve => setImmediate(resolve));
    finish.resolve();
    await Promise.all([stopping, boot]);
    assert.equal(events[0], "offline");
    assert.equal(events.filter(e => e === "offline").length, 1);
    assert.ok(events.includes("stop"));
    assert.deepEqual(h.names, []);
  }
});

test("an unconfirmed deregistration cannot race a replacement registration", async () => {
  for (const stall of [false, true]) {
    let attempts = 0;
    const h = harness({
      config: {
        remote: true, identity: { resolve: () => ({ id: "s", name: "fixture" }) },
        createTransport: () => { attempts++; return {}; }, createCredentials: () => ({}),
        transport: {
          async init() {}, async register() {}, async stop() {},
          startReceiving() { throw Object.assign(new Error("lost"), { code: "ECONNRESET" }); },
          async deregister() {
            if (stall) await new Promise(() => {});
            throw new Error("unknown deregistration result");
          },
        },
      },
      deps: { startRelaySession, deregisterTimeoutMs: 10 },
    });
    const runtime = createExtensionRuntime(h.deps);
    await runtime.start();
    const result = await h.joined[0].tools[1].handler({});
    assert.match(result.textResultForLlm, /cleanup was incomplete.*lost/i);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(attempts, 0);
    await runtime.shutdown();
  }
});

test("terminal repair guidance survives an unconfirmed transport stop", async () => {
  const h = harness({
    config: {
      remote: true, identity: { resolve: () => ({ id: "s", name: "fixture" }) },
      createTransport: () => ({}), createCredentials: () => ({}),
      transport: {
        async init() { throw Object.assign(new Error("repair the profile"), { retryable: false }); },
        async stop() { return false; },
      },
    },
    deps: { startRelaySession },
  });
  const runtime = createExtensionRuntime(h.deps);
  await runtime.start();
  assert.match((await h.joined[0].tools[1].handler({})).textResultForLlm, /incomplete.*repair the profile/);
  await runtime.shutdown();
});

test("unreadable plugin failures during deferred recovery retire the attempt", async () => {
  let stops = 0;
  let calls = 0;
  const h = harness({
    config: {
      remote: true, createTransport: () => ({ stop: () => { stops++; } }), createCredentials: () => ({}),
    },
    deps: { startRelaySession: async () => {
      if (++calls === 1) throw Object.assign(new Error("timeout"), { code: "ETIMEDOUT" });
      throw { get message() { throw new Error("invalid diagnostic"); } };
    } },
  });
  const runtime = createExtensionRuntime(h.deps);
  await runtime.start();
  const list = h.joined[0].tools[1];
  assert.match((await list.handler({})).textResultForLlm, /Connection timed out/);
  await new Promise(resolve => setImmediate(resolve));
  assert.match((await list.handler({})).textResultForLlm, /unreadable startup error/);
  assert.equal(stops, 1);
  await runtime.shutdown();
});

test("shutdown before recovery dispatch leaves stopped resources alone", async () => {
  let factories = 0;
  const h = harness({
    config: { remote: true, createTransport: () => { factories++; return {}; }, createCredentials: () => ({}) },
    deps: { startRelaySession: async () => { throw Object.assign(new Error("socket closed"), { code: "EPIPE" }); } },
  });
  const runtime = createExtensionRuntime(h.deps);
  await runtime.start();
  assert.match((await h.joined[0].tools[1].handler({})).textResultForLlm, /reconnecting/);
  await runtime.shutdown();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(factories, 0);
});

test("runtime transport failures in core tools return structured failure results", async () => {
  const h = harness({
    deps: {
      startRelaySession: async () => ({
        self: h.self,
        transport: { deregister: async () => {}, stop: async () => {} },
        relay: {
          listAgents: async () => { throw new Error("database connection timed out"); },
          sendMessage: async () => { throw new Error("socket closed"); },
          stop: async () => {},
        },
      }),
    },
  });
  const runtime = createExtensionRuntime(h.deps);
  await runtime.start();
  assert.equal(runtime.state().ready, true);
  const listRes = await h.joined[0].tools.find((t) => t.name === "list_relay_agents").handler({});
  assert.equal(listRes.resultType, "failure");
  assert.match(listRes.textResultForLlm, /Could not list agent-relay sessions: database connection timed out/);
  const sendRes = await h.joined[0].tools.find((t) => t.name === "send_message").handler({ to: "gull", content: "hi" });
  assert.equal(sendRes.resultType, "failure");
  assert.match(sendRes.textResultForLlm, /Could not send message: socket closed/);
  // Empty-message AggregateError (e.g. Node Happy Eyeballs ECONNREFUSED) formats causes without double colons.
  h.deps.startRelaySession = async () => ({
    self: h.self,
    transport: { deregister: async () => {}, stop: async () => {} },
    relay: {
      listAgents: async () => { throw new AggregateError([new Error("ECONNREFUSED 127.0.0.1"), new Error("ECONNREFUSED ::1")], ""); },
      sendMessage: async () => ({ ok: true, id: "m1" }),
      stop: async () => {},
    },
  });
  const aggRuntime = createExtensionRuntime(h.deps);
  await aggRuntime.start();
  const aggRes = await h.joined[1].tools.find((t) => t.name === "list_relay_agents").handler({});
  assert.equal(aggRes.resultType, "failure");
  assert.equal(aggRes.textResultForLlm, "Could not list agent-relay sessions: ECONNREFUSED 127.0.0.1; ECONNREFUSED ::1");
  await aggRuntime.shutdown();
  await runtime.shutdown();
  assert.equal(runtime.state().ready, false);
  const afterStop = await h.joined[0].tools.find((t) => t.name === "list_relay_agents").handler({});
  assert.equal(afterStop.resultType, "failure");
  assert.match(afterStop.textResultForLlm, /shut down/i);
});

test("shutdown during createConfig aborts before joinSession and stops transport", async () => {
  const loading = Promise.withResolvers();
  const loaded = Promise.withResolvers();
  let stopped = 0;
  const h = harness({
    deps: {
      createConfig: async () => {
        h.order.push("createConfig");
        loading.resolve();
        await loaded.promise;
        return {
          tools: [], briefings: [], plugins: [], interceptors: [], remote: false,
          transport: { stop: async () => { stopped++; } },
        };
      },
    },
  });
  const runtime = createExtensionRuntime(h.deps);
  const boot = runtime.start();
  await loading.promise;
  await runtime.shutdown();
  loaded.resolve();
  await boot;
  assert.deepEqual(h.order, ["createConfig"]);
  assert.equal(h.joined.length, 0);
  assert.equal(stopped, 1);
  assert.equal(runtime.state().ready, false);
});

test("shutdown bounds stalled deregister and still stops transport and closes credentials", async () => {
  let stopped = 0;
  let closed = 0;
  const h = harness({
    config: {
      tools: [], briefings: [], plugins: [], interceptors: [], remote: true,
      credentials: { get: async () => null, close: async () => { closed++; } },
      transport: { deregister: () => new Promise(() => {}), stop: async () => { stopped++; } },
    },
    deps: {
      deregisterTimeoutMs: 20,
      startRelaySession: async ({ config }) => ({
        self: h.self,
        transport: config.transport,
        relay: {
          listAgents: async () => [],
          sendMessage: async () => ({ ok: true, id: "m1" }),
          stop: async () => config.transport.stop(),
        },
      }),
    },
  });
  const runtime = createExtensionRuntime(h.deps);
  await runtime.start();
  await runtime.shutdown();
  assert.equal(stopped, 1);
  assert.equal(closed, 1);
});

test("shutdown bounds stalled credentials.close() instead of hanging teardown", async () => {
  let closed = 0;
  const h = harness({
    config: {
      tools: [], briefings: [], plugins: [], interceptors: [], remote: true,
      credentials: { get: async () => null, close: () => { closed++; return new Promise(() => {}); } },
      transport: { deregister: async () => {}, stop: async () => {} },
    },
    deps: {
      deregisterTimeoutMs: 20,
      startRelaySession: async ({ config }) => ({
        self: h.self,
        transport: config.transport,
        relay: {
          listAgents: async () => [],
          sendMessage: async () => ({ ok: true, id: "m1" }),
          stop: async () => config.transport.stop(),
        },
      }),
    },
  });
  const runtime = createExtensionRuntime(h.deps);
  await runtime.start();
  await runtime.shutdown();
  assert.equal(closed, 1);
});

// -- activation ---------------------------------------------------------------

test("plugins are activated after registration, in load order, before ready", async () => {
  const seen = [];
  const h = harness({
    config: {
      tools: [],
      briefings: [],
      plugins: [
        { name: "first", tools: [], briefing: null, activate: async () => seen.push("first") },
        { name: "second", tools: [], briefing: null, activate: async () => seen.push("second") },
      ],
    },
  });
  const runtime = createExtensionRuntime(h.deps);
  await runtime.start();

  assert.deepEqual(seen, ["first", "second"]);
  assert.equal(runtime.state().ready, true);
});

test("activate receives the REGISTERED identity and a working relay handle", async () => {
  let got = null;
  const h = harness({
    config: {
      tools: [],
      briefings: [],
      plugins: [{ name: "p", tools: [], briefing: null, activate: async (ctx) => { got = ctx; } }],
    },
  });
  await createExtensionRuntime(h.deps).start();

  // The identity a plugin could not know at factory time.
  assert.equal(got.self.name, "loon");
  assert.equal(typeof got.relay.sendMessage, "function");
  assert.equal(typeof got.relay.listAgents, "function");
  // Narrowed: lifecycle stays the host's.
  assert.equal(got.relay.stop, undefined);
  assert.deepEqual(await got.relay.listAgents(), [{ id: "s2", name: "gull", self: false }]);
});

test("a plugin without activate is simply skipped", async () => {
  const h = harness({
    config: { tools: [], briefings: [], plugins: [{ name: "p", tools: [], briefing: null, activate: null }] },
  });
  const runtime = createExtensionRuntime(h.deps);
  await runtime.start();
  assert.equal(runtime.state().ready, true);
});

test("a throwing activate does NOT abort an otherwise healthy session", async () => {
  const h = harness({
    config: {
      tools: [],
      briefings: [],
      plugins: [
        { name: "broken", tools: [], briefing: null, activate: async () => { throw new Error("no db"); } },
        { name: "fine", tools: [], briefing: null, activate: async () => {} },
      ],
    },
  });
  const runtime = createExtensionRuntime(h.deps);
  await runtime.start();

  // The relay is up and messaging works; only the plugin failed.
  assert.equal(runtime.state().ready, true);
  assert.equal(runtime.state().bootError, null);
  // And the failure is visible, named, as a warning inside the booting window.
  const warned = h.lines.find((l) => /plugin "broken" failed to activate: no db/.test(l.msg));
  assert.ok(warned, "the activation failure was not reported");
  assert.equal(warned.booting, true);
});

test("a later plugin still activates after an earlier one throws", async () => {
  const seen = [];
  const h = harness({
    config: {
      tools: [],
      briefings: [],
      plugins: [
        { name: "broken", tools: [], briefing: null, activate: async () => { throw new Error("x"); } },
        { name: "later", tools: [], briefing: null, activate: async () => seen.push("later") },
      ],
    },
  });
  await createExtensionRuntime(h.deps).start();
  assert.deepEqual(seen, ["later"]);
});

test("tools of a plugin that failed to activate report a DURABLE failure, not 'still starting up'", async () => {
  const h = harness({
    config: {
      tools: [],
      briefings: [],
      plugins: [
        {
          name: "broken",
          tools: [aTool("assign_role")],
          briefing: null,
          activate: async () => { throw new Error("no db"); },
        },
      ],
    },
  });
  await createExtensionRuntime(h.deps).start();

  const assignRole = h.joined[0].tools.find((t) => t.name === "assign_role");
  const res = await assignRole.handler({});
  assert.equal(res.resultType, "failure");
  assert.match(res.textResultForLlm, /plugin "broken" failed to activate: no db/);
  // The distinction that matters: this condition never resolves, so it must not
  // invite a retry the way core's transient not-ready message does.
  assert.doesNotMatch(res.textResultForLlm, /try again/);
});

test("tools of a plugin that activated fine are untouched", async () => {
  const h = harness({
    config: {
      tools: [],
      briefings: [],
      plugins: [{ name: "ok", tools: [aTool("assign_role")], briefing: null, activate: async () => {} }],
    },
  });
  await createExtensionRuntime(h.deps).start();

  const assignRole = h.joined[0].tools.find((t) => t.name === "assign_role");
  const res = await assignRole.handler({});
  assert.equal(res.resultType, "success");
  assert.equal(res.textResultForLlm, "assign_role");
});

test("one plugin's activation failure does not disable another plugin's tools", async () => {
  const h = harness({
    config: {
      tools: [],
      briefings: [],
      plugins: [
        { name: "broken", tools: [aTool("bad_tool")], briefing: null, activate: async () => { throw new Error("x"); } },
        { name: "ok", tools: [aTool("good_tool")], briefing: null, activate: async () => {} },
      ],
    },
  });
  await createExtensionRuntime(h.deps).start();

  const bad = await h.joined[0].tools.find((t) => t.name === "bad_tool").handler({});
  const good = await h.joined[0].tools.find((t) => t.name === "good_tool").handler({});
  assert.equal(bad.resultType, "failure");
  assert.equal(good.resultType, "success");
});

test("activation runs BEFORE the session is announced as ready", async () => {
  // A plugin acting at activation must not observe a session the consumer could
  // already be using, so `ready` has to flip after activation completes.
  let readyDuringActivation = null;
  let runtime;
  const h = harness({
    config: {
      tools: [],
      briefings: [],
      plugins: [
        {
          name: "p",
          tools: [],
          briefing: null,
          activate: async () => { readyDuringActivation = runtime.state().ready; },
        },
      ],
    },
  });
  runtime = createExtensionRuntime(h.deps);
  await runtime.start();

  assert.equal(readyDuringActivation, false);
  assert.equal(runtime.state().ready, true);
});

test("the log marks the connection ATTEMPT, so a truncated log is interpretable", async () => {
  // Bringing a remote transport up takes tens of seconds, and a session can finish
  // and exit inside that window. Without this line the log ends at "plugin loaded",
  // where still-connecting, died-silently, and process-exited-first all look alike.
  const h = harness({ config: { tools: [], plugins: [], remote: true } });
  await createExtensionRuntime(h.deps).start();

  const attempt = h.lines.findIndex((l) => /connecting via remote transport/.test(l.msg));
  const outcome = h.lines.findIndex((l) => /^registered /.test(l.msg));
  assert.ok(attempt >= 0, "the attempt must be recorded before it is made");
  assert.ok(outcome > attempt, "and the outcome must follow it");
});

test("the attempt line names WHICH transport, since that is what predicts the wait", async () => {
  const h = harness({ config: { tools: [], plugins: [], remote: false } });
  await createExtensionRuntime(h.deps).start();
  assert.ok(h.lines.some((l) => /connecting via local transport/.test(l.msg)));
});

test("a boot that fails leaves the attempt line followed by the reason", async () => {
  const h = harness({ config: { tools: [], plugins: [], remote: true } });
  h.deps.startRelaySession = async () => { throw new Error("transport down"); };
  await createExtensionRuntime(h.deps).start();

  const attempt = h.lines.findIndex((l) => /connecting via remote transport/.test(l.msg));
  const failure = h.lines.findIndex((l) => /failed to start: transport down/.test(l.msg));
  assert.ok(attempt >= 0 && failure > attempt, "attempt then reason, in that order");
});
