import type { Database } from "bun:sqlite";

export function ensureColumns(
  db: Database,
  table: string,
  columns: readonly { name: string; definition: string }[],
): void {
  const existing = new Set(
    db
      .prepare<{ name: string }, []>(`PRAGMA table_info(${table})`)
      .all()
      .map((col) => col.name),
  );
  for (const { name, definition } of columns) {
    if (!existing.has(name)) {
      db.run(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition};`);
    }
  }
}

export function normalizeOptionalText(
  value: string | null | undefined,
): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

export function truncateCodePoints(
  text: string,
  maxCodePoints: number,
): string {
  const codePoints = Array.from(text);
  return codePoints.length <= maxCodePoints
    ? text
    : codePoints.slice(0, maxCodePoints).join("");
}

export function clampInt(
  value: number | undefined,
  min: number,
  max: number,
  fallback: number,
): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  const clamped = Math.min(max, Math.max(min, Math.trunc(value)));
  return clamped === 0 ? 0 : clamped;
}

export function isPlainRecord(
  value: unknown,
): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function groupBy<T, K>(
  items: readonly T[],
  keyFn: (item: T) => K,
): Map<K, T[]> {
  const grouped = new Map<K, T[]>();
  for (const item of items) {
    const key = keyFn(item);
    const list = grouped.get(key);
    if (list) list.push(item);
    else grouped.set(key, [item]);
  }
  return grouped;
}
