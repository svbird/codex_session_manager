import fs from "node:fs/promises";
import * as TOML from "@iarna/toml";
import type { ProjectRecord, ProviderRecord, ScanWarning } from "./types.js";
import { asBoolean, asString } from "./utils.js";

interface TomlObject {
  [key: string]: unknown;
}

function isObject(value: unknown): value is TomlObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function readConfigToml(configPath: string): Promise<{
  providers: ProviderRecord[];
  projects: ProjectRecord[];
  warnings: ScanWarning[];
}> {
  let text: string;
  try {
    text = await fs.readFile(configPath, "utf8");
  } catch {
    return { providers: [], projects: [], warnings: [] };
  }

  let parsed: unknown;
  try {
    parsed = TOML.parse(text);
  } catch (error) {
    return {
      providers: [],
      projects: [],
      warnings: [
        {
          code: "config_toml_parse_failed",
          message: error instanceof Error ? error.message : "Failed to parse config.toml.",
          filePath: configPath
        }
      ]
    };
  }

  if (!isObject(parsed)) {
    return { providers: [], projects: [], warnings: [] };
  }

  const defaultProvider = asString(parsed.model_provider);
  const modelProviders = isObject(parsed.model_providers) ? parsed.model_providers : {};
  const providers = Object.entries(modelProviders).map(([name, value]) => {
    const provider = isObject(value) ? value : {};
    return {
      name,
      baseUrl: asString(provider.base_url) ?? asString(provider.baseUrl),
      envKey: asString(provider.env_key) ?? asString(provider.envKey),
      wireApi: asString(provider.wire_api) ?? asString(provider.wireApi),
      isDefault: name === defaultProvider,
      source: "config" as const
    };
  });

  const rawProjects = isObject(parsed.projects) ? parsed.projects : {};
  const projects = Object.entries(rawProjects).map(([projectPath, value]) => {
    const project = isObject(value) ? value : {};
    return {
      path: projectPath,
      trusted: asBoolean(project.trusted),
      source: "config" as const
    };
  });

  return { providers, projects, warnings: [] };
}
