/**
 * dsh-thinking-translation — browser half.
 *
 * Hand-written `__ModuleLoader__` package shell (same shape as every other DSH
 * client plugin): executing this file only REGISTERS a factory; every side
 * effect — style injection included — lives inside `factory(require)` and runs
 * at materialization.
 *
 * What it does:
 *   - replaces the expanded reasoning body with a translator-aware renderer
 *     (`conversation.chat.reasoning.body`, priority 10 < the shipped 100);
 *   - fragments reasoning exactly like the shipped DSH translator
 *     (0.2.2 and 0.3.x: `{ text, suffix, complete }`, original whitespace kept
 *     byte for byte) and translates fragment by fragment through the Host
 *     half's `POST /api/thinking-translation/translate`, keeping the
 *     untranslated tail intact while the model is still streaming;
 *   - owns one lifetime AbortController per body, caches by fragment text,
 *     and stops on failure until the operator presses Retry;
 *   - always keeps the original one click away;
 *   - adds a `thinking-translation` settings section that writes the preference document.
 *
 * NOTE: deliberately NOT using the slot registry's `locale` option — a missing
 * locale service must never leave this fiber INACTIVE. Dictionaries are
 * registered through `ctx.get('locale')` when present and fall back to a
 * built-in table otherwise.
 */
window.__ModuleLoader__.load({
  id: 'dsh-thinking-translation',
  factory: (require) => {
    'use strict';
    const module = { exports: {} };
    const exports = module.exports;

    const React = require('react');
    const { useState, useEffect, useMemo, useRef, useCallback } = React;
    const h = React.createElement;

    /* ---------------------------------------------------------------- */
    /*  Constants                                                        */
    /* ---------------------------------------------------------------- */

    const API = '/api/thinking-translation';
    const NS = 'thinking-translation';
    const PLUGIN_HEADER = 'x-dsh-plugin';
    const PLUGIN_HEADER_VALUE = 'thinking-translation';
    const SLOT_BODY = 'conversation.chat.reasoning.body';
    const SLOT_CONTENT = 'conversation.chat.reasoning.content';
    const SLOT_SETTINGS = 'settings.section';

    /** Shipped body occupies priority 100; anything smaller replaces it. */
    const BODY_PRIORITY = 10;
    const SETTINGS_ORDER = 35;

    const FALLBACK_LIMIT = 4000;
    const FALLBACK_PREFERENCES = Object.freeze({
      provider: 'bing',
      targetLanguage: 'zh-Hans',
      autoTranslate: true,
      showTranslatedByDefault: true,
      maxTextChars: FALLBACK_LIMIT,
    });

    const MESSAGES = {
      en: {
        title: 'Thinking translation',
        description:
          'Translates the expanded reasoning of every reply. The original stays one click away.',
        provider: 'Translation provider',
        target: 'Target language',
        auto: 'Translate automatically as reasoning streams',
        preferTranslated: 'Show the translation first',
        limit: 'Characters per request',
        save: 'Save',
        saving: 'Saving…',
        saved: 'Saved',
        failed: 'Save failed',
        showOriginal: 'Show original',
        showTranslated: 'Show translation',
        translating: 'Translating…',
        retry: 'Retry',
        translationFailed: 'Translation failed',
      },
      zh: {
        title: '思考翻译',
        description: '把每条回复的思考过程翻译成中文；原文随时一键可看。',
        provider: '翻译通道',
        target: '目标语言',
        auto: '思考流式输出时自动翻译',
        preferTranslated: '默认显示译文',
        limit: '单次请求字符上限',
        save: '保存',
        saving: '保存中…',
        saved: '已保存',
        failed: '保存失败',
        showOriginal: '查看原文',
        showTranslated: '查看译文',
        translating: '翻译中…',
        retry: '重试',
        translationFailed: '翻译失败',
      },
    };

    /* ---------------------------------------------------------------- */
    /*  Locale                                                           */
    /* ---------------------------------------------------------------- */

    let boundTranslate;

    function builtinLocale() {
      const raw =
        (typeof navigator !== 'undefined' && (navigator.language || navigator.languages?.[0])) || '';
      return raw.toLowerCase().startsWith('zh') ? 'zh' : 'en';
    }

    function makeTranslator() {
      return (key) => {
        const table = MESSAGES[builtinLocale()] ?? MESSAGES.en;
        return table[key] ?? MESSAGES.en[key] ?? key;
      };
    }

    let t = makeTranslator();

    function attachLocale(ctx) {
      let service;
      try {
        service = typeof ctx?.get === 'function' ? ctx.get('locale') : undefined;
      } catch {
        service = undefined;
      }
      if (!service || typeof service.register !== 'function') return;
      try {
        const dispose = service.register(NS, MESSAGES);
        ctx.effect?.(() => dispose, 'thinking-translation: locale dictionaries');
      } catch {
        // A twin instance may already own the namespace; `bind` still resolves
        // the same dictionaries, so fall through and probe below.
      }
      if (typeof service.bind !== 'function') return;
      try {
        const bound = service.bind(NS);
        // Trust the service only once OUR keys resolve through it: it returns
        // the raw key when the namespace carries no dictionary.
        if (bound('title') !== 'title') {
          boundTranslate = bound;
          t = bound;
        }
      } catch {
        // Keep the built-in table.
      }
    }

    /* ---------------------------------------------------------------- */
    /*  Host calls                                                       */
    /* ---------------------------------------------------------------- */

    async function callHost(path, init, signal) {
      const response = await fetch(`${API}${path}`, {
        ...init,
        signal,
        credentials: 'same-origin',
        headers: {
          'content-type': 'application/json',
          [PLUGIN_HEADER]: PLUGIN_HEADER_VALUE,
          ...(init?.headers ?? {}),
        },
      });
      let body;
      try {
        body = await response.json();
      } catch {
        throw new Error(`thinking-translation: ${path} returned non-JSON (${String(response.status)})`);
      }
      if (!response.ok || body?.ok !== true) {
        const message = body?.error?.message ?? `request failed (${String(response.status)})`;
        const error = new Error(message);
        error.code = body?.error?.code;
        throw error;
      }
      return body.data;
    }

    let preferencesPromise;

    /** Read the Host preference document once per page; shared by every body. */
    function readPreferences() {
      if (preferencesPromise === undefined) {
        preferencesPromise = callHost('/prefs', { method: 'GET' }).catch((error) => {
          preferencesPromise = undefined;
          throw error;
        });
      }
      return preferencesPromise;
    }

    const preferenceListeners = new Set();

    /** Subscribe a mounted body to preference changes; returns the unsubscriber. */
    function subscribePreferences(listener) {
      preferenceListeners.add(listener);
      return () => {
        preferenceListeners.delete(listener);
      };
    }

    /**
     * Drop the memoized document so the next reader sees a settings change,
     * and wake every already-mounted body so it re-reads and rebuilds.
     */
    function invalidatePreferences() {
      preferencesPromise = undefined;
      for (const listener of [...preferenceListeners]) {
        try {
          listener();
        } catch {
          // One broken subscriber must not block the save acknowledgement.
        }
      }
    }

    /* ---------------------------------------------------------------- */
    /*  Fragmentation                                                    */
    /* ---------------------------------------------------------------- */

    /**
     * Split reasoning into translatable fragments (DSH 0.2.2 / 0.3.x contract).
     *
     * Same algorithm as the shipped `@deepseek-ai/dsh-experimental-client-ui-cot-translation`
     * `reasoningFragments` (identical in 0.2.2 and 0.3.0): every fragment carries the trailing `suffix`
     * (paragraph separator or the whitespace swallowed by a size cut) that the
     * renderer re-appends verbatim, so translated output keeps the original
     * layout byte for byte. A paragraph longer than the per-request budget is
     * cut at a space, never inside a surrogate pair; the still-streaming tail
     * is marked incomplete so it is shown untranslated and never sent.
     *
     * @param text - full reasoning text as the row received it.
     * @param running - whether the model is still emitting.
     * @param maxChars - per-request character budget.
     * @returns ordered fragments: `{ text, suffix, complete }`.
     */
    function reasoningFragments(text, running, maxChars) {
      const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : FALLBACK_LIMIT;
      const fragments = [];
      const separator = /\r?\n(?:[\t ]*\r?\n)+/g;
      let start = 0;
      for (;;) {
        const match = separator.exec(text);
        let remaining = text.slice(start, match?.index ?? text.length);
        while (remaining.length > limit) {
          let cut = limit;
          const code = remaining.charCodeAt(cut - 1);
          if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
          if (cut <= 0) cut = limit;
          const whitespace = remaining.slice(0, cut).search(/\s+\S*$/);
          if (whitespace > 0) cut = whitespace;
          const source = remaining.slice(0, cut);
          remaining = remaining.slice(cut);
          const suffix = remaining.match(/^\s+/)?.[0] ?? '';
          remaining = remaining.slice(suffix.length);
          fragments.push({ text: source, suffix, complete: true });
        }
        fragments.push({ text: remaining, suffix: match?.[0] ?? '', complete: match !== null || !running });
        if (match === null) return fragments;
        start = match.index + match[0].length;
      }
    }

    /* ---------------------------------------------------------------- */
    /*  Translation driver                                               */
    /* ---------------------------------------------------------------- */

    /**
     * Serial translation of one reasoning body (same lifecycle as the shipped
     * translator in DSH 0.2.2 and 0.3.x).
     *
     * One AbortController lives for the whole body and is aborted on dispose.
     * `update` recomputes fragments, emits, and starts a drain if none is
     * running. A failed request sets `failed` and parks the driver; streaming
     * updates keep showing the original and do not silently retry until the
     * operator calls `retry`. A drain keeps fetching whatever complete
     * fragment is still uncached after each response, so newly arrived
     * paragraphs join the same run without a second queue.
     */
    class ReasoningTranslation {
      constructor(options) {
        this.provider = options.provider;
        this.targetLanguage = options.targetLanguage;
        this.maxTextChars = options.maxTextChars;
        this.publish = options.publish;
        this.cache = new Map();
        this.controller = new AbortController();
        this.fragments = [];
        this.failed = false;
        this.pending = false;
      }

      /** Feed a new snapshot of the reasoning text. */
      update(text, running) {
        this.fragments = reasoningFragments(text, running, this.maxTextChars);
        this.emit();
        void this.run();
      }

      /** Retry after a failed request, clearing only the failure flag. */
      retry() {
        this.failed = false;
        void this.run();
      }

      dispose() {
        this.controller.abort();
      }

      isDisposed() {
        return this.controller.signal.aborted;
      }

      emit() {
        if (this.isDisposed()) return;
        const text = this.fragments
          .map((fragment) => {
            const content = fragment.complete
              ? this.cache.get(fragment.text) ?? fragment.text
              : fragment.text;
            return content + fragment.suffix;
          })
          .join('');
        this.publish({
          text,
          pending: this.pending,
          failed: this.failed,
          translated: this.fragments.some((fragment) => fragment.complete && this.cache.has(fragment.text)),
        });
      }

      /** Next translatable fragment under the current snapshot. */
      nextFragment() {
        return this.fragments.find(
          (fragment) => fragment.complete && fragment.text.trim() !== '' && !this.cache.has(fragment.text),
        );
      }

      async run() {
        if (this.pending || this.failed || this.isDisposed()) return;
        let fragment = this.nextFragment();
        if (fragment === undefined) return;
        this.pending = true;
        this.emit();
        try {
          while (fragment !== undefined) {
            const data = await callHost(
              '/translate',
              {
                method: 'POST',
                body: JSON.stringify({
                  text: fragment.text,
                  provider: this.provider,
                  targetLanguage: this.targetLanguage,
                }),
              },
              this.controller.signal,
            );
            if (this.isDisposed()) return;
            const translated = typeof data?.text === 'string' && data.text !== '' ? data.text : fragment.text;
            this.cache.set(fragment.text, translated);
            this.emit();
            fragment = this.nextFragment();
          }
        } catch {
          if (!this.isDisposed()) this.failed = true;
        } finally {
          this.pending = false;
          this.emit();
        }
      }
    }

    /* ---------------------------------------------------------------- */
    /*  Reasoning body                                                   */
    /* ---------------------------------------------------------------- */

    /** Map the browser UI language onto a provider-friendly target code. */
    function resolveAutoLanguage() {
      const raw = (typeof navigator !== 'undefined' && navigator.language) || 'zh-Hans';
      const lower = raw.toLowerCase();
      if (lower.startsWith('zh-tw') || lower.startsWith('zh-hk') || lower.startsWith('zh-mo') || lower.startsWith('zh-hant')) {
        return 'zh-Hant';
      }
      if (lower.startsWith('zh')) return 'zh-Hans';
      return raw.split('-')[0];
    }

    /** Render the reasoning markdown through the Chat-owned Content Factory. */
    function renderContent(props, text, running) {
      if (typeof props.renderFactorySlot === 'function') {
        return props.renderFactorySlot(SLOT_CONTENT, { text, running });
      }
      return h('div', { className: 'cz-plain' }, text);
    }

    function ThinkingTranslationBody(props) {
      const { text, running } = props;
      const [preferences, setPreferences] = useState(undefined);
      const [state, setState] = useState({ text: text ?? '', pending: false, failed: false, translated: false });
      /** `undefined` = follow the preference; a click pins one view for this body. */
      const [pinnedOriginal, setPinnedOriginal] = useState(undefined);
      const driver = useRef(undefined);

      useEffect(() => {
        let alive = true;
        const load = () => {
          readPreferences()
            .then((value) => {
              if (alive) setPreferences(value);
            })
            .catch(() => {
              if (alive) setPreferences(FALLBACK_PREFERENCES);
            });
        };
        load();
        const release = subscribePreferences(load);
        return () => {
          alive = false;
          release();
        };
      }, []);

      const enabled = preferences?.autoTranslate !== false;
      const provider = preferences?.provider ?? 'bing';
      const preferredLanguage = preferences?.targetLanguage ?? 'zh-Hans';
      const targetLanguage = preferredLanguage === 'auto' ? resolveAutoLanguage() : preferredLanguage;
      const maxTextChars = preferences?.maxTextChars ?? FALLBACK_LIMIT;

      useEffect(() => {
        if (!enabled) {
          driver.current?.dispose();
          driver.current = undefined;
          setState({ text: text ?? '', pending: false, failed: false, translated: false });
          return undefined;
        }
        const translation = new ReasoningTranslation({
          provider,
          targetLanguage,
          maxTextChars,
          publish: setState,
        });
        driver.current = translation;
        return () => {
          translation.dispose();
          driver.current = undefined;
        };
      }, [enabled, provider, targetLanguage, maxTextChars]);

      useEffect(() => {
        driver.current?.update(text ?? '', Boolean(running));
      }, [text, running, enabled, provider, targetLanguage, maxTextChars]);

      const preferTranslated = preferences?.showTranslatedByDefault !== false;
      // Follow the preference until the operator pins a view; fall back to the
      // original while nothing has been translated yet or the last request failed.
      const original = pinnedOriginal ?? (!enabled || !preferTranslated);
      const viewIsOriginal = original || !state.translated || state.failed;
      const display = viewIsOriginal ? text ?? '' : state.text;
      const label = viewIsOriginal ? t('showTranslated') : t('showOriginal');

      return h(
        'div',
        {
          className: 'cz-root',
          'data-thinking-translation': 'true',
          'data-thinking-translation-state': state.failed ? 'failed' : state.pending ? 'pending' : 'ready',
          'data-thinking-translation-view': viewIsOriginal ? 'original' : 'translated',
        },
        h(
          'div',
          { className: 'cz-toolbar' },
          h(
            'button',
            {
              type: 'button',
              className: 'cz-toggle',
              disabled: state.failed || !enabled || !state.translated,
              onClick: () => {
                setPinnedOriginal(!viewIsOriginal);
              },
            },
            label,
          ),
          state.pending ? h('span', { className: 'cz-badge' }, t('translating')) : null,
          state.failed ? h('span', { className: 'cz-badge cz-failed' }, t('translationFailed')) : null,
          state.failed
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'cz-toggle cz-retry',
                  onClick: () => {
                    driver.current?.retry();
                  },
                },
                t('retry'),
              )
            : null,
        ),
        renderContent(props, display, running),
      );
    }

    /* ---------------------------------------------------------------- */
    /*  Settings section                                                 */
    /* ---------------------------------------------------------------- */

    function Field(props) {
      return h(
        'label',
        { className: 'cz-field' },
        h('span', { className: 'cz-field-label' }, props.label),
        props.children,
        props.hint ? h('span', { className: 'cz-field-hint' }, props.hint) : null,
      );
    }

    function ThinkingTranslationSettings() {
      const [draft, setDraft] = useState(undefined);
      const [status, setStatus] = useState('idle');

      useEffect(() => {
        let alive = true;
        readPreferences()
          .then((value) => {
            if (alive) setDraft(value);
          })
          .catch(() => {
            if (alive) {
              setDraft({
                ...FALLBACK_PREFERENCES,
                providers: [{ id: 'bing', label: 'Bing' }, { id: 'google', label: 'Google' }],
              });
            }
          });
        return () => {
          alive = false;
        };
      }, []);

      if (draft === undefined) return h('div', { className: 'cz-section' }, '…');

      const providers = Array.isArray(draft.providers) && draft.providers.length > 0
        ? draft.providers
        : [{ id: 'bing', label: 'Bing' }, { id: 'google', label: 'Google' }];

      const save = async () => {
        setStatus('saving');
        try {
          const payload = {
            provider: draft.provider,
            targetLanguage: draft.targetLanguage,
            autoTranslate: draft.autoTranslate,
            showTranslatedByDefault: draft.showTranslatedByDefault,
            maxTextChars: draft.maxTextChars,
          };
          await callHost('/prefs', { method: 'POST', body: JSON.stringify(payload) });
          invalidatePreferences();
          setStatus('saved');
        } catch {
          setStatus('failed');
        }
      };

      const patch = (change) => setDraft((current) => ({ ...current, ...change }));

      return h(
        'div',
        { className: 'cz-section' },
        h('h2', { className: 'cz-title' }, t('title')),
        h('p', { className: 'cz-description' }, t('description')),
        h(
          Field,
          { label: t('provider') },
          h(
            'select',
            {
              className: 'cz-input',
              value: draft.provider,
              onChange: (event) => patch({ provider: event.target.value }),
            },
            providers.map((provider) => h('option', { key: provider.id, value: provider.id }, provider.label ?? provider.id)),
          ),
        ),
        h(
          Field,
          { label: t('target'), hint: 'auto / zh-Hans / zh-Hant / ja / en …' },
          h('input', {
            className: 'cz-input',
            value: draft.targetLanguage,
            onChange: (event) => patch({ targetLanguage: event.target.value }),
          }),
        ),
        h(
          Field,
          { label: t('limit') },
          h('input', {
            className: 'cz-input',
            type: 'number',
            min: 200,
            max: 8000,
            value: draft.maxTextChars,
            onChange: (event) => patch({ maxTextChars: Number(event.target.value) || FALLBACK_LIMIT }),
          }),
        ),
        h(
          'label',
          { className: 'cz-check' },
          h('input', {
            type: 'checkbox',
            checked: draft.autoTranslate !== false,
            onChange: (event) => patch({ autoTranslate: event.target.checked }),
          }),
          h('span', null, t('auto')),
        ),
        h(
          'label',
          { className: 'cz-check' },
          h('input', {
            type: 'checkbox',
            checked: draft.showTranslatedByDefault !== false,
            onChange: (event) => patch({ showTranslatedByDefault: event.target.checked }),
          }),
          h('span', null, t('preferTranslated')),
        ),
        h(
          'div',
          { className: 'cz-actions' },
          h(
            'button',
            { type: 'button', className: 'cz-save', onClick: save, disabled: status === 'saving' },
            status === 'saving' ? t('saving') : t('save'),
          ),
          status === 'saved' ? h('span', { className: 'cz-status' }, t('saved')) : null,
          status === 'failed' ? h('span', { className: 'cz-status cz-status-failed' }, t('failed')) : null,
        ),
      );
    }

    /* ---------------------------------------------------------------- */
    /*  Styles                                                           */
    /* ---------------------------------------------------------------- */

    const CSS = `
.cz-root { display: flex; flex-direction: column; gap: 8px; }
.cz-toolbar { display: flex; align-items: center; gap: 8px; font-size: 12px; line-height: 16px; opacity: .85; }
.cz-toggle { font: inherit; color: inherit; background: transparent; border: 1px solid currentColor; border-radius: 6px; padding: 2px 8px; cursor: pointer; opacity: .8; }
.cz-toggle:hover:not(:disabled) { opacity: 1; }
.cz-toggle:disabled { cursor: default; opacity: .45; }
.cz-badge { opacity: .6; }
.cz-failed { opacity: .9; }
.cz-retry { margin-left: 4px; }
.cz-plain { white-space: pre-wrap; word-break: break-word; }
.cz-section { display: flex; flex-direction: column; gap: 14px; padding: 4px 0 24px; }
.cz-title { margin: 0; font-size: 16px; font-weight: 600; }
.cz-description { margin: 0; opacity: .7; font-size: 13px; line-height: 20px; }
.cz-field { display: flex; flex-direction: column; gap: 6px; font-size: 13px; }
.cz-field-label { font-weight: 500; }
.cz-field-hint { opacity: .55; font-size: 12px; }
.cz-input { font: inherit; padding: 6px 8px; border-radius: 6px; border: 1px solid rgba(127,127,127,.4); background: transparent; color: inherit; max-width: 320px; }
.cz-check { display: flex; align-items: center; gap: 8px; font-size: 13px; }
.cz-actions { display: flex; align-items: center; gap: 10px; }
.cz-save { font: inherit; padding: 6px 14px; border-radius: 6px; border: 1px solid rgba(127,127,127,.5); background: transparent; color: inherit; cursor: pointer; }
.cz-save:hover:not(:disabled) { background: rgba(127,127,127,.12); }
.cz-status { font-size: 12px; opacity: .7; }
.cz-status-failed { opacity: .9; }
`;

    function injectStyles() {
      if (typeof document === 'undefined') return;
      if (document.querySelector('style[data-plugin="dsh-thinking-translation"]') !== null) return;
      const element = document.createElement('style');
      element.setAttribute('data-plugin', 'dsh-thinking-translation');
      element.setAttribute('data-plugin-css', 'dsh-thinking-translation');
      element.textContent = CSS;
      document.head.append(element);
    }

    /* ---------------------------------------------------------------- */
    /*  Plugin                                                           */
    /* ---------------------------------------------------------------- */

    function apply(ctx) {
      injectStyles();
      attachLocale(ctx);

      ctx.slots.inject(SLOT_BODY, () =>
        ctx.slots.register({ name: SLOT_BODY, priority: BODY_PRIORITY }, ThinkingTranslationBody),
      );

      ctx.slots.inject(SLOT_SETTINGS, () =>
        ctx.slots.register(
          {
            name: SLOT_SETTINGS,
            id: 'thinking-translation',
            order: SETTINGS_ORDER,
            label: () => t('title'),
          },
          ThinkingTranslationSettings,
        ),
      );
    }

    exports.apply = apply;
    /**
     * Not `'locale'`: that service is optional here and an absent one would
     * leave this fiber INACTIVE. `attachLocale` probes it through `ctx.get`.
     */
    exports.inject = ['slots'];
    exports.ThinkingTranslationBody = ThinkingTranslationBody;
    exports.ThinkingTranslationSettings = ThinkingTranslationSettings;
    exports.reasoningFragments = reasoningFragments;
    exports.ReasoningTranslation = ReasoningTranslation;

    return module.exports;
  },
});
