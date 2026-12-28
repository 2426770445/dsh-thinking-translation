# dsh-thinking-translation — Thinking Translator for DeepSeek Harness

Read the model's **thinking** in your own language. `dsh-thinking-translation` translates the
expanded reasoning of every reply **in place**, keeps the original one click
away, and works while the reasoning is still streaming.

> 中文说明见 [README.zh.md](./README.zh.md)。

```
Thinking ▸ The user wants a SQL migration that keeps the old index usable …
         ↓
思考     ▸ 用户想要一个 SQL 迁移，并且要保证旧索引仍然可用 …
```

## What it does

- **In-place translation** of the expanded reasoning body — no side panel, no
  copy-paste, no second window.
- **Streaming-aware**: reasoning is split into paragraphs; a paragraph is only
  translated once it is complete, so a half-emitted sentence is never sent and
  the visible tail always stays readable.
- **Original always available**: one button pins the raw text; a second click
  returns to the translation. The untranslated text is never discarded.
- **Two free backends**: Bing (edge.microsoft.com) and Google
  (translate.googleapis.com). No API key, no account, no proxy required.
- **Cached per paragraph** in the browser: re-rendering, scrolling, or
  collapsing/expanding the row does not re-request the same text.
- **Any target language** — `zh-Hans`, `zh-Hant`, `ja`, `en`, `ko`, … The default
  is Simplified Chinese.
- **Does not touch the model.** The request, the reply and the session log are
  byte-identical with or without this plugin; only the rendering changes.

## Install

```bash
# from the release tarball (works today)
dsh plugin --profile web add \
  https://github.com/2426770445/dsh-thinking-translation/releases/download/v1.2.0/dsh-thinking-translation-1.2.0.tgz

# from a git checkout
dsh plugin --profile web add github:2426770445/dsh-thinking-translation

# from npm (once the package is published)
dsh plugin --profile web add dsh-thinking-translation
```

`dsh plugin add` installs the package and appends it to `dsh.profile.bundles`
automatically, because this manifest declares `dsh.bundle.patch`. Restart the
Harness afterwards.

Prefer the GUI? `dshmarket` installs it from the plugin market the same way —
search **Thinking Translator** or **思考翻译**.

## Settings

**Settings → Thinking translation**:

| Field | Default | Notes |
| --- | --- | --- |
| Translation provider | `bing` | `bing` or `google`; no key required |
| Target language | `zh-Hans` | `zh-Hant`, `ja`, `en`, … any BCP-47 tag |
| Characters per request | `4000` | 200–8000; longer paragraphs are chunked |
| Translate automatically as reasoning streams | on | off = manual only |
| Show the translation first | on | off = original first, translation on demand |

Preferences live in `<dsh home>/thinking-translation.json` — one small JSON file, safe to
delete, safe to copy between machines.

## Endpoints

The host half serves three routes under the Harness origin, protected by the
DSH host admission gate, the session cookie and a CSRF header:

| Route | Method | Purpose |
| --- | --- | --- |
| `/api/thinking-translation/health` | GET | `{ ok, data: { version, providers } }` |
| `/api/thinking-translation/prefs` | GET / POST | read or merge-write the preference document |
| `/api/thinking-translation/translate` | POST | `{ text, provider?, targetLanguage? }` → `{ text, provider, targetLanguage, cached }` |

Host admission is version-adaptive:

- **DSH 0.3.x** — every route registers `auth: 'required'`, so the Host's
  WebServer authenticates the request first and passes the admitted Peer. The
  handler serves only `peer.principal.kind === 'owner'`; any other principal
  gets `403 OWNER_REQUIRED`, and an unauthenticated browser gets the Host's own
  `401` / `403` / `503` before the handler runs.
- **DSH 0.2.x** — `webServer.register` routes are dispatched before the Host's
  `/api` gate, so the plugin calls the Host's `connection.requestRejection(req)`
  (the same Origin/Peer fence the Host uses) and answers its `401` / `403` as
  `HOST_REJECTED`. If neither a verdict source nor a Peer exists, the route
  fails closed with `503 HOST_ADMISSION_UNAVAILABLE`.

On top of that, non-`GET` requests must send `x-dsh-plugin: thinking-translation`,
and every request whose `Origin` / `Referer` disagrees with the `Host` it arrived
on is refused.
Responses are always `{ ok: true, data }` or
`{ ok: false, error: { code, message } }`; error codes are `EMPTY_TEXT`,
`TEXT_LIMIT`, `UNKNOWN_PROVIDER`, `CSRF_HEADER_REQUIRED`, `ORIGIN_REJECTED`,
`HOST_REJECTED`, `OWNER_REQUIRED`, `HOST_ADMISSION_UNAVAILABLE`,
`UPSTREAM_TIMEOUT`, `UPSTREAM_TOO_LARGE`, `UPSTREAM_INVALID`.

## Compatibility

- Requires DSH `>= 0.2.2-rc.5 < 0.4.0-0`, Node `>= 20`, profiles `web` and `desktop`.
  Verified against DSH `0.2.2-rc.5` and `0.3.0-rc.4`.
- Registers into `conversation.chat.reasoning.body` with a **lower priority than
  the shipped renderer**, so it replaces that body without touching any other
  slot. Uninstall and the shipped renderer comes back.
- Coexists with the official `@deepseek-ai/dsh-experimental-cot-translation`
  bundle only if you disable one of them: both want the same reasoning body.
  This plugin does not depend on it, does not import it, and does not need it.
- No build step: `index.js`, `client.js` and `packages/thinking-translation-host/lib/` ship as
  plain ESM.

## Uninstall

```bash
dsh plugin --profile web remove dsh-thinking-translation
```

The reasoning body falls back to the shipped renderer immediately; the
preference file can be deleted or left in place.

## Privacy

Reasoning text is sent to the chosen public translation endpoint and nowhere
else. Nothing is written back into the session, no telemetry is collected, and
the plugin stores no text on disk — only your preferences.

## License

MIT
