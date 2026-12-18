import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const LEVELS = Object.freeze([
  Object.freeze({ value: 64000, label: "64K" }),
  Object.freeze({ value: 128000, label: "128K" }),
  Object.freeze({ value: 256000, label: "256K" }),
  Object.freeze({ value: 512000, label: "512K" }),
  Object.freeze({ value: 1000000, label: "1M" }),
]);

export function resolveProviderConfigPath() {
  const override = process.env.ZCODE_CONTEXT_WINDOW_CONFIG_PATH?.trim();
  if (override) return override;
  const fromRuntime = process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE?.trim();
  if (fromRuntime) return fromRuntime;
  return path.join(os.homedir(), ".zcode", "v2", "provider_config.json");
}

export function formatTokens(value) {
  if (!Number.isFinite(value) || value <= 0) return "";
  if (value < 1000) return String(Math.round(value));
  if (value < 1_000_000) return `${Math.round(value / 1000)}K`;
  const millions = value / 1_000_000;
  return Number.isInteger(millions) ? `${millions}M` : `${millions.toFixed(1)}M`;
}

function assertProviderModel(providerId, modelId) {
  if (typeof providerId !== "string" || !providerId.trim()) {
    throw new Error("providerId 不能为空");
  }
  if (typeof modelId !== "string" || !modelId.trim()) {
    throw new Error("modelId 不能为空");
  }
}

function assertContextWindow(value) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error("contextWindow 必须是正整数（token 数）");
  }
}

function ensureConfigShape(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("provider_config.json 不是 JSON 对象");
  }
  if (data.schemaVersion !== 1) {
    throw new Error(`不支持的 provider_config.json schemaVersion: ${String(data.schemaVersion)}`);
  }
  if (!data.config || typeof data.config !== "object" || Array.isArray(data.config)) {
    throw new Error("provider_config.json 缺少 config 对象");
  }
  const rules = data.config.modelConfigRules;
  if (!rules || typeof rules !== "object" || Array.isArray(rules)) {
    throw new Error("provider_config.json 缺少 modelConfigRules 对象");
  }
  if (!Array.isArray(rules.providerModelRules)) {
    throw new Error("provider_config.json 缺少 modelConfigRules.providerModelRules 数组");
  }
  if (!Array.isArray(rules.manualProviderModelRules)) {
    rules.manualProviderModelRules = [];
  }
  return data;
}

export function readProviderConfig(filePath = resolveProviderConfigPath()) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    if (error && error.code === "ENOENT") {
      throw new Error(`未找到 provider_config.json: ${filePath}`);
    }
    throw new Error(`读取 provider_config.json 失败: ${error.message}`);
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch (error) {
    throw new Error(`provider_config.json 不是有效 JSON: ${error.message}`);
  }
  return ensureConfigShape(data);
}

function findRule(data, providerId, modelId) {
  const rules = data.config.modelConfigRules;
  for (const key of ["providerModelRules", "manualProviderModelRules"]) {
    const list = rules[key];
    if (!Array.isArray(list)) continue;
    const index = list.findIndex(
      (rule) => rule && rule.providerId === providerId && rule.modelId === modelId,
    );
    if (index >= 0) {
      return { list, key, index, rule: list[index] };
    }
  }
  return null;
}

function getRuleContextWindow(rule) {
  const value = rule?.config?.properties?.contextWindow;
  return Number.isInteger(value) && value > 0 ? value : null;
}

export function getContextWindowOverride(providerId, modelId, options = {}) {
  assertProviderModel(providerId, modelId);
  const filePath = options.filePath ?? resolveProviderConfigPath();
  const data = readProviderConfig(filePath);
  const found = findRule(data, providerId, modelId);
  return found ? getRuleContextWindow(found.rule) : null;
}

export function listContextWindowOverrides(options = {}) {
  const filePath = options.filePath ?? resolveProviderConfigPath();
  const data = readProviderConfig(filePath);
  const rules = data.config.modelConfigRules;
  const entries = [];
  for (const key of ["providerModelRules", "manualProviderModelRules"]) {
    for (const rule of rules[key] ?? []) {
      if (!rule || typeof rule.providerId !== "string" || typeof rule.modelId !== "string") continue;
      const value = getRuleContextWindow(rule);
      if (value !== null) {
        entries.push({ providerId: rule.providerId, modelId: rule.modelId, value });
      }
    }
  }
  return entries;
}

function backupConfigFile(filePath, backupDir, logger) {
  if (!backupDir) return null;
  try {
    fs.mkdirSync(backupDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const dest = path.join(backupDir, `provider_config-${stamp}.json`);
    fs.copyFileSync(filePath, dest);
    const entries = fs
      .readdirSync(backupDir)
      .filter((name) => name.startsWith("provider_config-") && name.endsWith(".json"))
      .sort();
    while (entries.length > 10) {
      const oldest = entries.shift();
      try {
        fs.unlinkSync(path.join(backupDir, oldest));
      } catch {
        // Best-effort pruning only.
      }
    }
    return dest;
  } catch (error) {
    logger?.warn?.(`备份 provider_config.json 失败（继续写入）: ${error.message}`);
    return null;
  }
}

function writeConfigFile(filePath, data) {
  const text = `${JSON.stringify(data, null, 2)}\n`;
  const dir = path.dirname(filePath);
  const tmp = path.join(dir, `.provider_config.tmp-${process.pid}-${Date.now()}`);
  fs.writeFileSync(tmp, text, "utf8");
  try {
    fs.renameSync(tmp, filePath);
  } catch (error) {
    if (process.platform === "win32" && ["EPERM", "EACCES", "EEXIST"].includes(error?.code)) {
      try {
        fs.copyFileSync(tmp, filePath);
      } finally {
        try {
          fs.unlinkSync(tmp);
        } catch {
          // Ignore temp cleanup failures.
        }
      }
      return;
    }
    try {
      fs.unlinkSync(tmp);
    } catch {
      // Ignore temp cleanup failures.
    }
    throw new Error(`写入 provider_config.json 失败: ${error.message}`);
  }
}

export function setContextWindow(options = {}) {
  const { providerId, modelId, value, backupDir, logger } = options;
  assertProviderModel(providerId, modelId);
  assertContextWindow(value);
  const filePath = options.filePath ?? resolveProviderConfigPath();
  const data = readProviderConfig(filePath);
  const found = findRule(data, providerId, modelId);
  if (found) {
    const rule = found.rule;
    if (!rule.config || typeof rule.config !== "object" || Array.isArray(rule.config)) {
      rule.config = {};
    }
    if (
      !rule.config.properties ||
      typeof rule.config.properties !== "object" ||
      Array.isArray(rule.config.properties)
    ) {
      rule.config.properties = {};
    }
    rule.config.properties.contextWindow = value;
  } else {
    data.config.modelConfigRules.providerModelRules.push({
      providerId,
      modelId,
      config: { properties: { contextWindow: value } },
    });
  }
  const backupPath = backupConfigFile(filePath, backupDir, logger);
  writeConfigFile(filePath, data);
  return { ok: true, providerId, modelId, value, path: filePath, backupPath };
}

export function resetContextWindow(options = {}) {
  const { providerId, modelId, backupDir, logger } = options;
  assertProviderModel(providerId, modelId);
  const filePath = options.filePath ?? resolveProviderConfigPath();
  const data = readProviderConfig(filePath);
  const found = findRule(data, providerId, modelId);
  if (!found) {
    return { ok: true, providerId, modelId, changed: false, path: filePath };
  }
  const { rule, list, index } = found;
  const properties = rule?.config?.properties;
  if (!properties || !Object.prototype.hasOwnProperty.call(properties, "contextWindow")) {
    return { ok: true, providerId, modelId, changed: false, path: filePath };
  }
  delete properties.contextWindow;
  if (Object.keys(properties).length === 0) {
    delete rule.config.properties;
  }
  if (rule.config && typeof rule.config === "object" && Object.keys(rule.config).length === 0) {
    list.splice(index, 1);
  }
  const backupPath = backupConfigFile(filePath, backupDir, logger);
  writeConfigFile(filePath, data);
  return { ok: true, providerId, modelId, changed: true, path: filePath, backupPath };
}

export function captureModelSnapshot(options = {}) {
  const { providerId, modelId } = options;
  assertProviderModel(providerId, modelId);
  const filePath = options.filePath ?? resolveProviderConfigPath();
  const data = readProviderConfig(filePath);
  const found = findRule(data, providerId, modelId);
  if (!found) {
    return {
      providerId,
      modelId,
      hadRule: false,
      hadProperties: false,
      hadContextWindow: false,
      originalContextWindow: null,
    };
  }
  const properties = found.rule?.config?.properties;
  const hadProperties = Boolean(
    properties && typeof properties === "object" && !Array.isArray(properties),
  );
  const rawValue = hadProperties ? properties.contextWindow : undefined;
  const hadContextWindow =
    hadProperties &&
    Object.prototype.hasOwnProperty.call(properties, "contextWindow") &&
    Number.isInteger(rawValue) &&
    rawValue > 0;
  return {
    providerId,
    modelId,
    hadRule: true,
    hadProperties,
    hadContextWindow,
    originalContextWindow: hadContextWindow ? rawValue : null,
  };
}

export function restoreModelSnapshot(snapshot, options = {}) {
  if (!snapshot || typeof snapshot !== "object") {
    throw new Error("无效的模型配置快照");
  }
  const { providerId, modelId } = snapshot;
  assertProviderModel(providerId, modelId);
  const filePath = options.filePath ?? resolveProviderConfigPath();
  const backupDir = options.backupDir;
  const logger = options.logger;
  const data = readProviderConfig(filePath);
  const found = findRule(data, providerId, modelId);
  let changed = false;

  if (!snapshot.hadRule) {
    if (found) {
      const rule = found.rule;
      const properties = rule?.config?.properties;
      if (
        properties &&
        typeof properties === "object" &&
        !Array.isArray(properties) &&
        Object.prototype.hasOwnProperty.call(properties, "contextWindow")
      ) {
        delete properties.contextWindow;
        changed = true;
      }
      if (
        rule.config?.properties &&
        typeof rule.config.properties === "object" &&
        !Array.isArray(rule.config.properties) &&
        Object.keys(rule.config.properties).length === 0
      ) {
        delete rule.config.properties;
        changed = true;
      }
      if (
        rule.config &&
        typeof rule.config === "object" &&
        !Array.isArray(rule.config) &&
        Object.keys(rule.config).length === 0
      ) {
        found.list.splice(found.index, 1);
        changed = true;
      }
    }
  } else if (found) {
    const rule = found.rule;
    if (!rule.config || typeof rule.config !== "object" || Array.isArray(rule.config)) {
      rule.config = {};
    }
    if (snapshot.hadContextWindow) {
      if (
        !rule.config.properties ||
        typeof rule.config.properties !== "object" ||
        Array.isArray(rule.config.properties)
      ) {
        rule.config.properties = {};
      }
      if (rule.config.properties.contextWindow !== snapshot.originalContextWindow) {
        rule.config.properties.contextWindow = snapshot.originalContextWindow;
        changed = true;
      }
    } else {
      const properties = rule.config.properties;
      if (
        properties &&
        typeof properties === "object" &&
        !Array.isArray(properties) &&
        Object.prototype.hasOwnProperty.call(properties, "contextWindow")
      ) {
        delete properties.contextWindow;
        changed = true;
        if (Object.keys(properties).length === 0) {
          delete rule.config.properties;
        }
      }
    }
  } else if (snapshot.hadContextWindow) {
    // The rule disappeared while the temporary override was active; recreate a minimal rule.
    data.config.modelConfigRules.providerModelRules.push({
      providerId,
      modelId,
      config: { properties: { contextWindow: snapshot.originalContextWindow } },
    });
    changed = true;
  }

  if (!changed) {
    return { ok: true, changed: false, path: filePath };
  }
  const backupPath = backupConfigFile(filePath, backupDir, logger);
  writeConfigFile(filePath, data);
  return { ok: true, changed: true, path: filePath, backupPath };
}

export function nearestLevelIndex(value) {
  if (!Number.isFinite(value) || value <= 0) return -1;
  let bestIndex = 0;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (let index = 0; index < LEVELS.length; index += 1) {
    const distance = Math.abs(LEVELS[index].value - value);
    if (distance < bestDistance) {
      bestDistance = distance;
      bestIndex = index;
    }
  }
  return bestIndex;
}
