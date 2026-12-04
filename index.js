/**
 * Node half of the dsh-thinking-translation bundle — a byte-stable loader shim.
 *
 * Mounted by the loader row `thinking-translation` (see cordis.patch.yml) in the host plane
 * of the profile process. All real logic lives in
 * ./packages/thinking-translation-host/lib/index.js ("the impl").
 *
 * WHY A SHIM WITH A CONTENT-HASHED DYNAMIC IMPORT:
 *
 * Every in-process activation path — a market hot mount (uninstall → install),
 * a loader entry update, a disable → enable cycle — imports this package by the
 * same module URL, so Node's ESM cache keeps returning the FIRST module object
 * this process ever loaded. A version installed over a running dsh would
 * therefore keep executing the OLD code until a restart. The shim breaks that
 * cycle:
 *
 *   - This file MUST NEVER CHANGE across versions. A cached old shim is
 *     harmless because its only job is to load the CURRENT impl from disk.
 *     (Any change to this file itself needs a process restart to apply.)
 *   - apply() imports the impl through `?<sha256-of-file>` — identical content
 *     reuses the cached module, changed content (a new version on disk) gets a
 *     fresh URL and therefore fresh code, in-process.
 *
 * IMPORTANT — no `export default` here. The loader's `unwrapExports` collapses
 * `exports.default ?? exports`, so a default export would discard the module
 * namespace — and with it the named `inject` export — leaving the plugin
 * mounted with no dependencies: `apply()` would run immediately, before the
 * host services exist, and the plugin would silently no-op. With the namespace
 * preserved, cordis sees `{ apply, inject }` and waits for the injected
 * services, exactly like published bundles.
 */

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

/** Implementation module, resolved next to this (possibly cached) shim. */
const IMPL_URL = new URL('./packages/thinking-translation-host/lib/index.js', import.meta.url);

/**
 * Import the impl, cache-busted by its own content hash. Falls back to the
 * plain URL when the file cannot be read (the import will then surface the
 * real error, or reuse the cached module — the pre-shim behaviour).
 */
async function loadImpl() {
  let href = IMPL_URL.href;
  try {
    const bytes = await readFile(IMPL_URL);
    const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 16);
    href = `${IMPL_URL.href}?v=${hash}`;
  } catch {
    // Unreadable impl: fall back to the plain URL so the import itself can
    // surface the real error. (Import failures must NEVER be swallowed here —
    // a fallback to the cached module would silently run old code.)
  }
  return await import(/* @vite-ignore */ href);
}

/**
 * Only `webServer` is a hard dependency: the browser half reaches the host
 * through plugin-owned routes, and preferences live in a JSON file next to the
 * profile rather than in the settings document. `profileContext` is looked up
 * opportunistically (ctx.get) so a profile without it still mounts.
 */
export const inject = ['webServer'];

/**
 * Mount the host service. Runs only after the injected services are up.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 */
export async function apply(ctx) {
  // Anti-duplicate: thinkingTranslationHost is the service this plugin itself provides, so it
  // must not be declared in `inject`. ctx.get() is the safe, non-throwing
  // accessor (it does not trip cordis property guards).
  if (ctx.get('thinkingTranslationHost')) return;
  const mod = await loadImpl();
  // Re-check after the await: a concurrent apply may have mounted meanwhile.
  if (ctx.get('thinkingTranslationHost')) return;
  // NOTE: deliberately NOT returned. A returned fiber is a thenable whose
  // resolved value is the fiber object itself, which cordis's effect collector
  // rejects with "Invalid effect" at boot; returning undefined keeps the
  // battle-tested pre-shim behaviour.
  ctx.plugin(mod.ThinkingTranslationHost);
}
