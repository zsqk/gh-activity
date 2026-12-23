import type { ZodType } from "zod";
import {
  DEFAULT_API_BASE_URL,
  DEFAULT_GRAPHQL_URL,
  DEFAULT_USER_AGENT,
  GITHUB_API_VERSION,
} from "./constants.ts";
import {
  GitHubApiError,
  type GraphQLErrorItem,
  type RateLimitInfo,
} from "./errors.ts";

export interface GitHubHttpClientOptions {
  token: string;
  apiBaseUrl?: string;
  graphqlUrl?: string;
  userAgent?: string;
  fetchImpl?: typeof globalThis.fetch;
  signal?: AbortSignal;
}

export interface RestResponse<T> {
  data: T;
  nextUrl: string | null;
  status: number;
}

export interface GraphQLResult<T> {
  data: T;
  errors: GraphQLErrorItem[];
}

function parseRateLimit(headers: Headers): RateLimitInfo | undefined {
  const limitRaw = headers.get("x-ratelimit-limit");
  const remainingRaw = headers.get("x-ratelimit-remaining");
  const resetRaw = headers.get("x-ratelimit-reset");

  if (!limitRaw && !remainingRaw && !resetRaw) {
    return undefined;
  }

  const info: RateLimitInfo = {};
  if (limitRaw !== null && /^\d+$/.test(limitRaw)) {
    info.limit = Number(limitRaw);
  }
  if (remainingRaw !== null && /^\d+$/.test(remainingRaw)) {
    info.remaining = Number(remainingRaw);
  }
  if (resetRaw !== null && /^\d+$/.test(resetRaw)) {
    info.resetAt = new Date(Number(resetRaw) * 1000).toISOString();
  }
  return info;
}

export function parseNextLinkUrl(linkHeader: string | null): string | null {
  if (!linkHeader) {
    return null;
  }

  const parts = linkHeader.split(",");
  for (const part of parts) {
    const match = /<([^>]+)>\s*;\s*rel="next"/i.exec(part.trim());
    if (match?.[1]) {
      return match[1];
    }
  }
  return null;
}

function formatGraphQLErrorSummary(
  errors: readonly GraphQLErrorItem[],
): string {
  return errors
    .map((e) => (e.type ? `[${e.type}] ${e.message}` : e.message))
    .join("; ");
}

function extractGraphQLErrors(raw: unknown): GraphQLErrorItem[] {
  if (!Array.isArray(raw)) {
    return [];
  }

  const items: GraphQLErrorItem[] = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) {
      continue;
    }
    const record = entry as Record<string, unknown>;
    const message =
      typeof record.message === "string"
        ? record.message
        : "Unknown GraphQL error";
    const item: GraphQLErrorItem = { message };
    if (typeof record.type === "string") {
      item.type = record.type;
    }
    if (Array.isArray(record.path)) {
      item.path = record.path.filter(
        (segment): segment is string | number =>
          typeof segment === "string" || typeof segment === "number",
      );
    }
    items.push(item);
  }
  return items;
}

export class GitHubHttpClient {
  readonly apiBaseUrl: string;
  readonly graphqlUrl: string;
  private readonly token: string;
  private readonly userAgent: string;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly signal?: AbortSignal;

  constructor(options: GitHubHttpClientOptions) {
    this.token = options.token;
    this.apiBaseUrl = (options.apiBaseUrl ?? DEFAULT_API_BASE_URL).replace(
      /\/+$/,
      "",
    );
    this.graphqlUrl = options.graphqlUrl ?? DEFAULT_GRAPHQL_URL;
    this.userAgent = options.userAgent ?? DEFAULT_USER_AGENT;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.signal = options.signal;
  }

  private buildHeaders(extra?: Record<string, string>): Record<string, string> {
    return {
      Authorization: `Bearer ${this.token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": GITHUB_API_VERSION,
      "User-Agent": this.userAgent,
      ...extra,
    };
  }

  async graphql<T>(params: {
    query: string;
    variables: Record<string, unknown>;
    schema: ZodType<T>;
    allowPartialErrors?: boolean;
  }): Promise<GraphQLResult<T>> {
    const response = await this.fetchImpl(this.graphqlUrl, {
      method: "POST",
      headers: this.buildHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        query: params.query,
        variables: params.variables,
      }),
      signal: this.signal,
    });

    const rateLimit = parseRateLimit(response.headers);
    if (!response.ok) {
      const bodyText = await response.text().catch(() => "");
      throw new GitHubApiError({
        message: `GitHub GraphQL request failed (HTTP ${response.status}): ${bodyText}`,
        status: response.status,
        url: this.graphqlUrl,
        rateLimit,
      });
    }

    const payload = (await response.json()) as Record<string, unknown>;
    const errors = extractGraphQLErrors(payload.errors);

    if (errors.length > 0 && !params.allowPartialErrors) {
      const summary = formatGraphQLErrorSummary(errors);
      throw new GitHubApiError({
        message: `GitHub GraphQL returned errors: ${summary}`,
        status: response.status,
        url: this.graphqlUrl,
        graphqlErrors: errors,
        rateLimit,
      });
    }

    if (payload.data === undefined || payload.data === null) {
      const summary =
        errors.length > 0
          ? formatGraphQLErrorSummary(errors)
          : "GraphQL response missing data field";
      throw new GitHubApiError({
        message: `GitHub GraphQL returned no data: ${summary}`,
        status: response.status,
        url: this.graphqlUrl,
        graphqlErrors: errors.length > 0 ? errors : undefined,
        rateLimit,
      });
    }

    const parsed = params.schema.safeParse(payload.data);
    if (!parsed.success) {
      throw new GitHubApiError({
        message: `Unexpected GitHub GraphQL response shape: ${parsed.error.message}`,
        status: response.status,
        url: this.graphqlUrl,
        graphqlErrors: errors.length > 0 ? errors : undefined,
        rateLimit,
      });
    }

    return {
      data: parsed.data,
      errors,
    };
  }

  async restGet<T>(params: {
    pathOrUrl: string;
    schema: ZodType<T>;
  }): Promise<RestResponse<T>> {
    const url =
      params.pathOrUrl.startsWith("http://") ||
      params.pathOrUrl.startsWith("https://")
        ? params.pathOrUrl
        : `${this.apiBaseUrl}${params.pathOrUrl.startsWith("/") ? "" : "/"}${params.pathOrUrl}`;

    const response = await this.fetchImpl(url, {
      method: "GET",
      headers: this.buildHeaders(),
      signal: this.signal,
    });

    const rateLimit = parseRateLimit(response.headers);
    if (!response.ok) {
      const bodyText = await response.text().catch(() => "");
      throw new GitHubApiError({
        message: `GitHub REST GET ${url} failed (HTTP ${response.status}): ${bodyText}`,
        status: response.status,
        url,
        rateLimit,
      });
    }

    const json: unknown = await response.json();
    const parsed = params.schema.safeParse(json);
    if (!parsed.success) {
      throw new GitHubApiError({
        message: `Unexpected GitHub REST response shape for ${url}: ${parsed.error.message}`,
        status: response.status,
        url,
        rateLimit,
      });
    }

    return {
      data: parsed.data,
      nextUrl: parseNextLinkUrl(response.headers.get("link")),
      status: response.status,
    };
  }
}
