#!/usr/bin/env node
import path from "node:path";
import process from "node:process";
import {
  LEVELS,
  formatTokens,
  getContextWindowOverride,
  listContextWindowOverrides,
  resetContextWindow,
  resolveProviderConfigPath,
  setContextWindow,
} from "../extension/config-adapter.mjs";

function usage() {
  console.log(`用法:
  node bin/context-window.mjs list   [--config <provider_config.json>]
  node bin/context-window.mjs get    <providerId> <modelId> [--config <path>]
  node bin/context-window.mjs set    <providerId> <modelId> <value> [--config <path>]
  node bin/context-window.mjs reset  <providerId> <modelId> [--config <path>]

value 可以是 token 数（如 256000）或档位标签（64K/128K/256K/512K/1M）。
档位: ${LEVELS.map((level) => `${level.label}=${level.value}`).join(", ")}`);
}

function parseValue(raw) {
  const trimmed = String(raw ?? "").trim();
  const matched = LEVELS.find((level) => level.label.toLowerCase() === trimmed.toLowerCase());
  if (matched) return matched.value;
  const numeric = Number(trimmed);
  if (Number.isInteger(numeric) && numeric > 0) return numeric;
  throw new Error(`无效的上下文窗口值: ${raw}`);
}

function main() {
  const args = process.argv.slice(2);
  let configPath = null;
  const positional = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--config") {
      configPath = args[index + 1];
      index += 1;
    } else if (arg === "--help" || arg === "-h") {
      usage();
      return;
    } else {
      positional.push(arg);
    }
  }
  const filePath = configPath || resolveProviderConfigPath();
  const command = positional[0];
  try {
    if (command === "list") {
      console.log(JSON.stringify(listContextWindowOverrides({ filePath }), null, 2));
      return;
    }
    if (command === "get") {
      const [, providerId, modelId] = positional;
      const value = getContextWindowOverride(providerId, modelId, { filePath });
      console.log(JSON.stringify({ providerId, modelId, contextWindow: value, label: value ? formatTokens(value) : null }, null, 2));
      return;
    }
    if (command === "set") {
      const [, providerId, modelId, rawValue] = positional;
      const value = parseValue(rawValue);
      const result = setContextWindow({ providerId, modelId, value, filePath });
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    if (command === "reset") {
      const [, providerId, modelId] = positional;
      const result = resetContextWindow({ providerId, modelId, filePath });
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    usage();
    process.exitCode = command ? 1 : 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

main();
