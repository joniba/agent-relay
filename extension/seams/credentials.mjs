/**
 * Credentials seam — owns auth material a transport needs.
 *
 * Consumed by a {@link Transport} (never by the core directly), so all
 * provider-specific code (env, Azure Key Vault, OS keystore, …) stays out of the
 * core — the no-vendor-lock-in constraint. The local default needs none.
 *
 * Default: `credentials/none.mjs` (returns null).
 *
 * @typedef {object} CredentialProvider
 * @property {() => Promise<Credentials|null>} get
 *   Return credentials for the transport, or null when none are needed.
 *   A rejected error with `retryable === false` signals that startup should not
 *   retry acquisition.
 * @property {() => Promise<void|false>|void|false} [close]
 *   Optional idempotent cleanup hook invoked on teardown (possibly before `get()`
 *   or more than once) to cancel in-flight acquisition and release cached material.
 *   Void confirms cleanup. Return false or reject if retirement is uncertain;
 *   explicit recovery must not replace a provider in that state.
 */

/**
 * Opaque credential material. Shape is transport-defined (token, cert paths,
 * connection string, …) — the core treats it as a black box.
 * @typedef {unknown} Credentials
 */

export {}; // contract-only module (types via JSDoc)
