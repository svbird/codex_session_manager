export function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function asBoolean(value: unknown): boolean | undefined {
  if (typeof value === "boolean") {
    return value;
  }

  if (typeof value === "number") {
    return value !== 0;
  }

  return undefined;
}

export function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function normalizeThreadId(id: string): string {
  return id.replace(/^thread_/, "");
}

export function preferDefined<T>(current: T | undefined, next: T | undefined): T | undefined {
  return current ?? next;
}

export function uniquePush<T>(items: T[], item: T): void {
  if (!items.includes(item)) {
    items.push(item);
  }
}
