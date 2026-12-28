/**
 * dsh-thinking-translation — host half.
 *
 * Provides the `thinkingTranslationHost` service:
 *   - translation backends (Bing edge / Google gtx / any compatible endpoint)
 *   - a small bounded cache keyed by provider + target + source text
 *   - HTTP routes under /api/thinking-translation/* used by the browser half
 *   - preference persistence in the profile home (thinking-translation.json)
 *
 * Deliberately self-contained: no dependency on any experimental DSH package,
 * so the bundle installs and runs on DSH 0.2.2-rc.5 through 0.3.x.
 *
 * Route admission is version-adaptive:
 *   - DSH 0.3.x hands an admitted Peer (third handler argument) to routes with
 *     `auth: 'required'`; only an owner principal is served.
 *   - DSH 0.2.x calls handlers with (req, res) only and dispatches
 *     `webServer.register` routes ahead of `/api` admission, so the plugin
 *     asks the `connection` service (`requestRejection`) for the Host's own
 *     Origin/Peer verdict. No verdict source means fail closed.
 */

import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';

// Robust Service base class fallback for a standalone test environment.
let ServiceClass;
try {
  const cordis = await import('@deepseek-ai/cordis');
  ServiceClass = cordis.Service;
} catch {
  ServiceClass = class Service {
    static init = Symbol.for('cordis.init');
    constructor(ctx, name) {
      this.ctx = ctx;
      this.name = name;
    }
  };
}

/**
 * The post-construction hook cordis invokes on a class plugin instance.
 * `Service.init` is exactly `Symbol.for('cordis.init')`, so this stays correct
 * whether or not the real cordis Service class could be imported.
 */
const SERVICE_INIT = ServiceClass.init ?? Symbol.for('cordis.init');

/* ------------------------------------------------------------------ */
/*  Constants                                                          */
/* ------------------------------------------------------------------ */

const ROUTE_PREFIX = '/api/thinking-translation';
const PLUGIN_HEADER = 'x-dsh-plugin';
const PLUGIN_HEADER_VALUE = 'thinking-translation';

/** Default shape written to thinking-translation.json and returned by GET /prefs. */
const DEFAULT_PREFERENCES = Object.freeze({
  provider: 'bing',
  targetLanguage: 'zh-Hans',
  /** Translate expanded reasoning automatically; false = button only. */
  autoTranslate: true,
  /** Show the translated text instead of the original on first paint. */
  showTranslatedByDefault: true,
  /** Per-request UTF-16 budget shared with the browser fragmenter. */
  maxTextChars: 4000,
});

const PROVIDERS = Object.freeze([
  {
    id: 'bing',
    label: 'Bing (edge.microsoft.com)',
    endpoint: 'https://edge.microsoft.com/translate/translatetext',
    note: 'No key. Free public endpoint; quality is decent for prose.',
  },
  {
    id: 'google',
    label: 'Google (translate.googleapis.com)',
    endpoint: 'https://translate.googleapis.com/translate_a/single',
    note: 'No key. The gtx endpoint many tools use.',
  },
]);

/** Language codes the shipped providers accept, normalised per provider. */
const LANGUAGE_ALIASES = Object.freeze({
  'zh': 'zh-Hans', 'zh-cn': 'zh-Hans', 'zh-sg': 'zh-Hans', 'zh-hans': 'zh-Hans',
  'zh-tw': 'zh-Hant', 'zh-hk': 'zh-Hant', 'zh-mo': 'zh-Hant', 'zh-hant': 'zh-Hant',
});

const MAX_CACHE_ENTRIES = 4000;
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_RESPONSE_BYTES = 1_048_576;

/* ------------------------------------------------------------------ */
/*  Helpers                                                            */
/* ------------------------------------------------------------------ */

/** Absolute path of the per-profile preferences file. */
function preferencesPath(ctx) {
  let home;
  try {
    home = ctx.get('profileContext')?.home;
  } catch {
    home = undefined;
  }
  if (typeof home !== 'string' || home === '') {
    home = process.env.DSH_HOME ?? join(homedir(), '.dsh');
  }
  return join(home, 'thinking-translation.json');
}

/** Normalise an operator-entered language code into the provider form. */
function normalizeLanguage(value, providerId) {
  if (typeof value !== 'string') return 'zh-Hans';
  const raw = value.trim();
  if (raw === '' || raw.toLowerCase() === 'auto') return 'zh-Hans';
  const canonical = LANGUAGE_ALIASES[raw.toLowerCase()] ?? raw;
  if (providerId === 'google') {
    if (canonical === 'zh-Hans') return 'zh-CN';
    if (canonical === 'zh-Hant') return 'zh-TW';
  }
  return canonical;
}

/** One in-flight request guarded by a timeout and a response-size cap. */
async function postLimited(url, init, signal) {
  const controller = new AbortController();
  const timer = setTimeout(() => { controller.abort(); }, REQUEST_TIMEOUT_MS);
  const forward = () => { controller.abort(); };
  signal?.addEventListener('abort', forward, { once: true });
  try {
    const response = await fetch(url, {
      ...init,
      redirect: 'error',
      credentials: 'omit',
      signal: controller.signal,
    });
    if (!response.ok) {
      throw Object.assign(new Error(`upstream responded ${String(response.status)}`), { statusCode: 502, code: 'UPSTREAM_HTTP' });
    }
    const text = await response.text();
    if (text.length > MAX_RESPONSE_BYTES) {
      throw Object.assign(new Error('upstream response too large'), { statusCode: 502, code: 'UPSTREAM_TOO_LARGE' });
    }
    return text;
  } catch (error) {
    if (error?.name === 'AbortError') {
      throw Object.assign(new Error('translation request timed out'), { statusCode: 504, code: 'UPSTREAM_TIMEOUT' });
    }
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', forward);
  }
}

/** Bing edge translate: request body is a JSON array of source strings. */
async function translateBing(text, targetLanguage, signal) {
  const url = `${PROVIDERS[0].endpoint}?to=${encodeURIComponent(targetLanguage)}&isEnterpriseClient=false`;
  const body = await postLimited(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify([text]),
  }, signal);
  let payload;
  try {
    payload = JSON.parse(body);
  } catch {
    throw Object.assign(new Error('upstream returned non-JSON'), { statusCode: 502, code: 'UPSTREAM_INVALID' });
  }
  // The edge endpoint answers a BARE ARRAY (`[{ translations: [...] }]`), one
  // item per submitted string; tolerate the single-object shape too, since
  // proxies in front of the endpoint re-wrap it.
  const entry = Array.isArray(payload) ? payload[0] : payload;
  const translated = entry?.translations?.[0]?.text;
  if (typeof translated !== 'string') {
    throw Object.assign(new Error('upstream response carried no translation'), { statusCode: 502, code: 'UPSTREAM_INVALID' });
  }
  return translated;
}

/** Google gtx translate: form body, response is a nested array of segments. */
async function translateGoogle(text, targetLanguage, signal) {
  const params = new URLSearchParams({
    client: 'gtx',
    sl: 'auto',
    tl: targetLanguage,
    dt: 't',
    q: text,
  });
  const body = await postLimited(PROVIDERS[1].endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded;charset=utf-8' },
    body: params.toString(),
  }, signal);
  let payload;
  try {
    payload = JSON.parse(body);
  } catch {
    throw Object.assign(new Error('upstream returned non-JSON'), { statusCode: 502, code: 'UPSTREAM_INVALID' });
  }
  if (!Array.isArray(payload?.[0])) {
    throw Object.assign(new Error('upstream response carried no translation'), { statusCode: 502, code: 'UPSTREAM_INVALID' });
  }
  const translated = payload[0]
    .map((segment) => (Array.isArray(segment) && typeof segment[0] === 'string' ? segment[0] : ''))
    .join('');
  if (translated === '') {
    throw Object.assign(new Error('upstream response carried no translation'), { statusCode: 502, code: 'UPSTREAM_INVALID' });
  }
  return translated;
}

const BACKENDS = { bing: translateBing, google: translateGoogle };

/** Build one HTTP error carrying a machine code and a status. */
function httpError(statusCode, code, message) {
  return Object.assign(new Error(message), { statusCode, code });
}

/** Write one JSON response with no caching. */
function sendJson(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

/**
 * Host admission verdict for one route request, or undefined when admitted.
 *
 * - DSH 0.3.x: WebServer.authorize admits the route (`auth: 'required'`) and
 *   passes the Peer; only the owner principal may use these routes.
 * - DSH 0.2.x: `webServer.register` handlers are dispatched before the Host's
 *   `/api` authorization middleware, so ask `connection.requestRejection`
 *   (the same fence the Host applies to its own routes). No fence, no service.
 */
function hostAdmissionError(ctx, req, peer) {
  if (peer !== undefined) {
    return peer.principal?.kind === 'owner' ? undefined : httpError(403, 'OWNER_REQUIRED', 'owner access required');
  }
  let connection;
  try {
    connection = ctx.get('connection');
  } catch {
    connection = undefined;
  }
  if (connection !== undefined && typeof connection.requestRejection === 'function') {
    const rejection = connection.requestRejection(req);
    if (rejection === undefined) return undefined;
    const statusCode = typeof rejection === 'number' ? rejection : 403;
    return httpError(statusCode, 'HOST_REJECTED', `connection policy rejected the request (${String(statusCode)})`);
  }
  return httpError(503, 'HOST_ADMISSION_UNAVAILABLE', 'this Host cannot authenticate requests to the translator routes');
}

/**
 * Reject a request whose declared origin is not this server.
 *
 * Defense in depth on top of `hostAdmissionError`: a same-origin `fetch` from
 * the Harness page always carries `Origin`; a cross-site page can only lie
 * about it through a browser bug, because the comparison is against the
 * `Host` header the browser itself sets.
 */
export function assertSameOrigin(req) {
  const declared = req.headers.origin ?? req.headers.referer;
  if (typeof declared !== 'string' || declared === '') return;
  let authority;
  try {
    authority = new URL(declared).host;
  } catch {
    throw httpError(403, 'ORIGIN_REJECTED', 'request origin is not a valid URL');
  }
  const host = req.headers.host;
  if (typeof host === 'string' && host !== '' && authority !== host) {
    throw httpError(403, 'ORIGIN_REJECTED', `request origin ${JSON.stringify(authority)} does not match ${JSON.stringify(host)}`);
  }
}

/** Collect and parse a JSON object body, refusing anything else. */
async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_RESPONSE_BYTES) throw httpError(413, 'BODY_TOO_LARGE', 'request body is too large');
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (text.trim() === '') return {};
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw httpError(400, 'INVALID_BODY', 'request body is not valid JSON');
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    throw httpError(400, 'INVALID_BODY', 'request body must be a JSON object');
  }
  return data;
}

/* ------------------------------------------------------------------ */
/*  Host service                                                       */
/* ------------------------------------------------------------------ */

/**
 * Host service mounted by the `thinking-translation` loader row.
 *
 * Owns the translation cache, the preference document and every HTTP route
 * the browser half talks to. Routes are rebuilt on each mount, so a hot
 * reinstall picks up changed handlers without a process restart.
 */
export class ThinkingTranslationHost extends ServiceClass {
  constructor(ctx) {
    super(ctx, 'thinkingTranslationHost');
    /** @type {Map<string, string>} provider\u0000target\u0000text -> translation */
    this.cache = new Map();
    /** @type {typeof DEFAULT_PREFERENCES} */
    this.preferences = { ...DEFAULT_PREFERENCES };
    this.loaded = false;
    this.loading = undefined;
    /** @type {Set<() => void>} */
    this.disposers = new Set();
  }

  /**
   * Lifecycle hook cordis calls right after construction (the same
   * `Symbol.for('cordis.init')` the base `Service` class exposes as
   * `Service.init`). Routes must be registered here, not in the constructor:
   * the constructor only registers the service name, while this hook runs with
   * the owning fiber already ACTIVE, so `webServer.register` is legal and the
   * returned disposers get wired to fiber teardown.
   */
  [SERVICE_INIT]() {
    this.ensureLoaded().catch(() => {
      // A broken document keeps the defaults; never fail the mount for it.
    });
    this.mountRoutes();
    if (typeof this.ctx.effect === 'function') {
      this.ctx.effect(
        () => () => { this.unmountRoutes(); },
        'dsh-thinking-translation: /api/thinking-translation/* routes',
      );
    }
  }

  /** Read the preference document once; a missing or broken file keeps defaults. */
  async ensureLoaded() {
    if (this.loaded) return;
    if (this.loading === undefined) {
      this.loading = (async () => {
        try {
          const raw = await readFile(preferencesPath(this.ctx), 'utf8');
          const parsed = JSON.parse(raw);
          if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
            this.preferences = { ...DEFAULT_PREFERENCES, ...sanitizePreferences(parsed) };
          }
        } catch {
          // Missing file on first run, or a document written by a newer version.
        } finally {
          this.loaded = true;
          this.loading = undefined;
        }
      })();
    }
    await this.loading;
  }

  /** Persist the current preferences atomically. */
  async savePreferences() {
    const path = preferencesPath(this.ctx);
    const temporary = `${path}.tmp-${String(process.pid)}`;
    try {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(temporary, `${JSON.stringify(this.preferences, null, 2)}\n`, 'utf8');
      await rename(temporary, path);
    } catch (error) {
      this.ctx.logger?.warn?.('thinking-translation: could not persist preferences: %s', String(error));
    }
  }

  /** Return the translation for one fragment, serving a fresh cache hit directly. */
  async translate({ text, provider, targetLanguage, signal }) {
    await this.ensureLoaded();
    if (typeof text !== 'string' || text.trim() === '') {
      throw httpError(400, 'EMPTY_TEXT', 'text must be a non-empty string');
    }
    const limit = this.preferences.maxTextChars;
    if (text.length > limit) {
      throw httpError(413, 'TEXT_LIMIT', `text exceeds the ${String(limit)} character budget`);
    }
    const selectedProvider = BACKENDS[provider] === undefined ? this.preferences.provider : provider;
    const backend = BACKENDS[selectedProvider];
    if (backend === undefined) {
      throw httpError(400, 'UNKNOWN_PROVIDER', `provider ${JSON.stringify(selectedProvider)} is not supported`);
    }
    const target = normalizeLanguage(
      typeof targetLanguage === 'string' && targetLanguage !== 'auto' ? targetLanguage : this.preferences.targetLanguage,
      selectedProvider,
    );
    const key = `${selectedProvider}\u0000${target}\u0000${text}`;
    const hit = this.cache.get(key);
    if (hit !== undefined) return { text: hit, provider: selectedProvider, targetLanguage: target, cached: true };
    const translated = await backend(text, target, signal);
    this.remember(key, translated);
    return { text: translated, provider: selectedProvider, targetLanguage: target, cached: false };
  }

  /** Insert one cache entry, evicting the oldest half when the bound is hit. */
  remember(key, value) {
    if (this.cache.size >= MAX_CACHE_ENTRIES) {
      const drop = Math.ceil(MAX_CACHE_ENTRIES / 2);
      let dropped = 0;
      for (const oldest of this.cache.keys()) {
        this.cache.delete(oldest);
        if (++dropped >= drop) break;
      }
    }
    this.cache.set(key, value);
  }

  /** Register one route and remember its disposer for teardown. */
  route(webServer, route) {
    const dispose = webServer.register(route);
    this.disposers.add(dispose);
  }

  /** Mount every HTTP route the browser half needs. */
  mountRoutes() {
    let webServer;
    try {
      webServer = this.ctx.get('webServer');
    } catch {
      webServer = undefined;
    }
    if (webServer === undefined || typeof webServer.register !== 'function') {
      this.ctx.logger?.warn?.('thinking-translation: no webServer service; the browser half cannot reach the translator');
      return;
    }

    const guard = (handler) => async (req, res, peer) => {
      try {
        // Host admission first: 0.3.x Peer (owner only) or 0.2.x connection
        // fence. Then this plugin's own origin and CSRF-header checks.
        const denied = hostAdmissionError(this.ctx, req, peer);
        if (denied !== undefined) throw denied;
        assertSameOrigin(req);
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          if (req.headers[PLUGIN_HEADER] !== PLUGIN_HEADER_VALUE) {
            throw httpError(403, 'CSRF_HEADER_REQUIRED', `missing ${PLUGIN_HEADER} header`);
          }
        }
        const url = new URL(req.url ?? '/', 'http://localhost');
        await handler(req, res, url);
      } catch (error) {
        const statusCode = typeof error?.statusCode === 'number' ? error.statusCode : 500;
        const code = typeof error?.code === 'string' ? error.code : 'INTERNAL';
        if (statusCode >= 500) this.ctx.logger?.warn?.('thinking-translation: %s', String(error?.stack ?? error));
        sendJson(res, statusCode, { ok: false, error: { code, message: String(error?.message ?? error) } });
      }
    };

    this.route(webServer, {
      kind: 'exact',
      path: `${ROUTE_PREFIX}/health`,
      auth: 'required',
      handler: guard(async (_req, res) => {
        await this.ensureLoaded();
        sendJson(res, 200, { ok: true, data: { version: 1, providers: PROVIDERS.map((p) => p.id) } });
      }),
    });

    this.route(webServer, {
      kind: 'exact',
      path: `${ROUTE_PREFIX}/prefs`,
      auth: 'required',
      handler: guard(async (req, res) => {
        await this.ensureLoaded();
        if (req.method === 'POST') {
          const body = await readJsonBody(req);
          this.preferences = { ...this.preferences, ...sanitizePreferences(body) };
          await this.savePreferences();
        }
        sendJson(res, 200, {
          ok: true,
          data: { ...this.preferences, providers: PROVIDERS },
        });
      }),
    });

    this.route(webServer, {
      kind: 'exact',
      path: `${ROUTE_PREFIX}/translate`,
      auth: 'required',
      handler: guard(async (req, res) => {
        if (req.method !== 'POST') throw httpError(405, 'METHOD_NOT_ALLOWED', 'use POST');
        const body = await readJsonBody(req);
        const controller = new AbortController();
        res.on('close', () => { controller.abort(); });
        const result = await this.translate({
          text: body.text,
          provider: typeof body.provider === 'string' ? body.provider : undefined,
          targetLanguage: typeof body.targetLanguage === 'string' ? body.targetLanguage : undefined,
          signal: controller.signal,
        });
        sendJson(res, 200, { ok: true, data: result });
      }),
    });
  }

  /** Drop every route this mount registered. */
  unmountRoutes() {
    for (const dispose of this.disposers) {
      try {
        dispose();
      } catch {
        // A duplicated path already gone is not an error worth surfacing.
      }
    }
    this.disposers.clear();
  }
}

/** Keep only recognised preference fields with valid values. */
function sanitizePreferences(input) {
  const out = {};
  if (typeof input.provider === 'string' && BACKENDS[input.provider] !== undefined) out.provider = input.provider;
  if (typeof input.targetLanguage === 'string' && input.targetLanguage.trim() !== '') out.targetLanguage = input.targetLanguage.trim();
  if (typeof input.autoTranslate === 'boolean') out.autoTranslate = input.autoTranslate;
  if (typeof input.showTranslatedByDefault === 'boolean') out.showTranslatedByDefault = input.showTranslatedByDefault;
  if (typeof input.maxTextChars === 'number' && Number.isFinite(input.maxTextChars)) {
    out.maxTextChars = Math.min(8000, Math.max(200, Math.floor(input.maxTextChars)));
  }
  return out;
}

export default ThinkingTranslationHost;
