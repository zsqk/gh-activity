export interface GraphQLErrorItem {
  message: string;
  type?: string;
  path?: Array<string | number>;
}

export interface RateLimitInfo {
  limit?: number;
  remaining?: number;
  resetAt?: string;
}

export class ValidationError extends Error {
  override readonly name = "ValidationError";

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

export class GitHubAuthError extends Error {
  override readonly name = "GitHubAuthError";
  readonly status?: number;

  constructor(message: string, status?: number, options?: ErrorOptions) {
    super(message, options);
    this.status = status;
  }
}

export class GitHubApiError extends Error {
  override readonly name = "GitHubApiError";
  readonly status: number;
  readonly url: string;
  readonly graphqlErrors?: readonly GraphQLErrorItem[];
  readonly rateLimit?: RateLimitInfo;

  constructor(params: {
    message: string;
    status: number;
    url: string;
    graphqlErrors?: readonly GraphQLErrorItem[];
    rateLimit?: RateLimitInfo;
    cause?: unknown;
  }) {
    super(
      params.message,
      params.cause === undefined ? undefined : { cause: params.cause },
    );
    this.status = params.status;
    this.url = params.url;
    this.graphqlErrors = params.graphqlErrors;
    this.rateLimit = params.rateLimit;
  }
}
