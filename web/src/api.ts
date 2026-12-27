import { queryOptions } from "@tanstack/react-query";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    detail: string,
    readonly field?: string,
  ) {
    super(detail);
  }
}

export async function api<T = void>(path: string, options: { method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/internal${path}`, {
      method: options.method ?? "GET",
      headers: options.body === undefined ? undefined : { "Content-Type": "application/json" },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: options.signal,
    });
  } catch (error) {
    if (options.signal?.aborted) throw error;
    throw new ApiError(0, "Cannot reach the server. Check your connection and try again");
  }
  if (response.status === 204) return undefined as T;
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new ApiError(response.status, body?.detail ?? `The server answered ${response.status}`, body?.field);
  return body as T;
}

export interface Session {
  setup_required: boolean;
  member: Member | null;
}

export interface Member {
  email: string;
  name: string;
  role: string;
  organization: { name: string; slug: string };
}

export interface Project {
  id: number;
  name: string;
  slug: string;
  platform: string;
  created_at: string;
  first_event_at: string | null;
  dsn: string;
}

export const projectsQuery = queryOptions({ queryKey: ["projects"], queryFn: ({ signal }) => api<Project[]>("/projects", { signal }) });

export interface Issue {
  id: number;
  title: string;
  culprit: string;
  level: string;
  project: { name: string; slug: string };
  event_count: number;
  first_seen: string;
  last_seen: string;
}
