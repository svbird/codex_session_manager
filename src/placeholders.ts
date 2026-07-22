import type { CliPlaceholderResult } from "./types.js";

export function createPlaceholderResult(command: string, codexHome: string): CliPlaceholderResult {
  return {
    command,
    codexHome,
    readOnly: true,
    implemented: false,
    message: `${command} is a Run 1 placeholder. No Codex files were read or written.`
  };
}

export function printPlaceholder(command: string, codexHome: string, json = false): void {
  const result = createPlaceholderResult(command, codexHome);
  if (json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }

  process.stdout.write(`${result.message}\nCodex home: ${result.codexHome}\n`);
}
