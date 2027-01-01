import { queryOptions } from "@tanstack/react-query";

// Crossing an organization boundary always loads a fresh document and query cache.
export const organizationBase = window.location.pathname.match(/^\/organizations\/[^/]+/)?.[0] ?? "";
export const organizationSlug = organizationBase.split("/")[2];

export class ApiError extends Error {
  constructor(
    readonly status: number,
    detail: string,
    readonly field?: string,
  ) {
    super(detail);
  }
}

export async function api<T = void>(path: string, options: { organization?: string; method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path.startsWith("/api/0/") || path.startsWith("/_allauth/") ? path : `/internal${path}`, {
      method: options.method ?? "GET",
      headers: {
        ...(options.body === undefined ? {} : { "Content-Type": "application/json" }),
        ...((options.organization || organizationSlug) ? { "X-Organization": options.organization || organizationSlug! } : {}),
      },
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

export interface SocialMethod { name: string; connected: boolean }

export interface Session {
  social?: SocialMethod[];
  openID?: boolean;
  registration: boolean;
  mail: boolean;
  setup_required: boolean;
  keyOrigin: string;
  organizations: Member["organization"][];
  owned: (Member["organization"] & { sole: boolean; pending: string | null })[];
  canCreate: boolean;
  destination?: string;
  member: Member | null;
}

export interface Member {
  social?: SocialMethod[];
  scoped?: boolean;
  provider?: string;
  account?: string;
  onboarding?: boolean;
  openID?: string;
  passwordless?: boolean;
  connected?: boolean;
  confirmed: boolean;
  mail: boolean;
  operator: boolean;
  openMembership: boolean;
  legacyDebugIDs?: boolean;
  options: import("./preferences").Preferences;
  email: string;
  name: string;
  role: string;
  scopes: string[];
  assignable: string[];
  organization: { name: string; slug: string };
}

export interface Project {
  dataScrubber: boolean;
  dataScrubberDefaults: boolean;
  scrubIPAddresses: boolean;
  filterHealthChecks: boolean;
  scrubEmails: boolean;
  sensitiveFields: string[];
  safeFields: string[];
  id: number;
  name: string;
  slug: string;
  platform: string;
  created_at: string;
  first_event_at: string | null;
  dsn: string;
}

export const projectsQuery = queryOptions({ queryKey: ["projects"], queryFn: ({ signal }) => api<Project[]>("/projects", { signal }) });

export type Status = "unresolved" | "resolved" | "ignored";

export interface IssueCommit {
  id: string;
  message: string;
  authorName: string;
  version?: string;
  match?: string;
}

export type Assignee = { type: "team"; id: string; slug: string } | { type: "user"; id: string; email: string };

export interface Issue {
  assignedTo: Assignee | null;
  assignments?: { actor: string; assignee: string; at: string }[];
  fixes?: IssueCommit[];
  stats: Partial<Record<"24h" | "14d", [number, number][]>>;
  numComments: number;
  shortId: string;
  moving?: boolean;
  id: number;
  title: string;
  culprit: string;
  level: string;
  status: Status;
  statusDetails?: { inRelease?: string; inNextRelease?: boolean };
  project: { name: string; slug: string };
  event_count: number;
  first_seen: string;
  last_seen: string;
  /** The time of the event that opened the resolved issue again. */
  regressed_at: string | null;
}

export interface IssuePage {
  direct?: boolean;
  issues: Issue[];
  previous: string;
  next: string;
}

export interface Token {
  id: number;
  name: string;
  scopes: string[];
  created_at: string;
}

export interface NewToken extends Token {
  token: string;
}

export interface Release {
  id: number;
  version: string;
  ref: string | null;
  created_at: string;
  released_at: string | null;
  projects: { name: string; slug: string }[];
}

export interface ReleasePage {
  releases: Release[];
  previous: string;
  next: string;
}

export interface Recipient {
  kind: "members" | "webhook" | "email" | "slack" | "discord" | "googlechat" | "teams" | "ntfy" | "zulip" | "feishu";
  zulip?: { email: string; key: string; channel: string };
  address: string;
  /** Tags that the alert shows too. */
  tags: string[];
}

export interface AlertRule {
  id: number;
  name: string;
  project: { name: string; slug: string };
  uptime: boolean;
  quantity: number;
  minutes: number;
  environments: string[];
  recipients: Recipient[];
  last_alert_at: string | null;
  /** A recipient did not get the last alert. */
  failed: boolean;
}

export interface Alert {
  id: number;
  created_at: string;
  issue_count: number;
  /** The first issues. */
  issues: { id: number; title: string; monitor?: number }[];
  deliveries: { id: string; kind: string; address: string; attempts: number; next_attempt_at: string | null; delivered_at: string | null; problem: string }[];
}

export interface Field {
  key: string;
  value: string;
}

export interface Frame {
  source_url?: string;
  file: string;
  path: string;
  module: string;
  function: string;
  line: number;
  column: number;
  in_app: boolean;
  before: string[] | null;
  code: string;
  after: string[] | null;
  vars: Field[] | null;
  /** The place in the minified file, if the others come from a source map. */
  generated: string;
  /** Why a minified frame has no source code. */
  problem: string;
}

export interface Exception {
  type: string;
  value: string;
  mechanism: string;
  handled: boolean | null;
  frames: Frame[] | null;
}

export interface Breadcrumb {
  timestamp: string | null;
  type: string;
  category: string;
  level: string;
  message: string;
  data: Field[] | null;
}

export interface HttpRequest {
  method: string;
  url: string;
  query: Field[] | null;
  headers: Field[] | null;
  cookies: Field[] | null;
  env: Field[] | null;
  data: string;
}

export interface Report {
  id: string;
  project: string;
  issue: number | null;
  title: string | null;
  name: string;
  email: string;
  message: string;
  created: string;
}

export interface Event {
  trace?: string;
  transactions?: {slug: string; id: string; title: string}[];
  commits?: IssueCommit[];
  suggestedUsers?: string[];
  report: Report | null;
  id: string;
  received_at: string;
  first: string;
  previous: string;
  next: string;
  last: string;
  level: string;
  message: string;
  timestamp: string | null;
  platform: string;
  sdk: string;
  exceptions: Exception[] | null;
  breadcrumbs: Breadcrumb[] | null;
  tags: Field[] | null;
  user: Field[] | null;
  request: HttpRequest | null;
  contexts: { name: string; fields: Field[] }[] | null;
  csp: Field[] | null;
  extra: Field[] | null;
  packages: Field[] | null;
}
