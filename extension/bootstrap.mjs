// agent-relay - session bootstrap (composition/entry layer, NOT core).
//
// Extracted from extension.mjs so the boot sequence is unit-testable with
// injected fakes (no SDK, no DB): a fake transport whose init()/register() throws
// exercises the partial-boot cleanup path deterministically.
//
// Responsibilities (all entry-level wiring, no policy of its own):
//   - resolve identity,
//   - bring the transport online: init() then register(); if either throws, stop()
//     the (possibly half-opened) transport before propagating, so a partly-inited
//     transport never leaks,
//   - build the runtime sink, construct the core relay, start receiving.
//
// This layer holds NO retry/backoff/timeout policy for CONNECTING: connect
// resilience is the Transport's own concern (its init() owns any retry). There is
// deliberately no fallback to a different substrate - a connect failure propagates so
// the entry marks the relay inactive rather than silently partitioning the mesh.
//
// It DOES hold one liveness ceiling, on `activate` (below). That is a different class
// of thing: not a policy about reaching a substrate, but a bound on how long a third
// party's callback may hold the boot sequence open. Without it a plugin that never
// resolves puts core messaging behind someone else's network call, permanently and
// silently.

import { createRelay } from "./core/relay.mjs";
import { createCopilotSink } from "./sinks/copilot.mjs";
import { cleanupWithin } from "./await-with-timeout.mjs";

/**
 * Ceiling on a single plugin's `activate`. Generous — the transport is already
 * connected by this point — but bounded, because a hang here would otherwise stall
 * the boot loop for the life of the session.
 *
 * The race ABANDONS the plugin's promise; it cannot cancel it. A plugin that overruns
 * is recorded as failed and its tools say so, while its `activate` keeps running and
 * its side effects still land. So `activate` must be safe to finish after it has been
 * given up on — which is documented, because a plugin author cannot infer it.
 */
export const ACTIVATE_TIMEOUT_MS = 15_000;

/**
 * Bring a fully-composed config online and start the relay.
 *
 * Takes a PLAIN composed config (from `createConfig`), not a factory: identity is
 * resolved, then the transport is brought up linearly (init -> register). On any
 * failure during bring-up the transport is `stop()`ed (best-effort) and the error
 * propagates - the caller surfaces it / goes inactive.
 *
 * @param {object} deps
 * @param {import('./seams/identity.mjs').SessionLike} deps.session
 * @param {{
 *   identity: import('./seams/identity.mjs').IdentityProvider,
 *   credentials: import('./seams/credentials.mjs').CredentialProvider,
 *   transport: import('./seams/transport.mjs').Transport,
 *   interceptors?: import('./seams/interceptor.mjs').Interceptor[],
 * }} deps.config  The composed seam bundle.
 * @param {import('./seams/log.mjs').Logger} [deps.log]  Diagnostic logger (tee'd to the sink).
 * @param {(self: import('./seams/identity.mjs').AgentIdentity) => void} [deps.onRegistered]
 *   Optional notification after registration, including transport-owned reconnects.
 * @param {import('./seams/identity.mjs').AgentIdentity} [deps.identityProposal]
 * @param {(proposal: import('./seams/identity.mjs').AgentIdentity) => void} [deps.onIdentityResolved]
 *   Synchronous handoff of the reusable proposal, not a best-effort notification.
 *   If provided, it must succeed before any transport operation is attempted.
 * @param {() => boolean} [deps.isStopped]
 *   Optional cancellation check polled across awaited startup stages so teardown
 *   during bootstrap cannot proceed into transport initialization or receiving.
 * @returns {Promise<{
 *   relay: ReturnType<typeof createRelay>,
 *   self: import('./seams/identity.mjs').AgentIdentity,
 *   transport: import('./seams/transport.mjs').Transport,
 * }>}
 */
export async function startRelaySession({
  session,
  config,
  log,
  onRegistered,
  identityProposal,
  onIdentityResolved,
  registration,
  isStopped = () => false,
  deregisterTimeoutMs = 5_000,
}) {
  const abortIfStopped = () => {
    if (isStopped()) throw new Error("agent-relay stopped during startup");
  };

  abortIfStopped();
  const proposal = identityProposal ?? await config.identity.resolve(session);
  abortIfStopped();
  const self = config.remote || identityProposal || onIdentityResolved || Object.isFrozen(proposal)
    ? copyProposal(proposal) : proposal;
  onIdentityResolved?.(identityProposal ?? copyProposal(self));
  abortIfStopped();
  let notifiedInitial = false;
  const notifyRegistered = (identity) => {
    if (!identity || typeof identity.name !== "string" || !identity.name) return;
    if (identity.id !== self.id) return;
    notifiedInitial = true;
    registration?.commit(self);
    if (isStopped()) return;
    if (self.name !== identity.name) self.name = identity.name;
    try {
      onRegistered?.(self);
    } catch (err) {
      try {
        log?.(`agent-relay: registration notification failed: ${(err && err.message) || String(err)}`, {
          level: "warning",
        });
      } catch {
        // Even a broken diagnostic sink must not invalidate committed registration.
      }
    }
  };

  let registered = false;
  let relay = null;
  try {
    await config.transport.init({
      self, credentials: config.credentials, onRegistered: notifyRegistered,
    });
    abortIfStopped();
    registration?.begin();
    try {
      await config.transport.register(self);
      registered = true;
      registration?.commit(self);
    } finally {
      registration?.settle();
    }
    abortIfStopped();
    if (!notifiedInitial) notifyRegistered(self);

    // The Sink is the runtime-specific seam: this Copilot entry wakes via
    // session.send(); an ACP entry would build an ACP sink here instead. The tee'd
    // `log` is injected so the core's send/recv/poison lines reach the rolling file;
    // when omitted, the sink falls back to `session.log`.
    const sink = createCopilotSink(session, log);
    relay = createRelay({
      sink,
      self,
      transport: config.transport,
      interceptors: config.interceptors ?? [],
    });
    relay.start();
  } catch (err) {
    const offline = !(registered || notifiedInitial) || await (registration
      ? registration.retire(self)
      : cleanupWithin(() => config.transport.deregister(self), deregisterTimeoutMs));
    const stopped = await cleanupWithin(() => relay ? relay.stop() : config.transport.stop(), deregisterTimeoutMs);
    if (config.createTransport && (!offline || !stopped)) {
      throw new AggregateError([err], "Startup cleanup was incomplete. Reload extensions before retrying.");
    }
    throw err;
  }

  return { relay, self, transport: config.transport };
}

// Snapshot the identity contract before registration mutates the alias. Plugin
// instances can expose getters and non-serializable implementation details.
function copyProposal(identity) {
  const { id, name, candidates, attributes } = identity;
  return {
    id, name,
    ...(candidates ? { candidates: [...candidates] } : {}),
    ...(attributes ? { attributes: { ...attributes } } : {}),
  };
}

/**
 * Invoke every plugin's optional `activate` once, in load order, after this session
 * has registered and the relay exists.
 *
 * This is the ONLY moment a plugin can act on the mesh it just joined. Its factory
 * ran inside `createConfig` — before identity was resolved and before `register` —
 * so at that point it could read its configuration but could not know who it turned
 * out to be, nor see any peer. Declared tools only run when a consumer calls them.
 *
 * **Failure is contained, not fatal.** A plugin whose `activate` throws is an
 * additive capability that did not come up; the session's messaging is unaffected and
 * must keep working. So the error is logged naming the plugin and returned to the
 * caller, which marks that plugin's own tools as failed — rather than aborting a
 * session that is otherwise healthy. This is deliberately unlike plugin *loading*,
 * which is fail-loud: a bad registration means the seam graph itself is unknown, so
 * there is nothing safe to run.
 *
 * @param {object} deps
 * @param {Array<{ name: string, activate: Function|null }>} deps.plugins  In load order.
 * @param {object} deps.relay  The handle handed to plugins (a narrowed relay facade).
 * @param {import('./seams/identity.mjs').AgentIdentity} deps.self
 * @param {Map<object, string>} [deps.failures]  Written THROUGH as each plugin finishes,
 *   keyed by plugin record. Returning it only at the end would leave an already-failed
 *   plugin's tools reading a stale map while a later plugin is still activating. The
 *   host's readiness guard happens to close that window too — tools report not-ready
 *   for the whole activation loop — but relying on that would make this correct by
 *   coincidence, through a guard that lives in a different file and exists for another
 *   reason entirely.
 * @param {number} [deps.timeoutMs]  Ceiling on a single `activate`.
 * @param {import('./seams/log.mjs').Logger} [deps.log]
 * @returns {Promise<Map<object, string>>}  The same map, for callers that want it.
 */
export async function activatePlugins({
  plugins = [],
  relay,
  self,
  failures = new Map(),
  timeoutMs = ACTIVATE_TIMEOUT_MS,
  log = () => {},
  isStopped = () => false,
}) {
  for (const plugin of plugins) {
    if (isStopped()) break;
    if (typeof plugin.activate !== "function") continue;
    let timer = null;
    try {
      // A hang is not a throw, and without a ceiling one would block the boot loop
      // forever — leaving every core tool reporting "still starting up" for the life
      // of the session. `activate` is exactly where a plugin does network work, so
      // this is reachable rather than theoretical.
      await Promise.race([
        plugin.activate({ relay, self }),
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`activate did not finish within ${timeoutMs}ms`)),
            timeoutMs,
          );
          timer.unref?.();
        }),
      ]);
      if (isStopped()) break;
      log(`plugin activated: ${plugin.name}`);
    } catch (err) {
      if (isStopped()) break;
      const message = (err && err.message) || String(err);
      failures.set(plugin, message);
      log(`agent-relay: plugin "${plugin.name}" failed to activate: ${message}`, {
        level: "warning",
      });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  return failures;
}