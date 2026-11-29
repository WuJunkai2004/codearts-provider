/**
 * DSH Web client half of the CodeArts provider: the AK/SK editor the Models
 * settings page has no generic form for.
 *
 * `build.mjs` wraps this in an IIFE into `dist/client.js`; the file is then
 * served as-is as a classic script (the loader hands the factory a `require`
 * against the browser module table — only `react` is required).
 *
 * Why a card and not the built-in editor: `ui-settings-models` writes one
 * provider profile per adapter family it knows (`llm-deepseek` / `llm-pi-ai`)
 * and renders a hint instead for any other namespace. Its
 * `settings.models.provider-card` slot is the documented seat for exactly this
 * case — "one provider card's adapter extension area" — dispatched with
 * `entryKey = settingsNs` on every card that renders a directory row, so this
 * module registers the `codearts-provider` cell and renders the pair of
 * write-only fields.
 *
 * The values go to the same credential store the host half reads:
 * `credentials/set` under `CODEARTS_AK` / `CODEARTS_SK` (the references the
 * provider declares through `nativeAuth.env`). No value ever comes back — the
 * store is write-only from the browser, so the inputs always start blank and
 * the card reports presence only.
 *
 * Talk to the host through `ctx.remote` and declare `remote.credentials` in
 * `inject`: each namespace is a traced Cordis child Service, and calling an
 * undeclared one issues no request at all.
 */

(window as any).__ModuleLoader__.load({
  id: "opencode-codearts-provider",
  factory(require: (id: string) => any) {
    const React: any = require("react");
    const h: any = React.createElement;

    /** Must match `AK_REF` / `SK_REF` in src/dsh/index.ts. */
    const AK_REF = "CODEARTS_AK";
    const SK_REF = "CODEARTS_SK";
    /** Must match `SETTINGS_NS` in src/dsh/index.ts and the row id in `cordis.patch.yml`. */
    const SLOT = "settings.models.provider-card";
    const SLOT_KEY = "codearts-provider";
    /**
     * The Models page dispatches this keyed slot with the row's actual settings
     * namespace. A row mounted through a `cordis:include` group is keyed with
     * that group's prefix (`include:codearts-provider`), so register both forms;
     * the unused one simply never renders.
     */
    const SLOT_KEYS = [SLOT_KEY, `include:${SLOT_KEY}`];
    const P = "dsh-codearts";
    /** Bound on one Host Remote call, in milliseconds. */
    const CALL_TIMEOUT_MS = 12000;

    const COPY = {
      zh: {
        title: "华为云 CodeArts 凭证",
        help: "在华为云控制台「我的凭证 → 访问密钥」创建 AK/SK。填写一次即可长期使用，密钥只保存在本机，界面上不再显示。",
        ak: "Access Key (AK)",
        sk: "Secret Key (SK)",
        save: "保存并连接",
        saving: "正在保存…",
        clear: "清除凭证",
        clearing: "正在清除…",
        connected: "已配置",
        missing: "未配置",
        missingSk: "缺少 SK",
        missingAk: "缺少 AK",
        readOnly: "凭证为只读，无法在这里修改。",
        needOne: "请至少填写 AK 或 SK。",
        needBoth: "AK 和 SK 都需要填写完成后才能连接。",
        saved: "已保存，正在获取模型列表…",
        cleared: "凭证已清除。",
        loadFailed: "读取凭证状态失败：",
        saveFailed: "保存失败：",
        clearFailed: "清除失败：",
        unavailable: "宿主凭证服务不可用，无法保存。",
        timeout:
          "宿主凭证服务 12 秒没有响应，参数没有写入。可以先用「打开配置文件」在 codearts-provider 行写入 config: { ak, sk }，或稍后重试。",
        placeholderSet: "已配置，留空则保持不变",
        placeholderAk: "Access Key Id",
        placeholderSk: "Secret Access Key",
      },
      en: {
        title: "Huawei CodeArts credentials",
        help: "Create an AK/SK under Huawei Cloud console → My Credentials → Access Keys. Entered once and kept on this machine; the values are never shown again.",
        ak: "Access Key (AK)",
        sk: "Secret Key (SK)",
        save: "Save & connect",
        saving: "Saving…",
        clear: "Remove credentials",
        clearing: "Removing…",
        connected: "Configured",
        missing: "Not configured",
        missingSk: "SK missing",
        missingAk: "AK missing",
        readOnly: "Credentials are read-only and cannot be changed here.",
        needOne: "Enter at least an AK or an SK.",
        needBoth:
          "Both AK and SK are required before the provider can connect.",
        saved: "Saved — fetching the model list…",
        cleared: "Credentials removed.",
        loadFailed: "Could not read the credential state: ",
        saveFailed: "Save failed: ",
        clearFailed: "Remove failed: ",
        unavailable:
          "The host credential service is unavailable, so nothing can be saved.",
        timeout:
          "The host credential service did not answer within 12s, so nothing was written. You can put config: { ak, sk } on the codearts-provider row in the configuration file instead, or retry later.",
        placeholderSet: "Configured — leave blank to keep",
        placeholderAk: "Access Key Id",
        placeholderSk: "Secret Access Key",
      },
    };

    const css = `
.${P}-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px 14px;
  margin: 4px 0 8px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  line-height: 20px;
  box-sizing: border-box;
}
.${P}-card *, .${P}-card *::before, .${P}-card *::after { box-sizing: border-box; }
.${P}-head { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
.${P}-title { font-weight: 500; }
.${P}-status { font-size: 12px; color: var(--dsw-alias-state-warn-primary); }
.${P}-status[data-state="ok"] { color: var(--dsw-alias-state-success-primary); }
.${P}-help { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.${P}-fields { display: flex; gap: 10px; flex-wrap: wrap; }
.${P}-field { display: flex; flex-direction: column; gap: 4px; flex: 1 1 220px; min-width: 200px; }
.${P}-label { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.${P}-input {
  width: 100%;
  padding: 6px 8px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 6px;
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  font: inherit;
}
.${P}-input:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.${P}-input:disabled { color: var(--dsw-alias-label-secondary); }
.${P}-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.${P}-button {
  padding: 6px 14px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  cursor: pointer;
}
.${P}-button[data-variant="primary"] { border-color: transparent; background: var(--dsw-alias-brand-primary); color: #fff; }
.${P}-button:disabled { opacity: 0.55; cursor: default; }
.${P}-button:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
.${P}-notice { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.${P}-error { font-size: 12px; line-height: 18px; color: var(--dsw-alias-state-error-primary); }
`;

    /**
     * One Remote call, bounded in time. The transport has no client timeout of
     * its own, so a Host that never answers would leave the Save button busy
     * forever; the bound turns that into a message.
     */
    function bounded(promise: Promise<any>): Promise<any> {
      const TIMEOUT = Symbol("timeout");
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve(TIMEOUT), CALL_TIMEOUT_MS);
        Promise.resolve(promise).then(
          (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          (failure) => {
            clearTimeout(timer);
            reject(failure);
          },
        );
      }).then((value) => (value === TIMEOUT ? { __timeout: true } : value));
    }

    function CredentialsCard({ locale, remote }: { locale: any; remote: any }) {
      const subscribe = React.useCallback(
        (listener: any) => locale.subscribe(listener),
        [locale],
      );
      const snapshot = React.useCallback(
        () =>
          String(locale.getSnapshot().active || "")
            .toLowerCase()
            .startsWith("zh"),
        [locale],
      );
      const zh = React.useSyncExternalStore(subscribe, snapshot, snapshot);
      const t = zh ? COPY.zh : COPY.en;
      const ids = { ak: React.useId(), sk: React.useId() };

      const [ak, setAk] = React.useState("");
      const [sk, setSk] = React.useState("");
      const [busy, setBusy] = React.useState(false);
      const [error, setError] = React.useState(undefined);
      const [notice, setNotice] = React.useState(undefined);
      const [state, setState] = React.useState({
        phase: "loading",
        ak: false,
        sk: false,
        writable: true,
      });

      /** The injected `remote.credentials` namespace, or undefined on a host
       *  that never provided it (the card then reports instead of throwing). */
      const credentials = () => (remote && remote.credentials) || undefined;

      /** Read presence and writability from `remote.credentials`. */
      const readState = React.useCallback(async () => {
        const api = credentials();
        if (api === undefined) {
          setState({ phase: "error", ak: false, sk: false, writable: false });
          setError(t.unavailable);
          return undefined;
        }
        try {
          const response = await bounded(api.describe([AK_REF, SK_REF]));
          if (response && response.__timeout === true) {
            setState({ phase: "error", ak: false, sk: false, writable: false });
            setError(t.timeout);
            return undefined;
          }
          if (!response || response.ok !== true) {
            setState({ phase: "error", ak: false, sk: false, writable: false });
            setError(
              t.loadFailed +
                ((response && response.error && response.error.message) || "?"),
            );
            return undefined;
          }
          const view = response.value || {};
          const akInfo = view[AK_REF] || {};
          const skInfo = view[SK_REF] || {};
          const next = {
            phase: "ready",
            ak: akInfo.configured === true,
            sk: skInfo.configured === true,
            writable: akInfo.writable !== false && skInfo.writable !== false,
          };
          setState(next);
          return next;
        } catch (failure) {
          setState({ phase: "error", ak: false, sk: false, writable: false });
          setError(
            t.loadFailed +
              (failure instanceof Error ? failure.message : String(failure)),
          );
          return undefined;
        }
      }, [remote, t]);

      React.useEffect(() => {
        void readState();
      }, [readState]);

      const save = async () => {
        if (busy) return;
        const nextAk = ak.trim();
        const nextSk = sk.trim();
        if (!nextAk && !nextSk) {
          setError(t.needOne);
          return;
        }
        setBusy(true);
        setError(undefined);
        setNotice(undefined);
        const api = credentials();
        if (api === undefined) {
          setError(t.unavailable);
          setBusy(false);
          return;
        }
        try {
          if (nextAk) {
            const response = await bounded(api.set(AK_REF, nextAk));
            if (response && response.__timeout === true)
              throw new Error(t.timeout);
            if (!response || response.ok !== true) {
              throw new Error(
                (response && response.error && response.error.message) || "?",
              );
            }
          }
          if (nextSk) {
            const response = await bounded(api.set(SK_REF, nextSk));
            if (response && response.__timeout === true)
              throw new Error(t.timeout);
            if (!response || response.ok !== true) {
              throw new Error(
                (response && response.error && response.error.message) || "?",
              );
            }
          }
        } catch (failure) {
          setError(
            t.saveFailed +
              (failure instanceof Error ? failure.message : String(failure)),
          );
          setBusy(false);
          return;
        }
        setAk("");
        setSk("");
        const next = await readState();
        setBusy(false);
        if (next && next.ak && next.sk) setNotice(t.saved);
        else if (next) setError(t.needBoth);
      };

      const clear = async () => {
        if (busy) return;
        setBusy(true);
        setError(undefined);
        setNotice(undefined);
        const api = credentials();
        if (api === undefined) {
          setError(t.unavailable);
          setBusy(false);
          return;
        }
        try {
          for (const ref of [AK_REF, SK_REF]) {
            const response = await bounded(api.unset(ref));
            if (response && response.__timeout === true)
              throw new Error(t.timeout);
            if (!response || response.ok !== true) {
              throw new Error(
                (response && response.error && response.error.message) || "?",
              );
            }
          }
        } catch (failure) {
          setError(
            t.clearFailed +
              (failure instanceof Error ? failure.message : String(failure)),
          );
          setBusy(false);
          return;
        }
        await readState();
        setBusy(false);
        setNotice(t.cleared);
      };

      const onEnter = (event: any) => {
        if (event.key === "Enter") {
          event.preventDefault();
          void save();
        }
      };

      const statusState = state.ak && state.sk ? "ok" : "warn";
      const statusText =
        state.ak && state.sk
          ? t.connected
          : state.ak
            ? t.missingSk
            : state.sk
              ? t.missingAk
              : t.missing;

      return h(
        "div",
        { className: `${P}-card` },
        h("style", null, css),
        h(
          "div",
          { className: `${P}-head` },
          h("span", { className: `${P}-title` }, t.title),
          h(
            "span",
            {
              className: `${P}-status`,
              "data-state": statusState,
              role: "status",
              "aria-live": "polite",
            },
            statusText,
          ),
        ),
        h("p", { className: `${P}-help` }, t.help),
        h(
          "div",
          { className: `${P}-fields` },
          h(
            "label",
            { className: `${P}-field`, htmlFor: ids.ak },
            h("span", { className: `${P}-label` }, t.ak),
            h("input", {
              id: ids.ak,
              className: `${P}-input`,
              type: "password",
              autoComplete: "off",
              spellCheck: false,
              value: ak,
              disabled: busy || !state.writable,
              placeholder: state.ak ? t.placeholderSet : t.placeholderAk,
              onChange: (event: any) => setAk(event.target.value),
              onKeyDown: onEnter,
            }),
          ),
          h(
            "label",
            { className: `${P}-field`, htmlFor: ids.sk },
            h("span", { className: `${P}-label` }, t.sk),
            h("input", {
              id: ids.sk,
              className: `${P}-input`,
              type: "password",
              autoComplete: "off",
              spellCheck: false,
              value: sk,
              disabled: busy || !state.writable,
              placeholder: state.sk ? t.placeholderSet : t.placeholderSk,
              onChange: (event: any) => setSk(event.target.value),
              onKeyDown: onEnter,
            }),
          ),
        ),
        !state.writable && state.phase === "ready"
          ? h("p", { className: `${P}-notice` }, t.readOnly)
          : null,
        h(
          "div",
          { className: `${P}-actions` },
          h(
            "button",
            {
              type: "button",
              className: `${P}-button`,
              "data-variant": "primary",
              disabled: busy || !state.writable,
              onClick: () => void save(),
            },
            busy ? t.saving : t.save,
          ),
          h(
            "button",
            {
              type: "button",
              className: `${P}-button`,
              disabled: busy || !state.writable || (!state.ak && !state.sk),
              onClick: () => void clear(),
            },
            t.clear,
          ),
          notice === undefined
            ? null
            : h("span", { className: `${P}-notice` }, notice),
        ),
        error === undefined
          ? null
          : h("span", { className: `${P}-error`, role: "alert" }, error),
      );
    }

    return {
      // Per the API Gateway reference, the caller declares the Remote
      // namespace it reads: each namespace is a traced Cordis child Service
      // registered as `remote.<namespace>`, and only a caller that injects it
      // gets a working invocation. Calling through a namespace this plugin
      // never declared is exactly why an earlier version issued no request.
      inject: ["slots", "locale", "remote", "remote.credentials"],
      apply(ctx: any) {
        const locale = ctx.locale;
        const remote = ctx.remote;
        for (const key of SLOT_KEYS) {
          ctx.slots.inject(SLOT, () =>
            ctx.slots.register({ name: SLOT, key }, () =>
              h(CredentialsCard, { locale, remote }),
            ),
          );
        }
      },
    };
  },
});
