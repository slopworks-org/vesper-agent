type LogLevel = "debug" | "info" | "warn" | "error";
export type LogFormat = "json" | "pretty";

export type LogFields = Record<string, unknown>;

export interface LogRecord {
  level: LogLevel;
  msg: string;
  fields?: LogFields | undefined;
  now?: Date | undefined;
}

export interface Logger {
  debug: (msg: string, fields?: LogFields) => void;
  info: (msg: string, fields?: LogFields) => void;
  warn: (msg: string, fields?: LogFields) => void;
  error: (msg: string, fields?: LogFields) => void;
}

const PRETTY_VALUE_MAX = 2048;

function renderPrettyValue(value: unknown): string {
  if (value === null) {
    return "null";
  }
  let rendered: string;
  if (typeof value === "string") {
    rendered = /\s|"/.test(value) ? JSON.stringify(value) : value;
  } else if (typeof value === "number" || typeof value === "boolean") {
    rendered = String(value);
  } else {
    try {
      rendered = JSON.stringify(value);
    } catch {
      rendered = String(value);
    }
  }
  if (rendered.length <= PRETTY_VALUE_MAX) {
    return rendered;
  }
  return `${rendered.slice(0, PRETTY_VALUE_MAX)}…`;
}

export function formatLog(record: LogRecord, format: LogFormat): string {
  const ts = (record.now ?? new Date()).toISOString();
  const fields = record.fields ?? {};

  if (format === "json") {
    const payload: Record<string, unknown> = {
      ts,
      level: record.level,
      msg: record.msg,
    };
    for (const [key, value] of Object.entries(fields)) {
      if (value !== undefined) {
        payload[key] = value;
      }
    }
    return JSON.stringify(payload);
  }

  const parts = [`[${ts}]`, record.level.toUpperCase(), record.msg];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) {
      continue;
    }
    parts.push(`${key}=${renderPrettyValue(value)}`);
  }
  return parts.join(" ");
}

function emitLog(record: LogRecord, format: LogFormat): void {
  const line = formatLog(record, format);
  if (record.level === "error" || record.level === "warn") {
    console.error(line);
  } else {
    console.log(line);
  }
}

export function resolveLogFormat(
  env: Record<string, string | undefined>,
): LogFormat {
  const raw = env.LOG_FORMAT?.trim();
  if (raw) {
    if (raw !== "json" && raw !== "pretty") {
      throw new Error(
        `Invalid LOG_FORMAT: expected "json" or "pretty", got "${raw}".`,
      );
    }
    return raw;
  }
  return env.NODE_ENV?.trim() === "production" ? "json" : "pretty";
}

export function serializeError(error: unknown): LogFields {
  if (error instanceof Error) {
    return {
      error: error.message,
      errorName: error.name,
    };
  }
  return {
    error: String(error),
  };
}

export function createLogger(
  format: LogFormat,
  sink: (record: LogRecord, format: LogFormat) => void = emitLog,
): Logger {
  const log = (level: LogLevel, msg: string, fields?: LogFields): void => {
    sink({ level, msg, fields }, format);
  };
  return {
    debug: (msg, fields) => log("debug", msg, fields),
    info: (msg, fields) => log("info", msg, fields),
    warn: (msg, fields) => log("warn", msg, fields),
    error: (msg, fields) => log("error", msg, fields),
  };
}
