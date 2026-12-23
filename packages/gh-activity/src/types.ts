export type GitHubAppAuthConfig = {
  type: "github-app";
  appId: string | number;
  /** PEM-encoded private key (PKCS#1 RSA PRIVATE KEY or PKCS#8 PRIVATE KEY). */
  privateKey: string;
  /** Optional fixed installation ID; when omitted, resolved per org via GitHub API. */
  installationId?: number;
};

export type GitHubFineGrainedPatAuthConfig = {
  type: "fine-grained-pat";
  /**
   * Fine-grained Personal Access Token (`github_pat_...`), an owner-to-PAT map
   * (since each Fine-grained PAT is scoped to a single GitHub resource owner),
   * or an async resolver per owner/org.
   */
  token:
    | string
    | Readonly<Record<string, string>>
    | ((org?: string) => string | Promise<string>);
  /**
   * Optional resource owner (organization or personal user login) bound to this PAT.
   * Allows omitting `org` in queries and guards against cross-owner misuse.
   */
  owner?: string;
};

export type GitHubActionsAuthConfig = {
  type: "github-actions";
  /**
   * GitHub Actions `GITHUB_TOKEN` value.
   * Defaults to `process.env.GITHUB_TOKEN` when omitted.
   */
  token?: string;
  /**
   * Target workflow repository in `"owner/repo"` format (e.g. `"zsqk/gh-activity"`).
   * Defaults to `process.env.GITHUB_REPOSITORY` when omitted.
   */
  repository?: string;
  /**
   * Optional environment variable dictionary override (defaults to `process.env` when available).
   */
  env?: Readonly<Record<string, string | undefined>>;
};

export type GitHubTokenAuthConfig = {
  type: "token";
  /** Static installation/personal token or async token resolver per org. */
  token: string | ((org: string) => string | Promise<string>);
};

export type GitHubActivityAuthConfig =
  | GitHubAppAuthConfig
  | GitHubFineGrainedPatAuthConfig
  | GitHubActionsAuthConfig
  | GitHubTokenAuthConfig;

export interface GitHubActivityClientConfig {
  auth: GitHubActivityAuthConfig;
  /** REST API base URL (defaults to GITHUB_API_URL in github-actions mode, otherwise https://api.github.com). */
  apiBaseUrl?: string;
  /** GraphQL endpoint URL (defaults to GITHUB_GRAPHQL_URL in github-actions mode, otherwise https://api.github.com/graphql). */
  graphqlUrl?: string;
  /** Custom User-Agent header value. */
  userAgent?: string;
  /** Max concurrent repository scans (defaults to 5). */
  concurrency?: number;
  /**
   * Include Projects V2 status change events (ProjectV2ItemStatusChangedEvent).
   * Supported with `github-app` and `fine-grained-pat` (requires Projects Read-only permission).
   * Not supported with `github-actions` `GITHUB_TOKEN`.
   */
  includeProjects?: boolean;
  /** Custom fetch implementation for testing or runtime integration. */
  fetch?: typeof globalThis.fetch;
  /** Custom clock source in epoch ms (primarily for deterministic testing). */
  now?: () => number;
}

export interface DailyActivityQuery {
  /**
   * Target GitHub organization or user owner login.
   * Optional when bound via `auth.owner` (`fine-grained-pat`) or `repository` / `GITHUB_REPOSITORY` (`github-actions`).
   */
  org?: string;
  username: string;
  /** Target natural date in YYYY-MM-DD format. */
  date: string;
  /** IANA timezone name for natural-day boundaries (defaults to Asia/Singapore). */
  timeZone?: string;
  /** Optional subset of repository names within the owner namespace to scan. */
  repos?: readonly string[];
  /** Override client-level includeProjects setting for this query. */
  includeProjects?: boolean;
  /** Optional AbortSignal for canceling in-flight requests. */
  signal?: AbortSignal;
}

export type GetUserDailyActivityOptions = GitHubActivityClientConfig &
  DailyActivityQuery;

export type CommentType =
  "issue_comment" | "pr_issue_comment" | "pr_review" | "pr_review_comment";

export type MetaField =
  | "title"
  | "state"
  | "isDraft"
  | "baseRef"
  | "labels"
  | "assignees"
  | "reviewers"
  | "milestone"
  | "projectStatus"
  | "locked";

export type MetaDelta = {
  op: "add" | "remove" | "replace";
  value: string;
};

export type MetaValue = string | boolean | string[] | null;

export interface BranchPushCommit {
  sha: string;
  message: string;
  authoredDate: string;
  authorLogin?: string;
  url: string;
}

export type IssueOrPrCreatedEvent = {
  kind: "issue_created" | "pr_created";
  occurredAt: string;
  actor?: string;
  repo: string;
  number: number;
  title: string;
  url: string;
  initialBody: string;
};

export type IssueOrPrBodyEditedEvent = {
  kind: "issue_body_edited" | "pr_body_edited";
  occurredAt: string;
  actor?: string;
  repo: string;
  number: number;
  title: string;
  url: string;
  diff: string;
};

export type IssueOrPrMetaUpdatedEvent = {
  kind: "issue_meta_updated" | "pr_meta_updated";
  occurredAt: string;
  actor?: string;
  repo: string;
  number: number;
  title: string;
  url: string;
  field: MetaField;
  delta?: MetaDelta;
  before: MetaValue;
  after: MetaValue;
};

export type CommentCreatedEvent = {
  kind: "issue_comment_created" | "pr_comment_created";
  commentType: CommentType;
  occurredAt: string;
  actor?: string;
  repo: string;
  targetNumber: number;
  url: string;
  initialBody: string;
  reviewState?: string;
  path?: string;
};

export type CommentEditedEvent = {
  kind: "comment_edited";
  commentType: CommentType;
  occurredAt: string;
  actor?: string;
  repo: string;
  targetNumber: number;
  url: string;
  diff: string;
};

export type BranchCommitsPushedEvent = {
  kind: "branch_commits_pushed";
  occurredAt: string;
  repo: string;
  branch: string;
  isForcePush: boolean;
  beforeSha: string;
  afterSha: string;
  compareUrl: string;
  commits: BranchPushCommit[];
};

export type DailyActivityEvent =
  | IssueOrPrCreatedEvent
  | IssueOrPrBodyEditedEvent
  | IssueOrPrMetaUpdatedEvent
  | CommentCreatedEvent
  | CommentEditedEvent
  | BranchCommitsPushedEvent;

export interface ActivityWarning {
  code:
    | "COMPARE_UNAVAILABLE"
    | "MISSING_DEFAULT_BRANCH"
    | "PARTIAL_EDIT_NODES"
    | "NOT_FOUND_NODES"
    | "ACTIVITY_UNAVAILABLE";
  repo?: string;
  message: string;
}

export interface TimeWindow {
  startIso: string;
  endIso: string;
  startMs: number;
  endMs: number;
}

export interface DayWindow extends TimeWindow {
  date: string;
  timeZone: string;
}

export interface DailyActivityResult {
  org: string;
  username: string;
  date: string;
  timeZone: string;
  window: {
    startIso: string;
    endIso: string;
  };
  events: DailyActivityEvent[];
  meta: {
    scannedRepos: number;
    activeRepos: number;
    fetchedEditNodes: number;
    warnings: ActivityWarning[];
  };
}

export interface GitHubActivityClient {
  getUserDailyActivity(query: DailyActivityQuery): Promise<DailyActivityResult>;
}
