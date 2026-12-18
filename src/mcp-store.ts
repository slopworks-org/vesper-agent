import type { Database, Statement } from "bun:sqlite";
import { randomBytes } from "node:crypto";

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

export interface UpdateMcpServerInput {
  name?: string | undefined;
  url?: string | undefined;
  authHeaderName?: string | null | undefined;
  authHeaderValue?: string | null | undefined;
  enabled?: boolean | undefined;
  timeoutMs?: number | undefined;
  toolAccessMode?: McpToolAccessMode | undefined;
  toolList?: readonly string[] | undefined;
}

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
  if (value === null || value.length === 0) {
    return null;
  }
  if (value.length <= 6) {
    return "••••";
  }
  return `••••${value.slice(-4)}`;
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
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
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
  if (raw === null || raw === undefined) {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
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
  if (raw === null || raw === undefined) {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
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
  if (!list) {
    return [];
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const rawItem of list) {
    const item = rawItem.trim();
    if (item.length === 0 || seen.has(item)) {
      continue;
    }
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
  const prefix = slug.length > 0 ? slug : "mcp";
  const suffix = randomBytes(3).toString("hex");
  return `${prefix}-${suffix}`;
}

function parseJsonStringArray(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    return [];
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseCachedTools(raw: string): McpCachedTool[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    const tools: McpCachedTool[] = [];
    for (const item of parsed) {
      if (!isPlainRecord(item) || typeof item.name !== "string") {
        continue;
      }
      const entry: McpCachedTool = { name: item.name };
      if (typeof item.description === "string") {
        entry.description = item.description;
      }
      if (isPlainRecord(item.inputSchema)) {
        entry.inputSchema = item.inputSchema;
      }
      tools.push(entry);
    }
    return tools;
  } catch {
    return [];
  }
}

function normalizeCachedTools(
  tools: readonly McpCachedTool[],
): McpCachedTool[] {
  const normalized: McpCachedTool[] = [];
  for (const item of tools) {
    const name = item.name.trim();
    if (name.length === 0) {
      continue;
    }
    const entry: McpCachedTool = { name };
    if (item.description !== undefined) {
      entry.description = item.description;
    }
    if (item.inputSchema !== undefined && isPlainRecord(item.inputSchema)) {
      entry.inputSchema = item.inputSchema;
    }
    normalized.push(entry);
  }
  return normalized;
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

  private readonly selectAllStmt: Statement<McpServerRow, []>;
  private readonly selectByIdStmt: Statement<McpServerRow, [string]>;
  private readonly insertStmt: Statement<
    never,
    [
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
      number,
    ]
  >;
  private readonly updateStmt: Statement<
    never,
    [
      string,
      string,
      string | null,
      string | null,
      number,
      number,
      McpToolAccessMode,
      string,
      number,
      string,
    ]
  >;
  private readonly updateResetDiscoveryStmt: Statement<
    never,
    [
      string,
      string,
      string | null,
      string | null,
      number,
      number,
      McpToolAccessMode,
      string,
      number,
      string,
    ]
  >;
  private readonly deleteStmt: Statement<never, [string]>;
  private readonly recordDiscoveryOkStmt: Statement<
    never,
    [string, number, number, string]
  >;
  private readonly recordDiscoveryErrStmt: Statement<
    never,
    [string, number, number, string]
  >;

  constructor(db: Database, getNowMs: () => number = () => Date.now()) {
    this.db = db;
    this.getNowMs = getNowMs;

    this.db.run(`
      CREATE TABLE IF NOT EXISTS mcp_servers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        url TEXT NOT NULL,
        auth_header_name TEXT,
        auth_header_value TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        timeout_ms INTEGER NOT NULL DEFAULT 15000,
        tool_access_mode TEXT NOT NULL DEFAULT 'all' CHECK(tool_access_mode IN ('all', 'allowlist', 'blocklist')),
        tool_list_json TEXT NOT NULL DEFAULT '[]',
        cached_tools_json TEXT NOT NULL DEFAULT '[]',
        last_status TEXT NOT NULL DEFAULT 'unknown' CHECK(last_status IN ('unknown', 'ok', 'error')),
        last_error TEXT,
        last_checked_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);

    this.selectAllStmt = this.db.prepare(
      "SELECT * FROM mcp_servers ORDER BY created_at ASC, id ASC",
    );
    this.selectByIdStmt = this.db.prepare(
      "SELECT * FROM mcp_servers WHERE id = ?",
    );
    this.insertStmt = this.db.prepare(`
      INSERT INTO mcp_servers (
        id,
        name,
        url,
        auth_header_name,
        auth_header_value,
        enabled,
        timeout_ms,
        tool_access_mode,
        tool_list_json,
        cached_tools_json,
        last_status,
        last_error,
        last_checked_at,
        created_at,
        updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', 'unknown', NULL, NULL, ?, ?)
    `);
    this.updateStmt = this.db.prepare(`
      UPDATE mcp_servers
      SET
        name = ?,
        url = ?,
        auth_header_name = ?,
        auth_header_value = ?,
        enabled = ?,
        timeout_ms = ?,
        tool_access_mode = ?,
        tool_list_json = ?,
        updated_at = ?
      WHERE id = ?
    `);
    this.updateResetDiscoveryStmt = this.db.prepare(`
      UPDATE mcp_servers
      SET
        name = ?,
        url = ?,
        auth_header_name = ?,
        auth_header_value = ?,
        enabled = ?,
        timeout_ms = ?,
        tool_access_mode = ?,
        tool_list_json = ?,
        cached_tools_json = '[]',
        last_status = 'unknown',
        last_error = NULL,
        last_checked_at = NULL,
        updated_at = ?
      WHERE id = ?
    `);
    this.deleteStmt = this.db.prepare("DELETE FROM mcp_servers WHERE id = ?");
    this.recordDiscoveryOkStmt = this.db.prepare(`
      UPDATE mcp_servers
      SET
        cached_tools_json = ?,
        last_status = 'ok',
        last_error = NULL,
        last_checked_at = ?,
        updated_at = ?
      WHERE id = ?
    `);
    this.recordDiscoveryErrStmt = this.db.prepare(`
      UPDATE mcp_servers
      SET
        last_status = 'error',
        last_error = ?,
        last_checked_at = ?,
        updated_at = ?
      WHERE id = ?
    `);
  }

  list(): StoredMcpServer[] {
    return this.selectAllStmt.all().map(mapServerRow);
  }

  getById(id: string): StoredMcpServer | null {
    const row = this.selectByIdStmt.get(id);
    return row ? mapServerRow(row) : null;
  }

  create(input: CreateMcpServerInput): StoredMcpServer {
    const name = validateName(input.name);
    const url = validateUrl(input.url);
    const authHeaderName = validateAuthHeaderName(input.authHeaderName);
    const authHeaderValue = validateAuthHeaderValue(input.authHeaderValue);
    if (authHeaderValue !== null && authHeaderName === null) {
      throw new McpValidationError(
        "authHeaderName is required when authHeaderValue is provided.",
      );
    }
    const enabled = input.enabled ?? true;
    const timeoutMs = validateTimeoutMs(input.timeoutMs);
    const toolAccessMode = validateToolAccessMode(input.toolAccessMode);
    const toolList = validateToolList(input.toolList);
    const now = this.getNowMs();

    return this.db.transaction(() => {
      let id = generateServerId(name);
      while (this.selectByIdStmt.get(id) !== null) {
        id = generateServerId(name);
      }

      this.insertStmt.run(
        id,
        name,
        url,
        authHeaderName,
        authHeaderValue,
        enabled ? 1 : 0,
        timeoutMs,
        toolAccessMode,
        JSON.stringify(toolList),
        now,
        now,
      );

      const created = this.selectByIdStmt.get(id);
      if (!created) {
        throw new Error("Failed to read created MCP server.");
      }
      return mapServerRow(created);
    })();
  }

  update(id: string, patch: UpdateMcpServerInput): StoredMcpServer | null {
    const now = this.getNowMs();

    return this.db.transaction(() => {
      const existing = this.selectByIdStmt.get(id);
      if (!existing) {
        return null;
      }

      const name =
        patch.name !== undefined ? validateName(patch.name) : existing.name;
      const url =
        patch.url !== undefined ? validateUrl(patch.url) : existing.url;
      const authHeaderName =
        patch.authHeaderName !== undefined
          ? validateAuthHeaderName(patch.authHeaderName)
          : existing.auth_header_name;

      let authHeaderValue: string | null;
      if (patch.authHeaderValue === undefined) {
        authHeaderValue =
          authHeaderName === null ? null : existing.auth_header_value;
      } else {
        authHeaderValue = validateAuthHeaderValue(patch.authHeaderValue);
      }

      if (authHeaderValue !== null && authHeaderName === null) {
        throw new McpValidationError(
          "authHeaderName is required when authHeaderValue is provided.",
        );
      }

      const enabled =
        patch.enabled !== undefined ? patch.enabled : existing.enabled === 1;
      const timeoutMs =
        patch.timeoutMs !== undefined
          ? validateTimeoutMs(patch.timeoutMs)
          : existing.timeout_ms;
      const toolAccessMode =
        patch.toolAccessMode !== undefined
          ? validateToolAccessMode(patch.toolAccessMode)
          : existing.tool_access_mode;
      const toolList =
        patch.toolList !== undefined
          ? validateToolList(patch.toolList)
          : parseJsonStringArray(existing.tool_list_json);

      const stmt =
        url !== existing.url ? this.updateResetDiscoveryStmt : this.updateStmt;
      stmt.run(
        name,
        url,
        authHeaderName,
        authHeaderValue,
        enabled ? 1 : 0,
        timeoutMs,
        toolAccessMode,
        JSON.stringify(toolList),
        now,
        id,
      );

      const updated = this.selectByIdStmt.get(id);
      return updated ? mapServerRow(updated) : null;
    })();
  }

  delete(id: string): boolean {
    const result = this.deleteStmt.run(id);
    return result.changes > 0;
  }

  recordDiscoveryResult(
    id: string,
    result: McpDiscoveryResult,
  ): StoredMcpServer | null {
    const now = this.getNowMs();

    return this.db.transaction(() => {
      const existing = this.selectByIdStmt.get(id);
      if (!existing) {
        return null;
      }

      if (result.ok) {
        const normalized = normalizeCachedTools(result.tools);
        this.recordDiscoveryOkStmt.run(
          JSON.stringify(normalized),
          now,
          now,
          id,
        );
      } else {
        const message = result.error.trim() || "Unknown MCP discovery error.";
        this.recordDiscoveryErrStmt.run(message, now, now, id);
      }

      const updated = this.selectByIdStmt.get(id);
      return updated ? mapServerRow(updated) : null;
    })();
  }

  getSummary(): McpServerSummary {
    const servers = this.list();
    let enabledCount = 0;
    let healthyCount = 0;
    let errorCount = 0;
    let cachedToolCount = 0;

    for (const server of servers) {
      if (server.enabled) {
        enabledCount++;
      }
      if (server.lastStatus === "ok") {
        healthyCount++;
      } else if (server.lastStatus === "error") {
        errorCount++;
      }
      cachedToolCount += server.cachedTools.length;
    }

    return {
      totalCount: servers.length,
      enabledCount,
      healthyCount,
      errorCount,
      cachedToolCount,
    };
  }
}
