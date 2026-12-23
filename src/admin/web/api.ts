import type { RuntimeSettings } from "../settings-store.ts";
import type {
  AdminClearProactiveTriggersResponse,
  AdminClearThreadResponse,
  AdminCompactThreadResponse,
  AdminErrorResponse,
  AdminKarmaListResponse,
  AdminKarmaUserDetailResponse,
  AdminMcpServerCreateInput,
  AdminMcpServerResponse,
  AdminMcpServersResponse,
  AdminMcpServerUpdateInput,
  AdminModelEndpointsResponse,
  AdminModelsResponse,
  AdminProactiveTriggersResponse,
  AdminReapplyGroupSettingsResponse,
  AdminRemindersResponse,
  AdminSettingsResponse,
  AdminStateResponse,
  AdminThreadDetailResponse,
  AdminThreadsResponse,
} from "../types.ts";
import { getTelegramInitData } from "./tg.ts";

export class ApiError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  readonly fieldErrors: Record<string, string> | undefined;

  constructor(
    status: number,
    message: string,
    code?: string,
    fieldErrors?: Record<string, string>,
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.fieldErrors = fieldErrors;
  }
}

async function requestJson<T>(
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<T> {
  const initData = getTelegramInitData();
  if (!initData) {
    throw new ApiError(
      401,
      "This admin panel must be launched from the Vesper Agent bot inside Telegram.",
      "missing_init_data",
    );
  }

  const headers: Record<string, string> = {
    Authorization: `tma ${initData}`,
  };
  const requestInit: RequestInit = {
    method: init.method ?? "GET",
    headers,
  };
  if (init.body !== undefined) {
    headers["Content-Type"] = "application/json";
    requestInit.body = JSON.stringify(init.body);
  }

  const response = await fetch(path, requestInit);

  let parsed: unknown = null;
  try {
    parsed = await response.json();
  } catch {
    // Non-JSON error body
  }

  if (!response.ok) {
    const errBody =
      typeof parsed === "object" && parsed !== null
        ? (parsed as Partial<AdminErrorResponse>)
        : {};
    throw new ApiError(
      response.status,
      errBody.error ?? `Request failed with status ${response.status}.`,
      errBody.code,
      errBody.fieldErrors,
    );
  }

  return parsed as T;
}

export const adminApi = {
  getState(): Promise<AdminStateResponse> {
    return requestJson<AdminStateResponse>("./api/state");
  },

  listModels(): Promise<AdminModelsResponse> {
    return requestJson<AdminModelsResponse>("./api/models");
  },

  listTranscriptionModels(options?: {
    refresh?: boolean | undefined;
  }): Promise<AdminModelsResponse> {
    const query = options?.refresh ? "?refresh=1" : "";
    return requestJson<AdminModelsResponse>(
      `./api/models/transcription${query}`,
    );
  },

  listModelEndpoints(
    model: string,
    options?: { refresh?: boolean | undefined },
  ): Promise<AdminModelEndpointsResponse> {
    const params = new URLSearchParams({ model });
    if (options?.refresh) {
      params.set("refresh", "1");
    }
    return requestJson<AdminModelEndpointsResponse>(
      `./api/models/endpoints?${params.toString()}`,
    );
  },

  updateSettings(
    patch: Partial<RuntimeSettings>,
  ): Promise<AdminSettingsResponse> {
    return requestJson<AdminSettingsResponse>("./api/settings", {
      method: "PATCH",
      body: patch,
    });
  },

  resetSettings(keys?: readonly string[]): Promise<AdminSettingsResponse> {
    return requestJson<AdminSettingsResponse>("./api/settings/reset", {
      method: "POST",
      body: keys ? { keys } : {},
    });
  },

  listThreads(): Promise<AdminThreadsResponse> {
    return requestJson<AdminThreadsResponse>("./api/threads");
  },

  getThreadDetail(threadKey: string): Promise<AdminThreadDetailResponse> {
    return requestJson<AdminThreadDetailResponse>(
      `./api/threads/${encodeURIComponent(threadKey)}`,
    );
  },

  compactThread(threadKey: string): Promise<AdminCompactThreadResponse> {
    return requestJson<AdminCompactThreadResponse>(
      `./api/threads/${encodeURIComponent(threadKey)}/compact`,
      { method: "POST" },
    );
  },

  clearThread(threadKey: string): Promise<AdminClearThreadResponse> {
    return requestJson<AdminClearThreadResponse>(
      `./api/threads/${encodeURIComponent(threadKey)}/clear`,
      { method: "POST" },
    );
  },

  reapplyGroupSettings(): Promise<AdminReapplyGroupSettingsResponse> {
    return requestJson<AdminReapplyGroupSettingsResponse>(
      "./api/bot/reapply-group-settings",
      { method: "POST" },
    );
  },

  getKarma(): Promise<AdminKarmaListResponse> {
    return requestJson<AdminKarmaListResponse>("./api/karma");
  },

  getKarmaModels(options?: {
    refresh?: boolean | undefined;
  }): Promise<AdminModelsResponse> {
    const query = options?.refresh ? "?refresh=1" : "";
    return requestJson<AdminModelsResponse>(`./api/karma/models${query}`);
  },

  getKarmaUserDetail(userId: number): Promise<AdminKarmaUserDetailResponse> {
    return requestJson<AdminKarmaUserDetailResponse>(
      `./api/karma/users/${userId}`,
    );
  },

  adjustKarmaUser(
    userId: number,
    body: {
      delta?: number | undefined;
      score?: number | undefined;
      unblock?: boolean | undefined;
      note?: string | undefined;
    },
  ): Promise<AdminKarmaUserDetailResponse> {
    return requestJson<AdminKarmaUserDetailResponse>(
      `./api/karma/users/${userId}/adjust`,
      { method: "POST", body },
    );
  },

  resetKarmaUser(
    userId: number,
    body?: { note?: string | undefined },
  ): Promise<AdminKarmaUserDetailResponse> {
    return requestJson<AdminKarmaUserDetailResponse>(
      `./api/karma/users/${userId}/reset`,
      { method: "POST", body: body ?? {} },
    );
  },

  listMcpServers(): Promise<AdminMcpServersResponse> {
    return requestJson<AdminMcpServersResponse>("./api/mcp/servers");
  },

  createMcpServer(
    input: AdminMcpServerCreateInput,
  ): Promise<AdminMcpServerResponse> {
    return requestJson<AdminMcpServerResponse>("./api/mcp/servers", {
      method: "POST",
      body: input,
    });
  },

  updateMcpServer(
    id: string,
    patch: AdminMcpServerUpdateInput,
  ): Promise<AdminMcpServerResponse> {
    return requestJson<AdminMcpServerResponse>(
      `./api/mcp/servers/${encodeURIComponent(id)}`,
      { method: "PATCH", body: patch },
    );
  },

  deleteMcpServer(id: string): Promise<{ deleted: boolean }> {
    return requestJson<{ deleted: boolean }>(
      `./api/mcp/servers/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    );
  },

  testMcpServer(id: string): Promise<AdminMcpServerResponse> {
    return requestJson<AdminMcpServerResponse>(
      `./api/mcp/servers/${encodeURIComponent(id)}/test`,
      { method: "POST" },
    );
  },

  listReminders(): Promise<AdminRemindersResponse> {
    return requestJson<AdminRemindersResponse>("./api/reminders");
  },

  cancelReminder(id: number): Promise<{ cancelled: boolean }> {
    return requestJson<{ cancelled: boolean }>(`./api/reminders/${id}`, {
      method: "DELETE",
    });
  },

  getProactiveTriggers(options?: {
    limit?: number | undefined;
    triggeredOnly?: boolean | undefined;
  }): Promise<AdminProactiveTriggersResponse> {
    const params = new URLSearchParams();
    if (options?.limit !== undefined) {
      params.set("limit", String(options.limit));
    }
    if (options?.triggeredOnly) {
      params.set("triggeredOnly", "1");
    }
    const query = params.toString();
    return requestJson<AdminProactiveTriggersResponse>(
      `./api/proactive/triggers${query ? `?${query}` : ""}`,
    );
  },

  clearProactiveTriggers(): Promise<AdminClearProactiveTriggersResponse> {
    return requestJson<AdminClearProactiveTriggersResponse>(
      "./api/proactive/triggers",
      {
        method: "DELETE",
      },
    );
  },
};
