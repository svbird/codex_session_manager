import path from "node:path";

export function getDefaultCodexHome(env: NodeJS.ProcessEnv = process.env): string {
  if (env.CODEX_HOME && env.CODEX_HOME.trim().length > 0) {
    return path.resolve(env.CODEX_HOME);
  }

  const profile = env.USERPROFILE ?? env.HOME;
  if (!profile) {
    return path.resolve(".codex");
  }

  return path.join(profile, ".codex");
}

export function resolveCodexHome(input?: string): string {
  return path.resolve(input ?? getDefaultCodexHome());
}
