// agent-relay — extension runtime (the testable half of the entry).
//
// `extension.mjs` is a shim that wires the real SDK/filesystem dependencies into
// this factory and starts it. Everything with behaviour lives here so the boot
// sequence can be exercised with fakes: the previous top-level `await
// joinSession(...)` could not be tested at all, which mattered once plugins began
// contributing tools and the load order had to change.
//
// Boot order (and why it is this order):
//   1. resolve the data dir            — no session needed
//   2. load plugins via createConfig   — MUST precede joinSession, because tool
//                                        declarations are one-shot in the join
//                                        payload and cannot be added afterwards
//   3. joinSession(core + plugin tools)
//   4. build the real logger           — its tag derives from session.sessionId,
//                                        which only exists now, so plugin-load
//                                        diagnostics are buffered until here
//   5. bring the relay online
//
// A plugin failure at step 2 is recorded and boot CONTINUES to step 3 with core's
// tools only, so `send_message` still exists to report what went wrong. That is
// the same fail-loud-but-visible contract the entry had before the reorder.

import { formatRoster } from "./roster.mjs";
import { cleanupWithin } from "./await-with-timeout.mjs";
import { join } from "node:path";

const networkFailures = new Set([
  "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH", "EPIPE",
]);

function recoveryReason(error) {
  if (error?.retryOnDemand === false || (error?.retryable === false && error.retryOnDemand !== true)) return null;
  if (error?.retryOnDemand === true || error?.authorizationDeferred === true) {
    switch (error.recoveryKind) {
      case "network": return "Network connection failed.";
      case "connection-timeout": return "Connection timed out.";
      case "query-timeout": return "A startup query timed out.";
      case "service-busy": return "The remote service is busy.";
      case "authorization-wait": return "Timed out waiting for another authorization.";
      case "authorization-timeout": return "Authorization timed out.";
    }
  }
  if (error?.authorizationDeferred === true) return "Waiting for authorization availability.";
  if (error?.code === "ETIMEDOUT") return "Connection timed out.";
  if (error?.code === "ENOTFOUND" || error?.code === "EAI_AGAIN") return "Host name lookup failed.";
  if (networkFailures.has(error?.code)) return "Network connection failed.";
  return error?.retryOnDemand === true ? "Remote connection failed." : null;
}

function createStartupRecovery(onFailure) {
  let pending = null;
  let running = null;
  let dispatch = null;
  return {
    arm(reason, delay, start) {
      pending = { reason, after: performance.now() + (Number.isFinite(delay) ? Math.max(0, delay) : 0), start };
    },
    request() {
      if (running) return `${running} Relay is reconnecting. Wait for the connection confirmation.`;
      if (!pending) return null;
      const { reason, after, start } = pending;
      const remaining = after - performance.now();
      if (remaining > 0) return `${reason} Retry in ${Math.ceil(remaining / 1000)} seconds.`;
      // Reserve before yielding; the calling tool returns before any factory runs.
      pending = null;
      running = reason;
      dispatch = setImmediate(async () => {
        dispatch = null;
        try { await start(); }
        catch { pending = null; await onFailure(); }
        finally { running = null; }
      });
      return `${reason} Relay is reconnecting. Wait for the connection confirmation.`;
    },
    cancel() {
      if (dispatch) clearImmediate(dispatch);
      dispatch = null;
      pending = null;
      running = null;
    },
  };
}

// Bootstrap and shutdown can observe the same commit before startRelaySession
// returns. Give that registration a single, bounded offline transition.
function registrationGuard(transport, timeoutMs) {
  let pending;
  let committed;
  let offline;
  return {
    begin() { pending = Promise.withResolvers(); },
    commit(identity) {
      committed = identity;
      pending?.resolve();
    },
    settle() { pending?.resolve(); },
    async retire(identity) {
      if (pending && !committed && !await cleanupWithin(() => pending.promise, timeoutMs)) return false;
      const target = committed ?? identity;
      if (!target) return true;
      offline ??= cleanupWithin(() => transport.deregister(target), timeoutMs);
      return offline;
    },
  };
}

/**
 * Narrow the relay to what a plugin legitimately needs. A plugin gets to send and to
 * see who is reachable; it does not get to stop the relay or reach the transport,
 * which are the host's lifecycle to own.
 */
function pluginRelayFacade(relay) {
  return {
    sendMessage: (args) => relay.sendMessage(args),
    listAgents: () => relay.listAgents(),
    setAttributes: (args) => relay.setAttributes(args),
  };
}

/**
 * Wrap each plugin tool so that a plugin which never came up says so, instead of
 * running against half-initialised state.
 *
 * Two distinct conditions have to be told apart, and both were previously reported
 * with the plugin's own transient "not ready" message:
 *
 * - the relay is not usable at all — still booting, reconnecting, or failed; and
 * - this particular plugin failed to activate while the session is otherwise healthy.
 *
 * @param {Array<{ tools: Array<object> }>} plugins
 * @param {Map<object, string>} failures  Keyed by plugin RECORD, not by name: plugin
 *   names are derived from a file or folder name and are not unique, so keying by
 *   name let one plugin's failure disable an unrelated namesake's tools.
 * @param {() => object|null} relayUnusable  Returns a result when the relay itself is
 *   unusable, or null when it is fine.
 */
function guardPluginTools(plugins, failures, relayUnusable) {
  const guarded = [];
  for (const plugin of plugins) {
    for (const tool of plugin.tools) {
      guarded.push({
        ...tool,
        handler: async (args) => {
          const unusable = relayUnusable();
          if (unusable) return unusable;
          const failure = failures.get(plugin);
          if (failure) {
            return {
              textResultForLlm:
                `agent-relay: plugin "${plugin.name}" failed to activate: ${failure}. ` +
                `Its tools are unavailable for the rest of this session.`,
              resultType: "failure",
            };
          }
          return tool.handler(args);
        },
      });
    }
  }
  return guarded;
}

/**
 * Build the extension runtime.
 *
 * @param {object} deps  All external collaborators, injectable for tests.
 * @param {(config: object) => Promise<any>} deps.joinSession
 * @param {(opts: object) => Promise<any>} deps.createConfig
 * @param {(opts: object) => Promise<any>} deps.startRelaySession
 * @param {() => string} deps.resolveDataDir
 * @param {(opts: object) => Function|Promise<Function>} deps.createRollingFileLog
 * @param {(opts: object) => Function|Promise<Function>} deps.createRelayLog
 * @param {(opts: object) => { publish: Function, close: Function }|Promise<{ publish: Function, close: Function }>} deps.createRegisteredNamePublisher
 * @param {NodeJS.ProcessEnv} [deps.env]
 * @param {number} [deps.deregisterTimeoutMs]  Max ms teardown waits for best-effort deregister (default 5000).
 * @returns {{ start: () => Promise<void>, shutdown: () => Promise<void>, state: () => object }}
 */
export function createExtensionRuntime({
  joinSession,
  createConfig,
  startRelaySession,
  resolveDataDir,
  createRollingFileLog,
  createRelayLog,
  createRegisteredNamePublisher,
  env = process.env,
  deregisterTimeoutMs = 5_000,
}) {
  let relay = null;
  let self = null;
  let transport = null;
  let credentials = null;
  let session = null;
  let ready = false; // true only after a fully successful bootstrap (relay started)
  let bootError = null;
  let booting = true;
  const recovery = createStartupRecovery(async () => {
    ready = false;
    bootError = "Recovery failed unexpectedly. Reload extensions before retrying.";
    try { await teardown(); } catch { /* recovery is disabled even if teardown fails */ }
    try { relayLog(`agent-relay: ${bootError}`, { level: "error" }); } catch { /* retained for tool calls */ }
  });
  let identityProposal;
  let stopRequested = false;
  let pendingShutdown = null;
  let registration = null;
  let closedCredentials = false;
  let stoppedTarget = null;
  let loadedPlugins = [];
  let namePublisher = null;
  let relayLog = () => {};
  /** plugin record -> activation failure message. Read by guarded tool handlers. */
  const pluginFailures = new Map();

  const errorMessage = (err) => {
    if (err instanceof AggregateError) {
      const causes = Array.isArray(err.errors)
        ? err.errors.map(errorMessage).filter(Boolean).join("; ")
        : "";
      if (err.message && causes) return `${err.message}: ${causes}`;
      return err.message || causes || String(err);
    }
    return (err && err.message) || String(err);
  };

  /**
   * Briefing text from plugins that are actually usable.
   *
   * Computed at call time, not at load time: `onSessionStart` runs after activation,
   * so a plugin that failed is already known. Briefing a plugin's tools anyway would
   * tell the consumer to reach for tools that now always fail — the same "tools and
   * briefing travel together" rule the loader enforces, applied to the other end.
   */
  function pluginBriefings() {
    return loadedPlugins
      .filter((p) => p.briefing && !pluginFailures.has(p))
      .map((p) => p.briefing);
  }

  /** Result returned by tools before the relay is usable (booting, boot-failed, or stopped). */
  function notReadyResult() {
    if (stopRequested) {
      return { textResultForLlm: "agent-relay has shut down.", resultType: "failure" };
    }
    const status = recovery.request();
    if (status) {
      return {
        textResultForLlm: `agent-relay: ${status} This operation was not run or queued.`,
        resultType: "failure",
      };
    }
    if (bootError) {
      return { textResultForLlm: `agent-relay failed to start: ${bootError}`, resultType: "failure" };
    }
    return {
      // Says how long, because "in a moment" invites an immediate retry that fails
      // the same way. Bringing a cross-machine transport up means minting a token,
      // opening TLS, migrating and registering — tens of seconds, not an instant.
      textResultForLlm:
        "agent-relay is still connecting. Remote authorization can take more than " +
        "a minute. Wait for the connection confirmation before retrying; if it " +
        "does not arrive, check the diagnostic log.",
      resultType: "failure",
    };
  }

  const coreTools = [
    {
      name: "send_message",
      description:
        "Send a text message to another agent-relay session, waking it into a new turn. " +
        "Address the recipient by name (see list_relay_agents) or by its session id.",
      parameters: {
        type: "object",
        properties: {
          to: { type: "string", description: "Recipient name or session id" },
          content: { type: "string", description: "The message text to deliver" },
          in_reply_to: {
            type: "string",
            description: "Optional id of a message this is replying to",
          },
        },
        required: ["to", "content"],
      },
      handler: async (args) => {
        if (!ready) return notReadyResult();
        try {
          const res = await relay.sendMessage({
            to: args.to,
            content: args.content,
            inReplyTo: args.in_reply_to,
          });
          return res.ok
            ? {
                textResultForLlm:
                  `Message sent to "${args.to}" (id: ${res.id}). ` +
                  `Any reply will arrive automatically as a new turn — do not poll.`,
                resultType: "success",
              }
            : { textResultForLlm: res.deliveryUncertain ? res.error : `Could not send message: ${res.error}`, resultType: "failure" };
        } catch (err) {
          return {
            textResultForLlm: `Could not send message: ${errorMessage(err)}`,
            resultType: "failure",
          };
        }
      },
    },
    {
      name: "list_relay_agents",
      description: "List the agent-relay sessions currently reachable for messaging.",
      parameters: { type: "object", properties: {} },
      handler: async () => {
        if (!ready) return notReadyResult();
        try {
          const agents = await relay.listAgents();
          if (agents.length === 0) {
            return {
              textResultForLlm: "No agent-relay peers are currently registered.",
              resultType: "success",
            };
          }
          const lines = formatRoster(agents);
          return {
            textResultForLlm: `Reachable agent-relay sessions:\n${lines}`,
            resultType: "success",
          };
        } catch (err) {
          return {
            textResultForLlm: `Could not list agent-relay sessions: ${errorMessage(err)}`,
            resultType: "failure",
          };
        }
      },
    },
  ];

  /** Names the entry owns. A plugin claiming one of these fails to load. */
  const coreToolNames = coreTools.map((t) => t.name);

  const hooks = {
    onSessionStart: async () => {
      if (!ready) return {}; // don't advertise connectivity until fully registered
      // Core describes its own tools; each plugin describes its own. Core does not
      // hold a hardcoded description of a tool surface it no longer solely owns —
      // Composed rather than hardcoded so plugin capabilities are discoverable —
      // otherwise the briefing goes stale the first time any plugin adds a tool,
      // and a plugin's tools stay undiscoverable to the consumer that matters.
      const core =
        `You are connected to agent-relay as "${self.name}". ` +
        `Use list_relay_agents to see reachable peers and send_message(to, content) to message ` +
        `another session — their replies arrive automatically as new turns (no polling).`;
      return { additionalContext: [core, ...pluginBriefings()].join("\n\n") };
    },
    onSessionEnd: async () => {
      await shutdown();
    },
  };

  function clearRegisteredName() {
    const publisher = namePublisher;
    namePublisher = null;
    try {
      publisher?.close();
    } catch (err) {
      relayLog(`agent-relay: could not clear registered statusline name: ${errorMessage(err)}`, {
        level: "warning",
      });
    }
  }

  function publishRegisteredName(identity) {
    if (stopRequested) return;
    try {
      namePublisher?.publish(identity.name);
    } catch (err) {
      relayLog(`agent-relay: could not publish registered statusline name: ${errorMessage(err)}`, {
        level: "warning",
      });
    }
  }

  async function runTeardown(keepPublisher) {
    let retired = true;
    if (!keepPublisher || stopRequested) clearRegisteredName();
    if (registration) {
      retired = await registration.retire(self);
    }
    const target = relay ?? transport;
    if (target && target !== stoppedTarget) {
      stoppedTarget = target;
      // A live transport owns its graceful drain. Only failed startup needs
      // a bounded retirement decision before considering another generation.
      const deadline = stopRequested && relay ? null : deregisterTimeoutMs;
      if (!await cleanupWithin(() => target.stop?.(), deadline)) retired = false;
    }
    if (credentials && !closedCredentials) {
      closedCredentials = true;
      if (!await cleanupWithin(() => credentials.close?.(), deregisterTimeoutMs)) retired = false;
    }
    return retired;
  }

  function teardown(keepPublisher = false) {
    pendingShutdown = (pendingShutdown ?? Promise.resolve()).then(() => runTeardown(keepPublisher));
    return pendingShutdown;
  }

  /** Deregister presence then stop the transport. Coalesced and idempotent. */
  async function shutdown() {
    stopRequested = true;
    recovery.cancel();
    ready = false;
    return teardown();
  }

  async function start() {
    if (stopRequested) return;
    // Resolve the canonical data dir first (pure but can throw on an odd HOME).
    // Needed by plugins, and it does not depend on the session.
    let dataDir = null;
    try {
      dataDir = resolveDataDir();
    } catch {
      /* data dir unresolvable → degrade to timeline-only logging */
    }

    // Plugins load BEFORE the session exists, so there is no session id yet and
    // therefore no log tag. Buffer until the real logger is built — but this
    // function is RETAINED for the life of the session by every plugin factory and
    // by a plugin-supplied transport (whose connect retries and sweeps log from
    // background timers), so it must forward once a sink exists rather than going
    // write-only after a single drain.
    let logSink = null;
    const buffered = [];
    const pluginLog = (message, opts) => {
      if (logSink) logSink(message, opts);
      else buffered.push([message, opts]);
    };

    let config = null;
    try {
      config = await createConfig({
        env,
        dataDir,
        log: pluginLog,
        reservedToolNames: coreToolNames,
      });
    } catch (err) {
      // A bad plugin is terminal for the relay but NOT for the join: we still
      // register core's tools below so the failure is reportable through them.
      // `err` is not necessarily an Error — a plugin factory may throw anything.
      bootError = errorMessage(err);
    }

    transport = config?.transport ?? null;
    credentials = config?.credentials ?? null;
    if (stopRequested) {
      await shutdown();
      return;
    }

    loadedPlugins = config?.plugins ?? [];
    const tools = [
      ...coreTools,
      ...guardPluginTools(loadedPlugins, pluginFailures, () => (ready ? null : notReadyResult())),
    ];

    try {
      session = await joinSession({ tools, hooks });
    } catch (err) {
      await shutdown();
      throw err;
    }
    if (stopRequested) {
      await shutdown();
      return;
    }

    // Until registration completes only the session id is known. Afterwards the
    // log uses the same authoritative name as the briefing and statusline.
    const sessionId = String(session.sessionId ?? "");
    const sessionTag = () => `${self?.name ?? ""} ${sessionId.slice(0, 8)}`.trim();

    let fileLog = () => {};

    try {
      // A rolling on-disk log in the canonical data dir, so diagnostics survive after the
      // live session timeline scrolls away — and exist even when no session is watching.
      // Best-effort: created defensively, and the logger itself never throws.
      if (dataDir) {
        try {
          fileLog = await createRollingFileLog({ dir: join(dataDir, "logs"), tag: sessionTag });
        } catch {
          /* logger construction failed → degrade to timeline-only logging */
        }
      }
      if (stopRequested) return;

      // Diagnostics are durable in the rolling FILE log; only a curated few also surface in
      // the live terminal (the "connected" line, startup connect warnings, and errors) so
      // the session isn't cluttered with technical detail — see createRelayLog. `booting`
      // gates the startup-warning window: warnings surface while booting, file-only after.
      relayLog = await createRelayLog({
        sessionLog: (msg, opts) => session.log?.(msg, opts),
        fileLog,
        isBooting: () => booting,
      });
      if (stopRequested) return;

      // One boot line establishes the per-session context every later line is read against:
      // where this session's data + logs live. Without it, a shared log can't be correlated
      // to a session.
      relayLog(`boot datadir=${dataDir ?? "?"}`);
      // Replay everything the plugin loader said before a tagged logger existed, then
      // point the retained plugin logger at the real one. Drain first so replayed
      // lines keep their order ahead of anything logged from here on; both statements
      // are synchronous, so nothing can interleave between them.
      for (const [message, opts] of buffered.splice(0)) relayLog(message, opts);
      logSink = relayLog;
    } catch (err) {
      bootError = errorMessage(err);
      await teardown();
      if (!stopRequested) {
        const line = `agent-relay failed to start: ${bootError}`;
        try { fileLog(line, { level: "error" }); } catch { /* best-effort */ }
        try { Promise.resolve(session.log?.(line, { level: "error" })).catch(() => {}); } catch { /* best-effort */ }
      }
      return;
    }
    await connect(config, dataDir, sessionId);
  }

  async function connect(config, dataDir, sessionId, recovering = false) {
    if (stopRequested) return;
    booting = true;
    let startingTransport = false;
    let retired = false;
    try {
      if (recovering) {
        bootError = null;
        transport = config.createTransport({ recovery: true });
        if (transport === stoppedTarget) throw new Error("transport factory returned a stopped transport");
        credentials = config.createCredentials({ recovery: true });
        if (credentials === config.credentials && credentials.close) {
          throw new Error("credentials factory returned a closed provider");
        }
        closedCredentials = false;
        config = { ...config, transport, credentials };
      }
      if (!recovering && dataDir && !stopRequested) {
        try {
          namePublisher = await createRegisteredNamePublisher({
            dir: dataDir,
            sessionId,
            isStopped: () => stopRequested,
          });
        } catch (err) {
          relayLog(`agent-relay: could not initialize registered statusline name: ${errorMessage(err)}`, {
            level: "warning",
          });
        }
      }
      if (stopRequested) return;

      // Guard on the actual invariant. `bootError` is a message, and a plugin can
      // throw something without one — testing it instead of `config` would let boot
      // continue and replace the plugin's error with a null dereference.
      if (!config) {
        clearRegisteredName();
        relayLog(`agent-relay failed to start: ${bootError}`, { level: "error" });
        return;
      }

      // Mark the attempt BEFORE making it. Bringing a remote transport up costs real
      // time — around 20s against Azure Postgres, since it mints an Entra token,
      // opens TLS, migrates and registers — and a session can easily finish and exit
      // inside that window. Without this line the log ends at "plugin loaded" and
      // three very different outcomes are indistinguishable: still connecting, died
      // silently, or the process exited first. With it, a log that stops here says
      // exactly which.
      relayLog(`connecting via ${config.remote ? "remote" : "local"} transport…`);
      startingTransport = !config.identity;
      registration = registrationGuard(config.transport, deregisterTimeoutMs);
      const started = await startRelaySession({
        session,
        config,
        registration,
        log: relayLog,
        identityProposal,
        onIdentityResolved: config.remote ? proposal => {
          identityProposal = proposal;
          startingTransport = true;
        } : undefined,
        onRegistered: (identity) => {
          if (!retired && relay) publishRegisteredName(identity);
        },
        isStopped: () => stopRequested || retired,
        deregisterTimeoutMs,
      });
      startingTransport = false;
      relay = started.relay;
      self = started.self;
      transport = started.transport;
      if (transport !== config.transport) registration = registrationGuard(transport, deregisterTimeoutMs);
      if (stopRequested) return;
      // Publish only after bootstrap succeeds. A failed attempt keeps its empty
      // runtime-owned snapshot without reclaiming a newer runtime's pointer.
      publishRegisteredName(self);
      // File-only registration detail (id/name) for the log; the human-facing
      // confirmation is the single terminal line below.
      relayLog(`registered id=${String(self.id ?? "").slice(0, 8)} name=${self.name}`);
      // Plugins act on the mesh for the first time here — after registration, before
      // the session is announced as ready. A plugin that throws is contained: its own
      // tools report the failure, everything else carries on.
      const { activatePlugins } = await import("./bootstrap.mjs");
      if (stopRequested) return;
      await activatePlugins({
        plugins: config.plugins ?? [],
        relay: pluginRelayFacade(relay),
        self,
        failures: pluginFailures,
        log: relayLog,
        isStopped: () => stopRequested,
      });
      if (stopRequested) return;
      // The ONE line the user sees in the terminal on a successful join (🌐 = the
      // agent-mesh heritage icon). `config.remote` is true when a plugin supplied the
      // transport, false on the local default.
      relayLog(
        `🌐 agent-relay: connected to ${config.remote ? "remote" : "local"} transport as [${self.name}]`,
        { terminal: true },
      );
      // Set LAST: everything above can throw, and a half-started relay that reports
      // itself ready would have tools dereferencing a null relay.
      ready = true;
    } catch (err) {
      retired = true;
      ready = false;
      let reason;
      let delay;
      try {
        bootError = errorMessage(err);
        const transient = startingTransport && config.remote ? recoveryReason(err) : null;
        if (transient && config.createTransport && config.createCredentials) {
          delay = err.retryAfterMs;
          reason = transient;
        } else if (transient) {
          const wait = Number.isFinite(err.retryAfterMs) && err.retryAfterMs > 0
            ? ` Wait at least ${Math.ceil(err.retryAfterMs / 1000)} seconds.` : "";
          bootError = `${transient}${wait} Reload extensions once the condition clears.`;
        }
      } catch {
        bootError = "The provider returned an unreadable startup error. Reload extensions.";
      }
      const cleaned = await teardown(Boolean(reason));
      if (reason && !cleaned) {
        reason = null;
        clearRegisteredName();
        bootError += " Cleanup was incomplete. Reload extensions before retrying.";
      }
      if (!stopRequested) {
        if (reason) recovery.arm(reason, delay, () => connect(config, dataDir, sessionId, true));
        const hint = reason ? " Use list_relay_agents to retry the connection." : "";
        relayLog(`agent-relay failed to start: ${bootError}${hint}`, { level: "error" });
      }
    } finally {
      // If a teardown was requested while we were booting, honor it now — including
      // when boot failed, since a transport may have half-opened before throwing.
      if (stopRequested) {
        await shutdown();
      }
      // Startup window closed: from here on, only errors (not warnings) surface inline.
      booting = false;
    }
  }

  /** Inspection seam for tests. */
  function state() {
    return { session, relay, self, transport, ready, bootError, coreTools, hooks };
  }

  return { start, shutdown, state };
}
