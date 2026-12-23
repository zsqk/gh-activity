export {
  createGitHubActivityClient,
  getUserDailyActivity,
} from "./aggregator.ts";
export {
  createGitHubAppJwt,
  createTokenProvider,
  type TokenProvider,
} from "./auth.ts";
export {
  DEFAULT_API_BASE_URL,
  DEFAULT_CONCURRENCY,
  DEFAULT_GRAPHQL_URL,
  DEFAULT_TIME_ZONE,
} from "./constants.ts";
export {
  GitHubApiError,
  GitHubAuthError,
  ValidationError,
  type GraphQLErrorItem,
  type RateLimitInfo,
} from "./errors.ts";
export { resolveDayWindow } from "./time.ts";
export {
  extractMetaUpdates,
  replaySetMetaChanges,
  type ExtractMetaUpdatesParams,
  type ReplaySetMetaChangesParams,
  type SetMetaChange,
  type SetMetaTimelineEvent,
} from "./transformers/meta-replay.ts";
export {
  resolveBodyAndDiffs,
  type ResolveBodyAndDiffsParams,
  type ResolveBodyAndDiffsResult,
  type ResolvedBodyDiff,
} from "./transformers/text-diff.ts";
export type { RawEditNode, RawTimelineNode } from "./schemas.ts";
export type {
  ActivityWarning,
  BranchCommitsPushedEvent,
  BranchPushCommit,
  CommentCreatedEvent,
  CommentEditedEvent,
  CommentType,
  DailyActivityEvent,
  DailyActivityQuery,
  DailyActivityResult,
  DayWindow,
  GetUserDailyActivityOptions,
  GitHubActivityAuthConfig,
  GitHubActivityClient,
  GitHubActivityClientConfig,
  GitHubAppAuthConfig,
  GitHubTokenAuthConfig,
  IssueOrPrBodyEditedEvent,
  IssueOrPrCreatedEvent,
  IssueOrPrMetaUpdatedEvent,
  MetaDelta,
  MetaField,
  MetaValue,
} from "./types.ts";
