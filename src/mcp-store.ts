import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { migrateDatabase } from "./db-migrations.ts";
import {
  isPlainRecord,
  normalizeOptionalText,
  runWriteTransaction,
} from "./sqlite-helpers.ts";

export type McpToolAccessMode = "all" | "allowlist" | "blocklist";
type McpServerStatus = "unknown" | "ok" | "error";

interface McpCachedTool {
  name: string;
  description?: string | undefined;
  inputSchema?: Record<string, unknown> | undefined;
}

export interface StoredMcpServer {
  id: string;
  name: string;
  url: string;
  authHeaderName: string | null;
  authHeaderValue: string | null;
  enabled: boolean;
  timeoutMs: number;
  toolAccessMode: McpToolAccessMode;
  toolList: string[];
  cachedTools: McpCachedTool[];
  lastStatus: McpServerStatus;
  lastError: string | null;
  lastCheckedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface CreateMcpServerInput {
  name: string;
  url: string;
  authHeaderName?: string | null | undefined;
  authHeaderValue?: string | null | undefined;
  enabled?: boolean | undefined;
  timeoutMs?: number | undefined;
  toolAccessMode?: McpToolAccessMode | undefined;
  toolList?: readonly string[] | undefined;
}

export type UpdateMcpServerInput = Partial<CreateMcpServerInput>;

export type McpDiscoveryResult =
  { ok: true; tools: readonly McpCachedTool[] } | { ok: false; error: string };

export interface McpServerSummary {
  totalCount: number;
  enabledCount: number;
  healthyCount: number;
  errorCount: number;
  cachedToolCount: number;
}

export class McpValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpValidationError";
  }
}

interface McpServerRow {
  id: string;
  name: string;
  url: string;
  auth_header_name: string | null;
  auth_header_value: string | null;
  enabled: number;
  timeout_ms: number;
  tool_access_mode: McpToolAccessMode;
  tool_list_json: string;
  cached_tools_json: string;
  last_status: McpServerStatus;
  last_error: string | null;
  last_checked_at: number | null;
  created_at: number;
  updated_at: number;
}

interface McpServerSummaryRow {
  total_count: number;
  enabled_count: number;
  healthy_count: number;
  error_count: number;
  cached_tool_count: number;
}

type InsertMcpParams = [
  string,
  string,
  string,
  string | null,
  string | null,
  number,
  number,
  McpToolAccessMode,
  string,
  number,
];
type UpdateMcpParams = [
  string,
  string,
  string | null,
  string | null,
  number,
  number,
  McpToolAccessMode,
  string,
  number,
  number,
  string,
];

const DEFAULT_TIMEOUT_MS = 15_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 60_000;
const MAX_NAME_LENGTH = 80;
const MAX_TOOL_LIST_ITEMS = 100;
const HEADER_NAME_REGEX = /^[A-Za-z0-9-]+$/;
const RESERVED_AUTH_HEADER_NAMES = new Set([
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "content-type",
  "accept",
  "mcp-session-id",
  "mcp-protocol-version",
]);
const VALID_ACCESS_MODES = new Set<McpToolAccessMode>([
  "all",
  "allowlist",
  "blocklist",
]);

export function maskSecret(value: string | null): string | null {
  if (!value) return null;
  return value.length <= 6 ? "••••" : `••••${value.slice(-4)}`;
}

function validateName(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_NAME_LENGTH) {
    throw new McpValidationError(
      `Server name must be between 1 and ${MAX_NAME_LENGTH} characters.`,
    );
  }
  return trimmed;
}

function validateUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new McpValidationError(`Invalid MCP server URL: "${raw}".`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new McpValidationError(
      `MCP server URL must use http: or https: (got "${parsed.protocol}").`,
    );
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new McpValidationError(
      "MCP server URL must not contain embedded credentials.",
    );
  }
  return parsed.toString();
}

function validateTimeoutMs(value: number | undefined): number {
  const resolved = value ?? DEFAULT_TIMEOUT_MS;
  if (
    !Number.isInteger(resolved) ||
    resolved < MIN_TIMEOUT_MS ||
    resolved > MAX_TIMEOUT_MS
  ) {
    throw new McpValidationError(
      `timeoutMs must be an integer between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS}.`,
    );
  }
  return resolved;
}

function validateAuthHeaderName(raw: string | null | undefined): string | null {
  const trimmed = normalizeOptionalText(raw);
  if (trimmed === null) return null;
  if (trimmed.length > 128 || !HEADER_NAME_REGEX.test(trimmed)) {
    throw new McpValidationError(
      `Invalid authHeaderName "${raw}": only letters, digits, and hyphens are allowed.`,
    );
  }
  if (RESERVED_AUTH_HEADER_NAMES.has(trimmed.toLowerCase())) {
    throw new McpValidationError(
      `Invalid authHeaderName "${raw}": reserved HTTP/MCP header name cannot be used.`,
    );
  }
  return trimmed;
}

function validateAuthHeaderValue(
  raw: string | null | undefined,
): string | null {
  const trimmed = normalizeOptionalText(raw);
  if (trimmed === null) return null;
  if (/[\r\n]/.test(trimmed)) {
    throw new McpValidationError(
      "authHeaderValue must not contain CR or LF characters.",
    );
  }
  return trimmed;
}

function validateToolAccessMode(
  mode: McpToolAccessMode | undefined,
): McpToolAccessMode {
  const resolved = mode ?? "all";
  if (!VALID_ACCESS_MODES.has(resolved)) {
    throw new McpValidationError(
      `Invalid toolAccessMode "${String(resolved)}". Expected "all", "allowlist", or "blocklist".`,
    );
  }
  return resolved;
}

function validateToolList(list: readonly string[] | undefined): string[] {
  if (!list) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const rawItem of list) {
    const item = rawItem.trim();
    if (item.length === 0 || seen.has(item)) continue;
    seen.add(item);
    result.push(item);
    if (result.length > MAX_TOOL_LIST_ITEMS) {
      throw new McpValidationError(
        `toolList cannot contain more than ${MAX_TOOL_LIST_ITEMS} entries.`,
      );
    }
  }
  return result;
}

function generateServerId(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return `${slug || "mcp"}-${randomBytes(3).toString("hex")}`;
}

function parseJsonStringArray(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

function normalizeCachedTools(
  items: readonly unknown[],
  trimName = true,
): McpCachedTool[] {
  const tools: McpCachedTool[] = [];
  for (const item of items) {
    if (!isPlainRecord(item) || typeof item.name !== "string") continue;
    const name = trimName ? item.name.trim() : item.name;
    if (trimName && name.length === 0) continue;
    const entry: McpCachedTool = { name };
    if (typeof item.description === "string") {
      entry.description = item.description;
    }
    if (isPlainRecord(item.inputSchema)) {
      entry.inputSchema = item.inputSchema;
    }
    tools.push(entry);
  }
  return tools;
}

function parseCachedTools(raw: string): McpCachedTool[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? normalizeCachedTools(parsed, false) : [];
  } catch {
    return [];
  }
}

function validateServerFields(fields: CreateMcpServerInput) {
  const name = validateName(fields.name);
  const url = validateUrl(fields.url);
  const authHeaderName = validateAuthHeaderName(fields.authHeaderName);
  const authHeaderValue = validateAuthHeaderValue(fields.authHeaderValue);
  if (authHeaderValue !== null && authHeaderName === null) {
    throw new McpValidationError(
      "authHeaderName is required when authHeaderValue is provided.",
    );
  }
  return {
    name,
    url,
    authHeaderName,
    authHeaderValue,
    enabled: (fields.enabled ?? true) ? 1 : 0,
    timeoutMs: validateTimeoutMs(fields.timeoutMs),
    toolAccessMode: validateToolAccessMode(fields.toolAccessMode),
    toolListJson: JSON.stringify(validateToolList(fields.toolList)),
  };
}

function mapServerRow(row: McpServerRow): StoredMcpServer {
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    authHeaderName: row.auth_header_name,
    authHeaderValue: row.auth_header_value,
    enabled: row.enabled === 1,
    timeoutMs: row.timeout_ms,
    toolAccessMode: row.tool_access_mode,
    toolList: parseJsonStringArray(row.tool_list_json),
    cachedTools: parseCachedTools(row.cached_tools_json),
    lastStatus: row.last_status,
    lastError: row.last_error,
    lastCheckedAt: row.last_checked_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class McpServerStore {
  private readonly db: Database;
  private readonly getNowMs: () => number;
  private readonly stmts: ReturnType<McpServerStore["prepareStatements"]>;

  constructor(db: Database, getNowMs: () => number = () => Date.now()) {
    this.db = db;
    this.getNowMs = getNowMs;

    this.db.run("PRAGMA foreign_keys = ON;");
    migrateDatabase(this.db);

    this.stmts = this.prepareStatements(db);
  }

  private prepareStatements(db: Database) {
    return {
      selectAll: db.prepare<McpServerRow, []>(
        "SELECT * FROM mcp_servers ORDER BY created_at ASC, id ASC",
      ),
      selectById: db.prepare<McpServerRow, [string]>(
        "SELECT * FROM mcp_servers WHERE id = ?",
      ),
      insert: db.prepare<McpServerRow, InsertMcpParams>(`
        INSERT INTO mcp_servers (
          id, name, url, auth_header_name, auth_header_value,
          enabled, timeout_ms, tool_access_mode, tool_list_json,
          cached_tools_json, last_status, last_error, last_checked_at,
          created_at, updated_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, '[]', 'unknown', NULL, NULL, ?10, ?10)
        RETURNING *
      `),
      update: db.prepare<McpServerRow, UpdateMcpParams>(`
        UPDATE mcp_servers
        SET
          name = ?1, url = ?2, auth_header_name = ?3, auth_header_value = ?4,
          enabled = ?5, timeout_ms = ?6, tool_access_mode = ?7, tool_list_json = ?8,
          cached_tools_json = CASE WHEN ?9 = 1 THEN '[]' ELSE cached_tools_json END,
          last_status = CASE WHEN ?9 = 1 THEN 'unknown' ELSE last_status END,
          last_error = CASE WHEN ?9 = 1 THEN NULL ELSE last_error END,
          last_checked_at = CASE WHEN ?9 = 1 THEN NULL ELSE last_checked_at END,
          updated_at = ?10
        WHERE id = ?11
        RETURNING *
      `),
      delete: db.prepare<never, [string]>(
        "DELETE FROM mcp_servers WHERE id = ?",
      ),
      recordDiscoveryOk: db.prepare<McpServerRow, [string, number, string]>(`
        UPDATE mcp_servers
        SET cached_tools_json = ?1, last_status = 'ok', last_error = NULL,
            last_checked_at = ?2, updated_at = ?2
        WHERE id = ?3 RETURNING *
      `),
      recordDiscoveryErr: db.prepare<McpServerRow, [string, number, string]>(`
        UPDATE mcp_servers
        SET last_status = 'error', last_error = ?1,
            last_checked_at = ?2, updated_at = ?2
        WHERE id = ?3 RETURNING *
      `),
      selectSummary: db.prepare<McpServerSummaryRow, []>(`
        SELECT
          COUNT(*) AS total_count,
          COALESCE(SUM(CASE WHEN enabled = 1 THEN 1 ELSE 0 END), 0) AS enabled_count,
          COALESCE(SUM(CASE WHEN last_status = 'ok' THEN 1 ELSE 0 END), 0) AS healthy_count,
          COALESCE(SUM(CASE WHEN last_status = 'error' THEN 1 ELSE 0 END), 0) AS error_count,
          COALESCE(SUM(
            CASE
              WHEN json_valid(cached_tools_json) AND json_type(cached_tools_json) = 'array'
              THEN (
                SELECT COUNT(*)
                FROM json_each(mcp_servers.cached_tools_json)
                WHERE CASE
                  WHEN json_each.type = 'object' THEN json_type(json_each.value, '$.name')
                END = 'text'
              )
              ELSE 0
            END
          ), 0) AS cached_tool_count
        FROM mcp_servers
      `),
    };
  }

  list(): StoredMcpServer[] {
    return this.stmts.selectAll.all().map(mapServerRow);
  }

  getById(id: string): StoredMcpServer | null {
    const row = this.stmts.selectById.get(id);
    return row ? mapServerRow(row) : null;
  }

  create(input: CreateMcpServerInput): StoredMcpServer {
    const v = validateServerFields(input);
    const now = this.getNowMs();

    return runWriteTransaction(this.db, () => {
      let id = generateServerId(v.name);
      while (this.stmts.selectById.get(id) !== null) {
        id = generateServerId(v.name);
      }

      const created = this.stmts.insert.get(
        id,
        v.name,
        v.url,
        v.authHeaderName,
        v.authHeaderValue,
        v.enabled,
        v.timeoutMs,
        v.toolAccessMode,
        v.toolListJson,
        now,
      );
      if (!created) throw new Error("Failed to read created MCP server.");
      return mapServerRow(created);
    });
  }

  update(id: string, patch: UpdateMcpServerInput): StoredMcpServer | null {
    const now = this.getNowMs();
    return runWriteTransaction(this.db, () => {
      const existing = this.stmts.selectById.get(id);
      if (!existing) return null;

      const resolvedHeaderName =
        patch.authHeaderName !== undefined
          ? patch.authHeaderName
          : existing.auth_header_name;
      const v = validateServerFields({
        name: patch.name ?? existing.name,
        url: patch.url ?? existing.url,
        authHeaderName: resolvedHeaderName,
        authHeaderValue:
          patch.authHeaderValue !== undefined
            ? patch.authHeaderValue
            : normalizeOptionalText(resolvedHeaderName) === null
              ? null
              : existing.auth_header_value,
        enabled: patch.enabled ?? existing.enabled === 1,
        timeoutMs: patch.timeoutMs ?? existing.timeout_ms,
        toolAccessMode: patch.toolAccessMode ?? existing.tool_access_mode,
        toolList:
          patch.toolList ?? parseJsonStringArray(existing.tool_list_json),
      });

      const updated = this.stmts.update.get(
        v.name,
        v.url,
        v.authHeaderName,
        v.authHeaderValue,
        v.enabled,
        v.timeoutMs,
        v.toolAccessMode,
        v.toolListJson,
        v.url !== existing.url ? 1 : 0,
        now,
        id,
      );
      return updated ? mapServerRow(updated) : null;
    });
  }

  delete(id: string): boolean {
    return this.stmts.delete.run(id).changes > 0;
  }

  recordDiscoveryResult(
    id: string,
    result: McpDiscoveryResult,
  ): StoredMcpServer | null {
    const now = this.getNowMs();
    const updated = result.ok
      ? this.stmts.recordDiscoveryOk.get(
          JSON.stringify(normalizeCachedTools(result.tools)),
          now,
          id,
        )
      : this.stmts.recordDiscoveryErr.get(
          normalizeOptionalText(result.error) ?? "Unknown MCP discovery error.",
          now,
          id,
        );
    return updated ? mapServerRow(updated) : null;
  }

  getSummary(): McpServerSummary {
    const row = this.stmts.selectSummary.get();
    return {
      totalCount: row?.total_count ?? 0,
      enabledCount: row?.enabled_count ?? 0,
      healthyCount: row?.healthy_count ?? 0,
      errorCount: row?.error_count ?? 0,
      cachedToolCount: row?.cached_tool_count ?? 0,
    };
  }
}
