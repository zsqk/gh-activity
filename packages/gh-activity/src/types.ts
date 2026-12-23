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

export interface IssueOrPrActivityBaseQuery {
  /** Inclusive start of the activity window (ISO 8601 string or Date). */
  since: string | Date;
  /** Inclusive end of the activity window (ISO 8601 string or Date). Defaults to current time. */
  until?: string | Date;
  /**
   * Optional GitHub actor login filter (case-insensitive).
   * When omitted, events from all actors within [since, until] are returned.
   */
  actor?: string;
  /**
   * Optional GitHub organization/owner login used for GitHub App installation lookup
   * or owner-scoped token selection.
   */
  org?: string;
  /** Override client-level includeProjects setting for this query. */
  includeProjects?: boolean;
  /** Optional AbortSignal for canceling in-flight requests. */
  signal?: AbortSignal;
}

export type IssueOrPrTarget =
  | {
      /** GitHub GraphQL Global Node ID of an Issue or PullRequest (e.g. "I_kwDO..." or "PR_kwDO..."). */
      id: string;
      number?: undefined;
      repo?: undefined;
    }
  | {
      /** Issue or Pull Request number within the target repository (e.g. 42). */
      number: number;
      /**
       * Target repository in `"owner/repo"` format (or bare `"repo"` when `org` / `auth.owner` is set).
       * Optional in `"github-actions"` mode when `repository` or `GITHUB_REPOSITORY` is available.
       */
      repo?: string;
      id?: undefined;
    };

export type IssueOrPrActivityQuery = IssueOrPrActivityBaseQuery &
  IssueOrPrTarget;

export interface NodesActivityQuery {
  /** One or more GitHub GraphQL Global Node IDs of Issues and/or PullRequests. */
  ids: readonly string[];
  /** Inclusive start of the activity window (ISO 8601 string or Date). */
  since: string | Date;
  /** Inclusive end of the activity window (ISO 8601 string or Date). Defaults to current time. */
  until?: string | Date;
  /**
   * Optional GitHub actor login filter (case-insensitive).
   * When omitted, events from all actors within [since, until] are returned.
   */
  actor?: string;
  /**
   * Optional GitHub organization/owner login used for GitHub App installation lookup
   * or owner-scoped token selection.
   */
  org?: string;
  /** Override client-level includeProjects setting for this query. */
  includeProjects?: boolean;
  /** Optional AbortSignal for canceling in-flight requests. */
  signal?: AbortSignal;
}

export type GetIssueOrPrActivityOptions = GitHubActivityClientConfig &
  IssueOrPrActivityQuery;

export type GetNodesActivityOptions = GitHubActivityClientConfig &
  NodesActivityQuery;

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

export type IssueOrPrActivityEvent =
  | IssueOrPrCreatedEvent
  | IssueOrPrBodyEditedEvent
  | IssueOrPrMetaUpdatedEvent
  | CommentCreatedEvent
  | CommentEditedEvent;

export type DailyActivityEvent =
  IssueOrPrActivityEvent | BranchCommitsPushedEvent;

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

export interface IssueOrPrActivityResult {
  id: string;
  kind: "issue" | "pull_request";
  repo: string;
  number: number;
  title: string;
  url: string;
  actor?: string;
  window: {
    startIso: string;
    endIso: string;
  };
  events: IssueOrPrActivityEvent[];
  meta: {
    fetchedEditNodes: number;
    warnings: ActivityWarning[];
  };
}

export interface NodesActivityResult {
  ids: string[];
  actor?: string;
  window: {
    startIso: string;
    endIso: string;
  };
  items: IssueOrPrActivityResult[];
  events: IssueOrPrActivityEvent[];
  meta: {
    requestedNodes: number;
    resolvedNodes: number;
    fetchedEditNodes: number;
    warnings: ActivityWarning[];
  };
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

export interface RawTimelineNode {
  __typename: string;
  createdAt?: string;
  actor?: { login: string } | null;
  previousTitle?: string;
  currentTitle?: string;
  label?: { name: string } | null;
  assignee?: { login?: string } | null;
  milestoneTitle?: string;
  stateReason?: string | null;
  requestedReviewer?: { login?: string; slug?: string } | null;
  previousRefName?: string;
  currentRefName?: string;
  mergeRefName?: string;
  previousStatus?: string | null;
  status?: string | null;
}

export interface RawEditNode {
  editedAt: string;
  deletedAt: string | null;
  diff: string | null;
  editor: { login: string } | null;
}

export interface GitHubActivityClient {
  getIssueOrPrActivity(
    query: IssueOrPrActivityQuery,
  ): Promise<IssueOrPrActivityResult>;
  getNodesActivity(query: NodesActivityQuery): Promise<NodesActivityResult>;
  getUserDailyActivity(query: DailyActivityQuery): Promise<DailyActivityResult>;
}
