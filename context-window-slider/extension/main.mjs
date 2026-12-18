import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  LEVELS,
  captureModelSnapshot,
  formatTokens,
  listContextWindowOverrides,
  restoreModelSnapshot,
  resolveProviderConfigPath,
  setContextWindow,
} from "./config-adapter.mjs";
import { POPOVER_PORT, startPopoverServer, stopPopoverServer } from "./popover-server.mjs";

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const VIEW_ENTRY = "extension/view/index.html";
const SLOT_STATUS_ID = "ctx-status";
const VIEW_ID = "panel";
const COMMAND_OPEN_PANEL = "open-panel";

/** @type {Map<string, any>} */
const sessionStates = new Map();
/** @type {Map<string, any>} */
const refreshTimers = new Map();
/** @type {Map<string, Map<string, number>>} */
const sessionTempPrefs = new Map();
/** @type {{at: number, list: any[]}} */
let modelCatalog = { at: 0, list: [] };
const loggedOnce = new Set();

let ctx = null;
let lastFocusedSessionId = null;
let focusedSessionId = null;
let lastPanelSessionId = null;
let reconcileTimer = null;
let reconcileBusy = false;
/** @type {import("node:http").Server | null} */
let popoverServer = null;

/**
 * The single temporary override currently written to provider_config.json.
 * ZCode has no session-level contextWindow field, so a temporary value is
 * applied to the model config only while its owning session is focused and
 * restored as soon as the focus or model changes (and again on restart).
 * @type {null | {sessionId: string | null, providerId: string, modelId: string, modelKey: string, value: number, snapshot: any}}
 */
let activeTemp = null;

function log(level, message, detail) {
  try {
    const fn = ctx?.log?.[level] ?? ctx?.log?.info;
    fn?.(detail ? `${message}: ${detail}` : message);
  } catch {
    // Logging must never break the feature.
  }
}

function logOnce(key, level, message, detail) {
  if (loggedOnce.has(key)) return;
  loggedOnce.add(key);
  log(level, message, detail);
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function toModelKey(providerId, modelId) {
  return `${providerId}\u0000${modelId}`;
}

function getConfigPath() {
  return resolveProviderConfigPath();
}

function getBackupDir(enabled) {
  if (!enabled) return undefined;
  const dataPath = ctx?.extension?.dataPath;
  return dataPath ? path.join(dataPath, "backups") : undefined;
}

function validateTempInput(providerId, modelId, value) {
  if (typeof providerId !== "string" || !providerId.trim()) {
    throw new Error("providerId 不能为空");
  }
  if (typeof modelId !== "string" || !modelId.trim()) {
    throw new Error("modelId 不能为空");
  }
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error("contextWindow 必须是正整数（token 数）");
  }
}

// ---------------------------------------------------------------------------
// Temporary state persistence (crash recovery)
// ---------------------------------------------------------------------------

function getTempStatePath() {
  const dataPath = ctx?.extension?.dataPath;
  return dataPath ? path.join(dataPath, "temp-state.json") : null;
}

function readTempStateFile() {
  const file = getTempStatePath();
  if (!file) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (
      parsed &&
      parsed.version === 1 &&
      parsed.activeTemp &&
      typeof parsed.activeTemp.providerId === "string" &&
      typeof parsed.activeTemp.modelId === "string" &&
      Number.isInteger(parsed.activeTemp.value) &&
      parsed.activeTemp.snapshot &&
      typeof parsed.activeTemp.snapshot === "object"
    ) {
      return parsed;
    }
    return null;
  } catch (error) {
    if (error?.code !== "ENOENT") {
      log("warn", "读取 temp-state.json 失败", errorMessage(error));
    }
    return null;
  }
}

function clearTempStateFile() {
  const file = getTempStatePath();
  if (!file) return;
  try {
    fs.unlinkSync(file);
  } catch (error) {
    if (error?.code !== "ENOENT") {
      log("warn", "清理 temp-state.json 失败", errorMessage(error));
    }
  }
}

function writeTempStateFile() {
  const file = getTempStatePath();
  if (!file) return;
  try {
    if (!activeTemp) {
      clearTempStateFile();
      return;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const payload = {
      version: 1,
      savedAt: new Date().toISOString(),
      activeTemp,
    };
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), "utf8");
    try {
      fs.renameSync(tmp, file);
    } catch (error) {
      if (process.platform === "win32") {
        fs.copyFileSync(tmp, file);
        try {
          fs.unlinkSync(tmp);
        } catch {
          // Ignore temp cleanup failures.
        }
      } else {
        try {
          fs.unlinkSync(tmp);
        } catch {
          // Ignore temp cleanup failures.
        }
        throw error;
      }
    }
  } catch (error) {
    log("warn", "写入 temp-state.json 失败", errorMessage(error));
  }
}

function recoverTempState() {
  const saved = readTempStateFile();
  if (!saved?.activeTemp?.snapshot) {
    clearTempStateFile();
    return;
  }
  const temp = saved.activeTemp;
  try {
    restoreModelSnapshot(temp.snapshot, {
      filePath: getConfigPath(),
      backupDir: getBackupDir(false),
      logger: ctx?.log,
    });
    clearTempStateFile();
    log(
      "info",
      "已恢复上次异常退出遗留的临时上下文窗口",
      `${temp.providerId}/${temp.modelId}`,
    );
  } catch (error) {
    log(
      "error",
      "恢复上次遗留的临时上下文窗口失败（保留 temp-state.json 以便手动处理）",
      errorMessage(error),
    );
  }
}

// ---------------------------------------------------------------------------
// Model catalog / config helpers
// ---------------------------------------------------------------------------

function readOverrideMap() {
  const map = new Map();
  let error = null;
  try {
    for (const entry of listContextWindowOverrides({ filePath: getConfigPath() })) {
      map.set(toModelKey(entry.providerId, entry.modelId), entry.value);
    }
  } catch (err) {
    error = errorMessage(err);
  }
  return { map, error };
}

async function ensureModelCatalog(force = false) {
  const now = Date.now();
  if (!force && now - modelCatalog.at < 15000 && modelCatalog.list.length > 0) {
    return modelCatalog.list;
  }
  try {
    const list = await ctx.models.list();
    if (Array.isArray(list)) {
      modelCatalog = {
        at: now,
        list: list.map((item) => ({
          id: item?.id ?? `${item?.providerId}/${item?.modelId}`,
          providerId: item?.providerId,
          modelId: item?.modelId,
          label: item?.label ?? item?.modelId ?? "",
          providerName: item?.providerName ?? "",
        })),
      };
    }
  } catch (err) {
    logOnce("models-list", "warn", "models.list 失败", errorMessage(err));
  }
  return modelCatalog.list;
}

function findModelInfo(providerId, modelId) {
  return modelCatalog.list.find(
    (item) => item.providerId === providerId && item.modelId === modelId,
  );
}

function isTempActiveFor(sessionId, providerId, modelId) {
  if (!activeTemp) return false;
  if (activeTemp.providerId !== providerId || activeTemp.modelId !== modelId) return false;
  if (sessionId == null) return activeTemp.sessionId == null;
  return activeTemp.sessionId === sessionId;
}

// ---------------------------------------------------------------------------
// Session temporary override storage
// ---------------------------------------------------------------------------

function getSessionTempPref(sessionId, modelKey) {
  if (!sessionId || !modelKey) return null;
  const value = sessionTempPrefs.get(sessionId)?.get(modelKey);
  return Number.isInteger(value) && value > 0 ? value : null;
}

function setSessionTempPref(sessionId, modelKey, value) {
  if (!sessionId || !modelKey) return;
  if (value == null) {
    const map = sessionTempPrefs.get(sessionId);
    if (!map) return;
    map.delete(modelKey);
    if (map.size === 0) sessionTempPrefs.delete(sessionId);
    return;
  }
  let map = sessionTempPrefs.get(sessionId);
  if (!map) {
    map = new Map();
    sessionTempPrefs.set(sessionId, map);
  }
  map.set(modelKey, value);
}

function applyTempOverride({ sessionId, providerId, modelId, value, backup = false }) {
  validateTempInput(providerId, modelId, value);
  const ownerSessionId = sessionId ?? null;
  const modelKey = toModelKey(providerId, modelId);

  if (
    activeTemp &&
    activeTemp.providerId === providerId &&
    activeTemp.modelId === modelId &&
    activeTemp.sessionId === ownerSessionId
  ) {
    if (activeTemp.value !== value) {
      setContextWindow({
        providerId,
        modelId,
        value,
        filePath: getConfigPath(),
        backupDir: getBackupDir(backup),
        logger: ctx?.log,
      });
      activeTemp.value = value;
      writeTempStateFile();
    }
    setSessionTempPref(ownerSessionId, modelKey, value);
    updateStatesFromConfigForModel(providerId, modelId);
    return activeTemp;
  }

  if (activeTemp) {
    restoreActiveTemp({ reason: "switch", backup: false });
  }

  const snapshot = captureModelSnapshot({ providerId, modelId, filePath: getConfigPath() });
  const nextTemp = {
    sessionId: ownerSessionId,
    providerId,
    modelId,
    modelKey,
    value,
    snapshot,
  };
  const previous = activeTemp;
  activeTemp = nextTemp;
  writeTempStateFile();
  try {
    setContextWindow({
      providerId,
      modelId,
      value,
      filePath: getConfigPath(),
      backupDir: getBackupDir(backup),
      logger: ctx?.log,
    });
  } catch (error) {
    activeTemp = previous;
    writeTempStateFile();
    throw error;
  }
  setSessionTempPref(ownerSessionId, modelKey, value);
  updateStatesFromConfigForModel(providerId, modelId);
  return activeTemp;
}

function restoreActiveTemp(options = {}) {
  if (!activeTemp) return { ok: true, changed: false };
  const temp = activeTemp;
  const result = restoreModelSnapshot(temp.snapshot, {
    filePath: getConfigPath(),
    backupDir: getBackupDir(options.backup === true),
    logger: ctx?.log,
  });
  activeTemp = null;
  writeTempStateFile();
  if (options.updateStates !== false) {
    updateStatesFromConfigForModel(temp.providerId, temp.modelId, {
      refreshDelay: options.refreshDelay ?? 1400,
    });
  }
  if (options.reason) {
    log(
      "info",
      `已恢复模型原上下文窗口（${temp.providerId}/${temp.modelId}，原因：${options.reason}）`,
    );
  }
  return result;
}

function updateStatesFromConfigForModel(providerId, modelId, options = {}) {
  const modelKey = toModelKey(providerId, modelId);
  const { map, error } = readOverrideMap();
  for (const state of sessionStates.values()) {
    if (state.providerId !== providerId || state.modelId !== modelId) continue;
    state.configuredContextWindow = map.get(modelKey) ?? null;
    state.configError = error;
    state.effectiveContextWindow = null;
    state.effectiveSuspectUntil = Date.now() + 1500;
    void updateSlotForState(state);
    scheduleRefresh(state.sessionId, options.refreshDelay ?? 1400, state.workspace, {
      reschedule: true,
    });
  }
}

// ---------------------------------------------------------------------------
// Slot / session state refresh
// ---------------------------------------------------------------------------

async function updateSlotForState(state) {
  if (!ctx || !state?.sessionId) return;
  const key =
    state.providerId && state.modelId ? toModelKey(state.providerId, state.modelId) : null;
  const tempMatches = Boolean(
    activeTemp &&
      key &&
      state.providerId === activeTemp.providerId &&
      state.modelId === activeTemp.modelId &&
      state.sessionId === activeTemp.sessionId,
  );
  const value = tempMatches
    ? activeTemp.value
    : (state.configuredContextWindow ?? state.effectiveContextWindow ?? null);
  const text = value ? `上下文 ${formatTokens(value)}${tempMatches ? "·临时" : ""}` : "上下文";
  const tooltipParts = [];
  if (state.modelLabel || state.modelId) {
    tooltipParts.push(`当前模型：${state.modelLabel || state.modelId}`);
  }
  if (value) {
    tooltipParts.push(
      `上下文窗口：${formatTokens(value)}${
        tempMatches
          ? "（当前会话临时生效）"
          : state.configuredContextWindow != null
            ? "（模型配置）"
            : "（模型默认）"
      }`,
    );
  } else {
    tooltipParts.push("上下文窗口：未知");
  }
  tooltipParts.push("点击打开滑块面板（调整仅对当前会话临时生效，64K–1M，5 档）");
  const tooltip = tooltipParts.join(" · ").slice(0, 200);
  try {
    await ctx.slots.update(
      SLOT_STATUS_ID,
      { text: text.slice(0, 40), tooltip, visible: true },
      { sessionId: state.sessionId },
    );
  } catch (err) {
    logOnce(`slot:${err?.code ?? "unknown"}`, "warn", "更新上下文状态胶囊失败", errorMessage(err));
  }
}

async function refreshSession(sessionId, options = {}) {
  if (!ctx || typeof sessionId !== "string" || !sessionId) return null;
  const previous = sessionStates.get(sessionId) ?? { sessionId };
  const state = { ...previous, sessionId };
  if (options.workspace) state.workspace = options.workspace;

  let composition = null;
  try {
    composition = await ctx.context.get({ sessionId });
  } catch (err) {
    logOnce(`context-get:${sessionId}`, "warn", "context.get 失败", errorMessage(err));
  }
  if (composition?.model?.providerId && composition?.model?.modelId) {
    state.providerId = composition.model.providerId;
    state.modelId = composition.model.modelId;
    const effective = composition.model.contextWindow;
    if (Number.isInteger(effective) && effective > 0) {
      const suspectUntil = state.effectiveSuspectUntil ?? 0;
      if (Date.now() >= suspectUntil) {
        state.effectiveContextWindow = effective;
        state.effectiveSuspectUntil = 0;
      }
    }
  }

  if (state.providerId && state.modelId) {
    const { map, error } = readOverrideMap();
    state.configuredContextWindow = map.get(toModelKey(state.providerId, state.modelId)) ?? null;
    state.configError = error;
    const catalog = await ensureModelCatalog();
    const info = findModelInfo(state.providerId, state.modelId);
    if (info) {
      state.modelLabel = info.label;
      state.providerName = info.providerName;
    } else {
      state.modelLabel = state.modelLabel || state.modelId;
    }
  }
  state.lastUpdated = Date.now();
  sessionStates.set(sessionId, state);
  await updateSlotForState(state);
  if (sessionId === focusedSessionId && state.providerId && state.modelId) {
    scheduleReconcile(180);
  }
  return state;
}

function scheduleRefresh(sessionId, delay = 0, workspace, options = {}) {
  if (!ctx || !sessionId) return;
  const existing = refreshTimers.get(sessionId);
  if (existing) {
    if (!options.reschedule && delay > 0) return;
    clearTimeout(existing);
    refreshTimers.delete(sessionId);
  }
  const timer = setTimeout(() => {
    refreshTimers.delete(sessionId);
    void refreshSession(sessionId, { workspace }).catch((err) =>
      logOnce(`refresh:${sessionId}`, "warn", "刷新会话上下文失败", errorMessage(err)),
    );
  }, Math.max(0, delay));
  timer.unref?.();
  refreshTimers.set(sessionId, timer);
}

// ---------------------------------------------------------------------------
// Focus reconciliation: apply session temp only while its session is focused
// ---------------------------------------------------------------------------

function scheduleReconcile(delay = 150) {
  if (!ctx) return;
  if (reconcileTimer) clearTimeout(reconcileTimer);
  reconcileTimer = setTimeout(() => {
    reconcileTimer = null;
    void reconcileTemporaryOverrides();
  }, Math.max(0, delay));
  reconcileTimer.unref?.();
}

async function resolveFocusedSessionId() {
  if (focusedSessionId) return focusedSessionId;
  try {
    const sessions = await ctx.workbench.visibleSessions();
    const focusedItem = sessions?.find((item) => item?.focused);
    if (focusedItem?.sessionId) {
      focusedSessionId = focusedItem.sessionId;
      lastFocusedSessionId = focusedItem.sessionId;
    }
  } catch (err) {
    logOnce("visible-sessions-focus", "warn", "查询聚焦会话失败", errorMessage(err));
  }
  return focusedSessionId;
}

async function reconcileTemporaryOverrides() {
  if (!ctx || reconcileBusy) {
    if (ctx) scheduleReconcile(160);
    return;
  }
  reconcileBusy = true;
  try {
    const focused = await resolveFocusedSessionId();
    let state = focused ? sessionStates.get(focused) : null;
    let providerId = state?.providerId ?? null;
    let modelId = state?.modelId ?? null;
    if (focused && (!providerId || !modelId)) {
      const refreshed = await refreshSession(focused);
      providerId = refreshed?.providerId ?? null;
      modelId = refreshed?.modelId ?? null;
    }

    if (activeTemp) {
      let keep;
      if (activeTemp.sessionId == null) {
        keep = focused == null;
      } else {
        const sameSession = focused === activeTemp.sessionId;
        const modelKnown = Boolean(providerId && modelId);
        const sameModel =
          modelKnown && providerId === activeTemp.providerId && modelId === activeTemp.modelId;
        keep = sameSession && (!modelKnown || sameModel);
      }
      if (!keep) {
        try {
          restoreActiveTemp({ reason: "focus-or-model-changed", backup: false });
        } catch (err) {
          log("error", "自动恢复临时上下文窗口失败", errorMessage(err));
        }
      }
    }

    if (focused && providerId && modelId) {
      const modelKey = toModelKey(providerId, modelId);
      const pref = getSessionTempPref(focused, modelKey);
      if (pref != null) {
        const sameActive = Boolean(
          activeTemp &&
            activeTemp.sessionId === focused &&
            activeTemp.providerId === providerId &&
            activeTemp.modelId === modelId,
        );
        if (!sameActive) {
          if (activeTemp) {
            try {
              restoreActiveTemp({ reason: "apply-session-pref", backup: false });
            } catch (err) {
              log("error", "恢复临时上下文窗口失败", errorMessage(err));
            }
          }
          if (!activeTemp) {
            try {
              applyTempOverride({
                sessionId: focused,
                providerId,
                modelId,
                value: pref,
                backup: false,
              });
            } catch (err) {
              log("error", "应用当前会话临时上下文窗口失败", errorMessage(err));
            }
          }
        } else if (activeTemp.value !== pref) {
          try {
            applyTempOverride({
              sessionId: focused,
              providerId,
              modelId,
              value: pref,
              backup: false,
            });
          } catch (err) {
            log("error", "更新当前会话临时上下文窗口失败", errorMessage(err));
          }
        }
      }
    }
  } catch (err) {
    log("warn", "同步会话临时上下文窗口失败", errorMessage(err));
  } finally {
    reconcileBusy = false;
  }
}

// ---------------------------------------------------------------------------
// Workbench sync
// ---------------------------------------------------------------------------

function syncSessionFromWorkbenchItem(item) {
  if (!item?.sessionId) return null;
  const previous = sessionStates.get(item.sessionId) ?? { sessionId: item.sessionId };
  const state = {
    ...previous,
    sessionId: item.sessionId,
    workspace: item.workspace ?? previous.workspace ?? null,
    isDraft: item.isDraft === true,
    focused: item.focused === true,
  };
  sessionStates.set(item.sessionId, state);
  return state;
}

async function syncWorkbench(sessions, { awaitInitial = false } = {}) {
  if (!Array.isArray(sessions)) return;
  const tasks = [];
  let focused = null;
  for (const item of sessions) {
    if (!item?.sessionId) continue;
    const previous = sessionStates.get(item.sessionId);
    const state = syncSessionFromWorkbenchItem(item);
    if (item.focused) {
      focused = item.sessionId;
      lastFocusedSessionId = item.sessionId;
    }
    if (awaitInitial && !previous?.lastUpdated) {
      tasks.push(
        refreshSession(item.sessionId, { workspace: state.workspace }).catch((err) =>
          logOnce(`initial:${item.sessionId}`, "warn", "初始化会话上下文失败", errorMessage(err)),
        ),
      );
    } else {
      scheduleRefresh(item.sessionId, previous?.lastUpdated ? 80 : 0, state.workspace);
    }
  }
  focusedSessionId = focused;
  if (tasks.length > 0) await Promise.all(tasks);
  scheduleReconcile(200);
}

// ---------------------------------------------------------------------------
// View state / tools
// ---------------------------------------------------------------------------

function catalogWithOverrides(overrideMap) {
  return modelCatalog.list.map((item) => ({
    providerId: item.providerId,
    modelId: item.modelId,
    label: item.label,
    providerName: item.providerName,
    configuredContextWindow: overrideMap.get(toModelKey(item.providerId, item.modelId)) ?? null,
  }));
}

async function resolveSessionId(args, call) {
  if (typeof args?.sessionId === "string" && args.sessionId.trim()) {
    return args.sessionId.trim();
  }
  if (typeof call?.view?.sessionId === "string" && call.view.sessionId.trim()) {
    return call.view.sessionId.trim();
  }
  const focused = await resolveFocusedSessionId();
  if (focused) return focused;
  if (lastFocusedSessionId) return lastFocusedSessionId;
  if (lastPanelSessionId) return lastPanelSessionId;
  try {
    const sessions = await ctx.workbench.visibleSessions();
    const preferred = sessions?.find((item) => item?.focused) ?? sessions?.[0];
    if (preferred?.sessionId) {
      lastFocusedSessionId = preferred.sessionId;
      if (preferred.focused) focusedSessionId = preferred.sessionId;
      return preferred.sessionId;
    }
  } catch (err) {
    logOnce("visible-sessions", "warn", "workbench.visibleSessions 失败", errorMessage(err));
  }
  return null;
}

async function buildViewState(args = {}, call = null) {
  const sessionId = await resolveSessionId(args, call);
  const explicitProvider = typeof args.providerId === "string" ? args.providerId.trim() : "";
  const explicitModel = typeof args.modelId === "string" ? args.modelId.trim() : "";
  let providerId = explicitProvider || null;
  let modelId = explicitModel || null;
  let state = sessionId ? sessionStates.get(sessionId) : null;

  if ((!providerId || !modelId) && sessionId) {
    if (!state?.providerId || !state?.lastUpdated) {
      state = await refreshSession(sessionId);
    }
    if (state?.providerId && state?.modelId) {
      providerId = state.providerId;
      modelId = state.modelId;
    }
  }

  await ensureModelCatalog();
  const { map: overrideMap, error: configError } = readOverrideMap();
  let configured = null;
  if (providerId && modelId) {
    configured = overrideMap.get(toModelKey(providerId, modelId)) ?? null;
  }
  let effective = null;
  if (
    providerId &&
    modelId &&
    state &&
    state.providerId === providerId &&
    state.modelId === modelId &&
    Number.isInteger(state.effectiveContextWindow)
  ) {
    effective = state.effectiveContextWindow;
  }
  const info = providerId && modelId ? findModelInfo(providerId, modelId) : null;
  const sessionMatches = Boolean(
    providerId && modelId && state && state.providerId === providerId && state.modelId === modelId,
  );

  const modelKey = providerId && modelId ? toModelKey(providerId, modelId) : null;
  const tempActive = Boolean(
    activeTemp &&
      modelKey &&
      providerId === activeTemp.providerId &&
      modelId === activeTemp.modelId &&
      (sessionId == null ? activeTemp.sessionId == null : activeTemp.sessionId === sessionId),
  );
  const sessionTempValue = sessionId && modelKey ? getSessionTempPref(sessionId, modelKey) : null;
  const currentValue = tempActive
    ? activeTemp.value
    : (configured ?? effective ?? null);
  const baselineContextWindow = tempActive
    ? activeTemp.snapshot.hadContextWindow
      ? activeTemp.snapshot.originalContextWindow
      : null
    : configured;

  return {
    ok: true,
    levels: LEVELS.map((level) => ({ ...level })),
    sessionId: sessionId ?? null,
    model:
      providerId && modelId
        ? {
            providerId,
            modelId,
            label: info?.label ?? (sessionMatches ? state.modelLabel : null) ?? modelId,
            providerName:
              info?.providerName ?? (sessionMatches ? state.providerName : null) ?? null,
          }
        : null,
    effectiveContextWindow: effective,
    configuredContextWindow: configured,
    baselineContextWindow,
    currentValue,
    isOverridden: configured !== null,
    isTemporary: tempActive,
    temporaryValue: tempActive ? activeTemp.value : null,
    canReset: tempActive || sessionTempValue != null,
    configError,
    configPath: getConfigPath(),
    models: catalogWithOverrides(overrideMap),
  };
}

const viewTools = {
  get_state: {
    description:
      "Read the current session/model context window state and the available 5 levels.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
        providerId: { type: "string" },
        modelId: { type: "string" },
      },
      additionalProperties: false,
    },
    run: async (args, call) => {
      try {
        return await buildViewState(args ?? {}, call);
      } catch (err) {
        return { ok: false, error: errorMessage(err) };
      }
    },
  },
  set_context_window: {
    description:
      "Temporarily set the contextWindow for the current session's model. The original model config is restored when the session loses focus, switches models, resets, or the plugin restarts.",
    inputSchema: {
      type: "object",
      properties: {
        providerId: { type: "string" },
        modelId: { type: "string" },
        value: { type: "number" },
        sessionId: { type: "string" },
      },
      required: ["providerId", "modelId", "value"],
      additionalProperties: false,
    },
    run: async (args, call) => {
      try {
        const providerId = String(args?.providerId ?? "").trim();
        const modelId = String(args?.modelId ?? "").trim();
        const value = Number(args?.value);
        validateTempInput(providerId, modelId, value);
        const sessionId = await resolveSessionId(args, call);
        if (sessionId) {
          focusedSessionId = sessionId;
          lastFocusedSessionId = sessionId;
        }
        applyTempOverride({
          sessionId,
          providerId,
          modelId,
          value,
          backup: true,
        });
        const state = await buildViewState(
          { sessionId: sessionId ?? undefined, providerId, modelId },
          call,
        );
        return { ...state, ok: true, writtenValue: value };
      } catch (err) {
        return { ok: false, error: errorMessage(err) };
      }
    },
  },
  reset_context_window: {
    description:
      "Cancel the temporary context window override for the current session and restore the model's original config.",
    inputSchema: {
      type: "object",
      properties: {
        providerId: { type: "string" },
        modelId: { type: "string" },
        sessionId: { type: "string" },
      },
      required: ["providerId", "modelId"],
      additionalProperties: false,
    },
    run: async (args, call) => {
      try {
        const sessionId = await resolveSessionId(args, call);
        if (sessionId) {
          focusedSessionId = sessionId;
          lastFocusedSessionId = sessionId;
        }
        let providerId = String(args?.providerId ?? "").trim();
        let modelId = String(args?.modelId ?? "").trim();
        if (!providerId || !modelId) {
          let state = sessionId ? sessionStates.get(sessionId) : null;
          if (sessionId && (!state?.providerId || !state?.lastUpdated)) {
            state = await refreshSession(sessionId);
          }
          providerId = providerId || state?.providerId || "";
          modelId = modelId || state?.modelId || "";
        }
        if (!providerId || !modelId) {
          throw new Error("未找到当前会话的模型");
        }
        const modelKey = toModelKey(providerId, modelId);
        let changed = false;
        if (sessionId && getSessionTempPref(sessionId, modelKey) != null) {
          setSessionTempPref(sessionId, modelKey, null);
          changed = true;
        }
        const matchesActive = Boolean(
          activeTemp &&
            activeTemp.providerId === providerId &&
            activeTemp.modelId === modelId &&
            (sessionId == null ? activeTemp.sessionId == null : activeTemp.sessionId === sessionId),
        );
        if (matchesActive) {
          restoreActiveTemp({ reason: "reset", backup: true });
          changed = true;
        }
        const state = await buildViewState(
          { sessionId: sessionId ?? undefined, providerId, modelId },
          call,
        );
        return { ...state, ok: true, changed };
      } catch (err) {
        return { ok: false, error: errorMessage(err) };
      }
    },
  },
};

// ---------------------------------------------------------------------------
// Popover server (floating slider injected into the renderer)
// ---------------------------------------------------------------------------

async function popoverGetState() {
  return buildViewState({}, null);
}

async function popoverResolveModel() {
  const sessionId = await resolveFocusedSessionId();
  let state = sessionId ? sessionStates.get(sessionId) : null;
  if (sessionId && (!state?.providerId || !state?.lastUpdated)) {
    state = await refreshSession(sessionId);
  }
  const providerId = state?.providerId ?? null;
  const modelId = state?.modelId ?? null;
  if (!providerId || !modelId) throw new Error("未找到当前会话的模型");
  return { sessionId, providerId, modelId };
}

async function popoverSetValue(value) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error("contextWindow 必须是正整数（token 数）");
  }
  const { sessionId, providerId, modelId } = await popoverResolveModel();
  applyTempOverride({ sessionId, providerId, modelId, value, backup: true });
  return buildViewState({ sessionId, providerId, modelId }, null);
}

async function popoverResetValue() {
  const { sessionId, providerId, modelId } = await popoverResolveModel();
  const modelKey = toModelKey(providerId, modelId);
  if (sessionId && getSessionTempPref(sessionId, modelKey) != null) {
    setSessionTempPref(sessionId, modelKey, null);
  }
  const matchesActive = Boolean(
    activeTemp &&
      activeTemp.providerId === providerId &&
      activeTemp.modelId === modelId &&
      (sessionId == null ? activeTemp.sessionId == null : activeTemp.sessionId === sessionId),
  );
  if (matchesActive) {
    restoreActiveTemp({ reason: "popover-reset", backup: true });
  }
  return buildViewState({ sessionId, providerId, modelId }, null);
}

// ---------------------------------------------------------------------------
// Activation
// ---------------------------------------------------------------------------

async function openPanel(scope) {
  let viewScope = "app";
  if (scope && typeof scope === "object") {
    if (scope.kind === "session" && typeof scope.sessionId === "string") {
      lastPanelSessionId = scope.sessionId;
      viewScope = { sessionId: scope.sessionId };
    } else if (scope.kind === "workspace" && scope.workspace?.workspacePath) {
      viewScope = { workspace: scope.workspace };
    }
  }
  await ctx.views.open(VIEW_ID, viewScope);
}

export async function activate(extensionContext) {
  ctx = extensionContext;
  loggedOnce.clear();
  activeTemp = null;
  focusedSessionId = null;
  lastFocusedSessionId = null;
  lastPanelSessionId = null;

  recoverTempState();

  try {
    popoverServer = startPopoverServer({
      getState: popoverGetState,
      setValue: popoverSetValue,
      resetValue: popoverResetValue,
      log,
    });
    log("info", `悬浮滑块服务已启动（127.0.0.1:${POPOVER_PORT}）`);
  } catch (err) {
    log("warn", "悬浮滑块服务启动失败", errorMessage(err));
  }

  ctx.commands.register(COMMAND_OPEN_PANEL, async ({ scope } = {}) => {
    try {
      await openPanel(scope);
    } catch (err) {
      log("error", "打开上下文窗口面板失败", errorMessage(err));
    }
  });

  ctx.views.register(VIEW_ID, {
    entry: VIEW_ENTRY,
    tools: viewTools,
    onDidOpen(view) {
      if (typeof view?.sessionId === "string" && view.sessionId) {
        lastPanelSessionId = view.sessionId;
      } else if (typeof view?.scope?.sessionId === "string" && view.scope.sessionId) {
        lastPanelSessionId = view.scope.sessionId;
      }
    },
  });

  ctx.workbench.onDidChange((event) => {
    void syncWorkbench(event?.sessions ?? []).catch((err) =>
      logOnce("workbench-change", "warn", "同步可见会话失败", errorMessage(err)),
    );
  });

  ctx.context.onDidChange((event) => {
    if (typeof event?.sessionId === "string" && event.sessionId) {
      const sessionId = event.sessionId;
      scheduleRefresh(sessionId, 30);
      if (sessionId === focusedSessionId) scheduleReconcile(200);
    }
  });

  ctx.models.onDidGenerate((event) => {
    const sessionId = event?.sessionId;
    if (typeof sessionId !== "string" || !sessionId) return;
    const state = sessionStates.get(sessionId) ?? { sessionId };
    if (event?.model?.providerId && event?.model?.modelId) {
      state.providerId = event.model.providerId;
      state.modelId = event.model.modelId;
    }
    state.workspace = event.workspace ?? state.workspace ?? null;
    sessionStates.set(sessionId, state);
    if (sessionId === focusedSessionId) scheduleReconcile(150);
    void refreshSession(sessionId, { workspace: state.workspace }).catch(() => {});
  });

  log("info", `已激活（插件根目录 ${PLUGIN_ROOT}，配置 ${getConfigPath()}）`);
  // Do not block activation on renderer round-trips; the host activates extensions with a timeout.
  void (async () => {
    try {
      const sessions = await ctx.workbench.visibleSessions();
      await syncWorkbench(sessions ?? [], { awaitInitial: true });
    } catch (err) {
      logOnce("initial-sessions", "warn", "初始化可见会话失败", errorMessage(err));
    }
  })();
}

export async function deactivate() {
  stopPopoverServer(popoverServer);
  popoverServer = null;
  if (reconcileTimer) {
    clearTimeout(reconcileTimer);
    reconcileTimer = null;
  }
  for (const timer of refreshTimers.values()) clearTimeout(timer);
  refreshTimers.clear();
  if (activeTemp) {
    try {
      restoreActiveTemp({ reason: "deactivate", backup: false, updateStates: false });
    } catch (err) {
      log("warn", "停用时恢复临时上下文窗口失败", errorMessage(err));
    }
  }
  sessionStates.clear();
  sessionTempPrefs.clear();
  activeTemp = null;
  focusedSessionId = null;
  lastFocusedSessionId = null;
  lastPanelSessionId = null;
  ctx = null;
}
