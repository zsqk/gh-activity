import {
  createTokenProvider,
  parseRepositorySlug,
  resolveFineGrainedPatDefaultOwner,
  resolveGitHubActionsContext,
  type TokenProvider,
} from "./auth.ts";
import { collectRepoBranchPushes } from "./collectors/branch-push.ts";
import {
  fetchIssueAndPrNodes,
  fetchRepoIssueOrPrByNumber,
  fetchSingleRepository,
  fetchUserContentEditsBatch,
  listActiveOrgRepositories,
  scanRepositoryWork,
  type FetchedIssueOrPrNode,
  type NodeEditHistory,
  type RepoWorkScanResult,
} from "./collectors/graphql.ts";
import { mapWithConcurrency } from "./concurrency.ts";
import {
  DEFAULT_API_BASE_URL,
  DEFAULT_CONCURRENCY,
  DEFAULT_GRAPHQL_URL,
  DEFAULT_TIME_ZONE,
  DEFAULT_USER_AGENT,
} from "./constants.ts";
import { GitHubApiError, ValidationError } from "./errors.ts";
import { GitHubHttpClient } from "./github-client.ts";
import {
  clientConfigSchema,
  dailyActivityQuerySchema,
  issueOrPrActivityQuerySchema,
  nodesActivityQuerySchema,
  type GraphQLIssueNode,
  type GraphQLPullRequestNode,
  type RawTimelineNode,
  type RestIssueComment,
  type RestPullReviewComment,
} from "./schemas.ts";
import { resolveDayWindow, resolveTimeWindow } from "./time.ts";
import { extractMetaUpdates } from "./transformers/meta-replay.ts";
import { resolveBodyAndDiffs } from "./transformers/text-diff.ts";
import type {
  ActivityWarning,
  CommentType,
  DailyActivityEvent,
  DailyActivityQuery,
  DailyActivityResult,
  GetIssueOrPrActivityOptions,
  GetNodesActivityOptions,
  GetUserDailyActivityOptions,
  GitHubActivityClient,
  GitHubActivityClientConfig,
  IssueOrPrActivityEvent,
  IssueOrPrActivityQuery,
  IssueOrPrActivityResult,
  NodesActivityQuery,
  NodesActivityResult,
  TimeWindow,
} from "./types.ts";

function isWithinWindow(
  isoTimestamp: string,
  startMs: number,
  endMs: number,
): boolean {
  const ts = Date.parse(isoTimestamp);
  return !Number.isNaN(ts) && ts >= startMs && ts <= endMs;
}

function isTargetActor(
  login: string | null | undefined,
  normalizedTarget: string | undefined,
): boolean {
  if (normalizedTarget === undefined) {
    return true;
  }
  return (
    login !== null &&
    login !== undefined &&
    login.toLowerCase() === normalizedTarget
  );
}

function shouldFetchEdits(params: {
  lastEditedAt: string | null;
  createdAt: string;
  authorLogin: string | null | undefined;
  normalizedTarget: string | undefined;
  startMs: number;
  endMs: number;
}): boolean {
  if (params.lastEditedAt === null) {
    return false;
  }

  const lastEditedMs = Date.parse(params.lastEditedAt);
  if (!Number.isNaN(lastEditedMs) && lastEditedMs >= params.startMs) {
    return true;
  }

  return (
    isTargetActor(params.authorLogin, params.normalizedTarget) &&
    isWithinWindow(params.createdAt, params.startMs, params.endMs)
  );
}

function parseIssueOrPrNumberFromUrl(apiUrl: string): number | null {
  const match = /\/(?:issues|pulls)\/(\d+)$/.exec(apiUrl);
  if (!match?.[1]) {
    return null;
  }
  return Number(match[1]);
}

function collectIssueNeedEditsNodeIds(
  issue: GraphQLIssueNode,
  normalizedTarget: string | undefined,
  startMs: number,
  endMs: number,
  nodeIds: Set<string>,
): void {
  if (
    shouldFetchEdits({
      lastEditedAt: issue.lastEditedAt,
      createdAt: issue.createdAt,
      authorLogin: issue.author?.login,
      normalizedTarget,
      startMs,
      endMs,
    })
  ) {
    nodeIds.add(issue.id);
  }

  for (const comment of issue.comments.nodes) {
    if (!comment) {
      continue;
    }
    if (
      shouldFetchEdits({
        lastEditedAt: comment.lastEditedAt,
        createdAt: comment.createdAt,
        authorLogin: comment.author?.login,
        normalizedTarget,
        startMs,
        endMs,
      })
    ) {
      nodeIds.add(comment.id);
    }
  }
}

function collectPullRequestNeedEditsNodeIds(
  pr: GraphQLPullRequestNode,
  normalizedTarget: string | undefined,
  startMs: number,
  endMs: number,
  nodeIds: Set<string>,
): void {
  if (
    shouldFetchEdits({
      lastEditedAt: pr.lastEditedAt,
      createdAt: pr.createdAt,
      authorLogin: pr.author?.login,
      normalizedTarget,
      startMs,
      endMs,
    })
  ) {
    nodeIds.add(pr.id);
  }

  for (const comment of pr.comments.nodes) {
    if (!comment) {
      continue;
    }
    if (
      shouldFetchEdits({
        lastEditedAt: comment.lastEditedAt,
        createdAt: comment.createdAt,
        authorLogin: comment.author?.login,
        normalizedTarget,
        startMs,
        endMs,
      })
    ) {
      nodeIds.add(comment.id);
    }
  }

  for (const review of pr.reviews.nodes) {
    if (!review?.submittedAt) {
      continue;
    }
    if (
      shouldFetchEdits({
        lastEditedAt: review.lastEditedAt,
        createdAt: review.submittedAt,
        authorLogin: review.author?.login,
        normalizedTarget,
        startMs,
        endMs,
      })
    ) {
      nodeIds.add(review.id);
    }
  }

  for (const thread of pr.reviewThreads.nodes) {
    if (!thread) {
      continue;
    }
    for (const reviewComment of thread.comments.nodes) {
      if (!reviewComment) {
        continue;
      }
      if (
        shouldFetchEdits({
          lastEditedAt: reviewComment.lastEditedAt,
          createdAt: reviewComment.createdAt,
          authorLogin: reviewComment.author?.login,
          normalizedTarget,
          startMs,
          endMs,
        })
      ) {
        nodeIds.add(reviewComment.id);
      }
    }
  }
}

function collectFallbackCommentsNeedEditsNodeIds(
  fallbackIssueComments: readonly RestIssueComment[],
  fallbackReviewComments: readonly RestPullReviewComment[],
  nodeIds: Set<string>,
): void {
  // REST fallback comments have updated_at >= startIso; fetch edits when updated after creation
  for (const comment of fallbackIssueComments) {
    if (comment.updated_at !== comment.created_at) {
      nodeIds.add(comment.node_id);
    }
  }

  for (const reviewComment of fallbackReviewComments) {
    if (reviewComment.updated_at !== reviewComment.created_at) {
      nodeIds.add(reviewComment.node_id);
    }
  }
}

function collectNeedEditsNodeIdsFromScans(
  scans: readonly RepoWorkScanResult[],
  normalizedTarget: string | undefined,
  startMs: number,
  endMs: number,
): string[] {
  const nodeIds = new Set<string>();

  for (const scan of scans) {
    for (const issue of scan.issues) {
      collectIssueNeedEditsNodeIds(
        issue,
        normalizedTarget,
        startMs,
        endMs,
        nodeIds,
      );
    }

    for (const pr of scan.pullRequests) {
      collectPullRequestNeedEditsNodeIds(
        pr,
        normalizedTarget,
        startMs,
        endMs,
        nodeIds,
      );
    }

    collectFallbackCommentsNeedEditsNodeIds(
      scan.fallbackIssueComments,
      scan.fallbackReviewComments,
      nodeIds,
    );
  }

  return [...nodeIds];
}

function collectNeedEditsNodeIdsFromFetchedNodes(
  fetchedNodes: readonly FetchedIssueOrPrNode[],
  normalizedTarget: string | undefined,
  startMs: number,
  endMs: number,
): string[] {
  const nodeIds = new Set<string>();

  for (const node of fetchedNodes) {
    if (node.kind === "issue") {
      collectIssueNeedEditsNodeIds(
        node.issue,
        normalizedTarget,
        startMs,
        endMs,
        nodeIds,
      );
    } else {
      collectPullRequestNeedEditsNodeIds(
        node.pullRequest,
        normalizedTarget,
        startMs,
        endMs,
        nodeIds,
      );
    }

    collectFallbackCommentsNeedEditsNodeIds(
      node.fallbackIssueComments,
      node.fallbackReviewComments,
      nodeIds,
    );
  }

  return [...nodeIds];
}

function emitCommentEvents(params: {
  events: IssueOrPrActivityEvent[];
  repoFullName: string;
  editsByNodeId: ReadonlyMap<string, NodeEditHistory>;
  actor: string | undefined;
  normalizedTarget: string | undefined;
  startMs: number;
  endMs: number;
  input: {
    id: string;
    kind: "issue_comment_created" | "pr_comment_created";
    commentType: CommentType;
    targetNumber: number;
    url: string;
    body: string;
    createdAt: string;
    includesCreatedEdit: boolean;
    authorLogin: string | null | undefined;
    reviewState?: string;
    path?: string;
    filterEmptyCommentedReview?: boolean;
  };
}): void {
  const {
    events,
    repoFullName,
    editsByNodeId,
    actor,
    normalizedTarget,
    startMs,
    endMs,
    input,
  } = params;
  const editRecord = editsByNodeId.get(input.id);
  const { initialBody, diffs } = resolveBodyAndDiffs({
    label: `${repoFullName}#${input.targetNumber}:${input.commentType}`,
    currentBody: input.body,
    createdAt: input.createdAt,
    includesCreatedEdit:
      editRecord?.includesCreatedEdit ?? input.includesCreatedEdit,
    rawEdits: editRecord?.edits ?? [],
    ...(actor !== undefined ? { targetUser: actor } : {}),
    startMs,
    endMs,
  });

  if (
    isTargetActor(input.authorLogin, normalizedTarget) &&
    isWithinWindow(input.createdAt, startMs, endMs)
  ) {
    const isEmptyShellReview =
      input.filterEmptyCommentedReview === true &&
      input.reviewState === "COMMENTED" &&
      initialBody === "";

    if (!isEmptyShellReview) {
      events.push({
        kind: input.kind,
        commentType: input.commentType,
        occurredAt: input.createdAt,
        ...(input.authorLogin ? { actor: input.authorLogin } : {}),
        repo: repoFullName,
        targetNumber: input.targetNumber,
        url: input.url,
        initialBody,
        ...(input.reviewState !== undefined
          ? { reviewState: input.reviewState }
          : {}),
        ...(input.path !== undefined ? { path: input.path } : {}),
      });
    }
  }

  for (const diffItem of diffs) {
    events.push({
      kind: "comment_edited",
      commentType: input.commentType,
      occurredAt: diffItem.occurredAt,
      ...(diffItem.actor ? { actor: diffItem.actor } : {}),
      repo: repoFullName,
      targetNumber: input.targetNumber,
      url: input.url,
      diff: diffItem.diff,
    });
  }
}

function buildEventsFromIssue(params: {
  repoFullName: string;
  issue: GraphQLIssueNode;
  editsByNodeId: ReadonlyMap<string, NodeEditHistory>;
  actor: string | undefined;
  normalizedTarget: string | undefined;
  startMs: number;
  endMs: number;
}): IssueOrPrActivityEvent[] {
  const {
    repoFullName,
    issue,
    editsByNodeId,
    actor,
    normalizedTarget,
    startMs,
    endMs,
  } = params;
  const events: IssueOrPrActivityEvent[] = [];

  const issueEdits = editsByNodeId.get(issue.id);
  const { initialBody, diffs } = resolveBodyAndDiffs({
    label: `${repoFullName}#${issue.number}`,
    currentBody: issue.body,
    createdAt: issue.createdAt,
    includesCreatedEdit:
      issueEdits?.includesCreatedEdit ?? issue.includesCreatedEdit,
    rawEdits: issueEdits?.edits ?? [],
    ...(actor !== undefined ? { targetUser: actor } : {}),
    startMs,
    endMs,
  });

  if (
    isTargetActor(issue.author?.login, normalizedTarget) &&
    isWithinWindow(issue.createdAt, startMs, endMs)
  ) {
    events.push({
      kind: "issue_created",
      occurredAt: issue.createdAt,
      ...(issue.author?.login ? { actor: issue.author.login } : {}),
      repo: repoFullName,
      number: issue.number,
      title: issue.title,
      url: issue.url,
      initialBody,
    });
  }

  for (const diffItem of diffs) {
    events.push({
      kind: "issue_body_edited",
      occurredAt: diffItem.occurredAt,
      ...(diffItem.actor ? { actor: diffItem.actor } : {}),
      repo: repoFullName,
      number: issue.number,
      title: issue.title,
      url: issue.url,
      diff: diffItem.diff,
    });
  }

  const timelineNodes = issue.timelineItems.nodes.filter(
    (node): node is RawTimelineNode => node !== null,
  );
  events.push(
    ...extractMetaUpdates({
      kind: "issue_meta_updated",
      repo: repoFullName,
      number: issue.number,
      title: issue.title,
      url: issue.url,
      currentLabels: issue.labels.nodes
        .map((label) => label?.name)
        .filter((name): name is string => typeof name === "string"),
      currentAssignees: issue.assignees.nodes
        .map((assignee) => assignee?.login)
        .filter((login): login is string => typeof login === "string"),
      currentMilestone: issue.milestone?.title ?? null,
      timelineNodes,
      ...(actor !== undefined ? { targetUser: actor } : {}),
      startMs,
      endMs,
    }),
  );

  for (const comment of issue.comments.nodes) {
    if (!comment) {
      continue;
    }
    emitCommentEvents({
      events,
      repoFullName,
      editsByNodeId,
      actor,
      normalizedTarget,
      startMs,
      endMs,
      input: {
        id: comment.id,
        kind: "issue_comment_created",
        commentType: "issue_comment",
        targetNumber: issue.number,
        url: comment.url,
        body: comment.body,
        createdAt: comment.createdAt,
        includesCreatedEdit: comment.includesCreatedEdit,
        authorLogin: comment.author?.login,
      },
    });
  }

  return events;
}

function buildEventsFromPullRequest(params: {
  repoFullName: string;
  pr: GraphQLPullRequestNode;
  editsByNodeId: ReadonlyMap<string, NodeEditHistory>;
  actor: string | undefined;
  normalizedTarget: string | undefined;
  startMs: number;
  endMs: number;
}): IssueOrPrActivityEvent[] {
  const {
    repoFullName,
    pr,
    editsByNodeId,
    actor,
    normalizedTarget,
    startMs,
    endMs,
  } = params;
  const events: IssueOrPrActivityEvent[] = [];

  const prEdits = editsByNodeId.get(pr.id);
  const { initialBody, diffs } = resolveBodyAndDiffs({
    label: `${repoFullName}#${pr.number}`,
    currentBody: pr.body,
    createdAt: pr.createdAt,
    includesCreatedEdit: prEdits?.includesCreatedEdit ?? pr.includesCreatedEdit,
    rawEdits: prEdits?.edits ?? [],
    ...(actor !== undefined ? { targetUser: actor } : {}),
    startMs,
    endMs,
  });

  if (
    isTargetActor(pr.author?.login, normalizedTarget) &&
    isWithinWindow(pr.createdAt, startMs, endMs)
  ) {
    events.push({
      kind: "pr_created",
      occurredAt: pr.createdAt,
      ...(pr.author?.login ? { actor: pr.author.login } : {}),
      repo: repoFullName,
      number: pr.number,
      title: pr.title,
      url: pr.url,
      initialBody,
    });
  }

  for (const diffItem of diffs) {
    events.push({
      kind: "pr_body_edited",
      occurredAt: diffItem.occurredAt,
      ...(diffItem.actor ? { actor: diffItem.actor } : {}),
      repo: repoFullName,
      number: pr.number,
      title: pr.title,
      url: pr.url,
      diff: diffItem.diff,
    });
  }

  const timelineNodes = pr.timelineItems.nodes.filter(
    (node): node is RawTimelineNode => node !== null,
  );
  const currentReviewers = pr.reviewRequests.nodes
    .map((req) => req?.requestedReviewer?.login ?? req?.requestedReviewer?.slug)
    .filter((name): name is string => typeof name === "string");

  events.push(
    ...extractMetaUpdates({
      kind: "pr_meta_updated",
      repo: repoFullName,
      number: pr.number,
      title: pr.title,
      url: pr.url,
      currentLabels: pr.labels.nodes
        .map((label) => label?.name)
        .filter((name): name is string => typeof name === "string"),
      currentAssignees: pr.assignees.nodes
        .map((assignee) => assignee?.login)
        .filter((login): login is string => typeof login === "string"),
      currentReviewers,
      currentMilestone: pr.milestone?.title ?? null,
      timelineNodes,
      ...(actor !== undefined ? { targetUser: actor } : {}),
      startMs,
      endMs,
    }),
  );

  for (const comment of pr.comments.nodes) {
    if (!comment) {
      continue;
    }
    emitCommentEvents({
      events,
      repoFullName,
      editsByNodeId,
      actor,
      normalizedTarget,
      startMs,
      endMs,
      input: {
        id: comment.id,
        kind: "pr_comment_created",
        commentType: "pr_issue_comment",
        targetNumber: pr.number,
        url: comment.url,
        body: comment.body,
        createdAt: comment.createdAt,
        includesCreatedEdit: comment.includesCreatedEdit,
        authorLogin: comment.author?.login,
      },
    });
  }

  for (const review of pr.reviews.nodes) {
    if (!review?.submittedAt) {
      continue;
    }
    emitCommentEvents({
      events,
      repoFullName,
      editsByNodeId,
      actor,
      normalizedTarget,
      startMs,
      endMs,
      input: {
        id: review.id,
        kind: "pr_comment_created",
        commentType: "pr_review",
        targetNumber: pr.number,
        url: review.url,
        body: review.body,
        createdAt: review.submittedAt,
        includesCreatedEdit: review.includesCreatedEdit,
        authorLogin: review.author?.login,
        reviewState: review.state,
        filterEmptyCommentedReview: true,
      },
    });
  }

  for (const thread of pr.reviewThreads.nodes) {
    if (!thread) {
      continue;
    }
    for (const reviewComment of thread.comments.nodes) {
      if (!reviewComment) {
        continue;
      }
      emitCommentEvents({
        events,
        repoFullName,
        editsByNodeId,
        actor,
        normalizedTarget,
        startMs,
        endMs,
        input: {
          id: reviewComment.id,
          kind: "pr_comment_created",
          commentType: "pr_review_comment",
          targetNumber: pr.number,
          url: reviewComment.url,
          body: reviewComment.body,
          createdAt: reviewComment.createdAt,
          includesCreatedEdit: reviewComment.includesCreatedEdit,
          authorLogin: reviewComment.author?.login,
          path: reviewComment.path,
        },
      });
    }
  }

  return events;
}

function buildEventsFromFallbackComments(params: {
  repoFullName: string;
  fallbackIssueComments: readonly RestIssueComment[];
  fallbackReviewComments: readonly RestPullReviewComment[];
  editsByNodeId: ReadonlyMap<string, NodeEditHistory>;
  actor: string | undefined;
  normalizedTarget: string | undefined;
  startMs: number;
  endMs: number;
}): IssueOrPrActivityEvent[] {
  const {
    repoFullName,
    fallbackIssueComments,
    fallbackReviewComments,
    editsByNodeId,
    actor,
    normalizedTarget,
    startMs,
    endMs,
  } = params;
  const events: IssueOrPrActivityEvent[] = [];

  for (const fallbackComment of fallbackIssueComments) {
    const targetNumber = parseIssueOrPrNumberFromUrl(fallbackComment.issue_url);
    if (targetNumber === null) {
      continue;
    }
    const isPr = fallbackComment.html_url.includes("/pull/");
    emitCommentEvents({
      events,
      repoFullName,
      editsByNodeId,
      actor,
      normalizedTarget,
      startMs,
      endMs,
      input: {
        id: fallbackComment.node_id,
        kind: isPr ? "pr_comment_created" : "issue_comment_created",
        commentType: isPr ? "pr_issue_comment" : "issue_comment",
        targetNumber,
        url: fallbackComment.html_url,
        body: fallbackComment.body ?? "",
        createdAt: fallbackComment.created_at,
        includesCreatedEdit: false,
        authorLogin: fallbackComment.user?.login,
      },
    });
  }

  for (const fallbackReview of fallbackReviewComments) {
    const targetNumber = parseIssueOrPrNumberFromUrl(
      fallbackReview.pull_request_url,
    );
    if (targetNumber === null) {
      continue;
    }
    emitCommentEvents({
      events,
      repoFullName,
      editsByNodeId,
      actor,
      normalizedTarget,
      startMs,
      endMs,
      input: {
        id: fallbackReview.node_id,
        kind: "pr_comment_created",
        commentType: "pr_review_comment",
        targetNumber,
        url: fallbackReview.html_url,
        body: fallbackReview.body ?? "",
        createdAt: fallbackReview.created_at,
        includesCreatedEdit: false,
        authorLogin: fallbackReview.user?.login,
        path: fallbackReview.path,
      },
    });
  }

  return events;
}

function buildIssueOrPrActivityResultFromNode(params: {
  fetched: FetchedIssueOrPrNode;
  editsByNodeId: ReadonlyMap<string, NodeEditHistory>;
  fetchedEditNodesCount: number;
  editWarnings: ActivityWarning[];
  actor: string | undefined;
  normalizedTarget: string | undefined;
  window: TimeWindow;
}): IssueOrPrActivityResult {
  const {
    fetched,
    editsByNodeId,
    fetchedEditNodesCount,
    editWarnings,
    actor,
    normalizedTarget,
    window,
  } = params;

  const nodeEvents =
    fetched.kind === "issue"
      ? [
          ...buildEventsFromIssue({
            repoFullName: fetched.repoFullName,
            issue: fetched.issue,
            editsByNodeId,
            actor,
            normalizedTarget,
            startMs: window.startMs,
            endMs: window.endMs,
          }),
          ...buildEventsFromFallbackComments({
            repoFullName: fetched.repoFullName,
            fallbackIssueComments: fetched.fallbackIssueComments,
            fallbackReviewComments: fetched.fallbackReviewComments,
            editsByNodeId,
            actor,
            normalizedTarget,
            startMs: window.startMs,
            endMs: window.endMs,
          }),
        ]
      : [
          ...buildEventsFromPullRequest({
            repoFullName: fetched.repoFullName,
            pr: fetched.pullRequest,
            editsByNodeId,
            actor,
            normalizedTarget,
            startMs: window.startMs,
            endMs: window.endMs,
          }),
          ...buildEventsFromFallbackComments({
            repoFullName: fetched.repoFullName,
            fallbackIssueComments: fetched.fallbackIssueComments,
            fallbackReviewComments: fetched.fallbackReviewComments,
            editsByNodeId,
            actor,
            normalizedTarget,
            startMs: window.startMs,
            endMs: window.endMs,
          }),
        ];

  nodeEvents.sort(
    (a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt),
  );

  const entity = fetched.kind === "issue" ? fetched.issue : fetched.pullRequest;
  return {
    id: entity.id,
    kind: fetched.kind,
    repo: fetched.repoFullName,
    number: entity.number,
    title: entity.title,
    url: entity.url,
    ...(actor !== undefined ? { actor } : {}),
    window: {
      startIso: window.startIso,
      endIso: window.endIso,
    },
    events: nodeEvents,
    meta: {
      fetchedEditNodes: fetchedEditNodesCount,
      warnings: editWarnings,
    },
  };
}

function buildEventsFromRepoScan(params: {
  scan: RepoWorkScanResult;
  editsByNodeId: ReadonlyMap<string, NodeEditHistory>;
  username: string;
  normalizedTarget: string;
  startMs: number;
  endMs: number;
}): DailyActivityEvent[] {
  const { scan, editsByNodeId, username, normalizedTarget, startMs, endMs } =
    params;
  const repoFullName = scan.repo.fullName;
  const events: DailyActivityEvent[] = [];

  for (const issue of scan.issues) {
    events.push(
      ...buildEventsFromIssue({
        repoFullName,
        issue,
        editsByNodeId,
        actor: username,
        normalizedTarget,
        startMs,
        endMs,
      }),
    );
  }

  for (const pr of scan.pullRequests) {
    events.push(
      ...buildEventsFromPullRequest({
        repoFullName,
        pr,
        editsByNodeId,
        actor: username,
        normalizedTarget,
        startMs,
        endMs,
      }),
    );
  }

  events.push(
    ...buildEventsFromFallbackComments({
      repoFullName,
      fallbackIssueComments: scan.fallbackIssueComments,
      fallbackReviewComments: scan.fallbackReviewComments,
      editsByNodeId,
      actor: username,
      normalizedTarget,
      startMs,
      endMs,
    }),
  );

  return events;
}

export function createGitHubActivityClient(
  config: GitHubActivityClientConfig,
): GitHubActivityClient {
  const parsedConfig = clientConfigSchema.safeParse(config);
  if (!parsedConfig.success) {
    throw new ValidationError(
      `Invalid client configuration: ${parsedConfig.error.message}`,
    );
  }

  const actionsContext =
    config.auth.type === "github-actions"
      ? resolveGitHubActionsContext(config.auth)
      : undefined;

  const apiBaseUrl =
    parsedConfig.data.apiBaseUrl ??
    actionsContext?.apiBaseUrl ??
    DEFAULT_API_BASE_URL;
  const graphqlUrl =
    parsedConfig.data.graphqlUrl ??
    actionsContext?.graphqlUrl ??
    DEFAULT_GRAPHQL_URL;
  const userAgent = parsedConfig.data.userAgent ?? DEFAULT_USER_AGENT;
  const concurrency = parsedConfig.data.concurrency ?? DEFAULT_CONCURRENCY;
  const defaultIncludeProjects = parsedConfig.data.includeProjects ?? false;
  const fetchImpl = config.fetch ?? globalThis.fetch;
  const now = config.now ?? Date.now;

  if (defaultIncludeProjects && config.auth.type === "github-actions") {
    throw new ValidationError(
      'includeProjects is not supported with auth.type "github-actions" because Actions GITHUB_TOKEN cannot be granted Projects V2 permissions; use "fine-grained-pat" or "github-app" instead',
    );
  }

  const tokenProvider: TokenProvider = createTokenProvider({
    auth: config.auth,
    apiBaseUrl,
    userAgent,
    fetchImpl,
    now,
  });

  function assertProjectsSupported(includeProjects: boolean): void {
    if (includeProjects && config.auth.type === "github-actions") {
      throw new ValidationError(
        'includeProjects is not supported with auth.type "github-actions" because Actions GITHUB_TOKEN cannot be granted Projects V2 permissions; use "fine-grained-pat" or "github-app" instead',
      );
    }
  }

  function resolveEffectiveOwner(explicitOrg?: string): string | undefined {
    const trimmedExplicit = explicitOrg?.trim()
      ? explicitOrg.trim()
      : undefined;

    if (config.auth.type === "github-actions") {
      const boundOwner = actionsContext?.repository?.owner;
      if (
        trimmedExplicit !== undefined &&
        boundOwner !== undefined &&
        trimmedExplicit.toLowerCase() !== boundOwner.toLowerCase()
      ) {
        throw new ValidationError(
          `GitHub Actions GITHUB_TOKEN is scoped to "${actionsContext?.repository?.fullName}" and cannot query owner "${trimmedExplicit}"`,
        );
      }
      return trimmedExplicit ?? boundOwner;
    }

    if (config.auth.type === "fine-grained-pat") {
      const boundOwner = config.auth.owner?.trim()
        ? config.auth.owner.trim()
        : undefined;
      if (
        trimmedExplicit !== undefined &&
        boundOwner !== undefined &&
        trimmedExplicit.toLowerCase() !== boundOwner.toLowerCase()
      ) {
        throw new ValidationError(
          `Fine-grained PAT is bound to resource owner "${boundOwner}" and cannot query owner "${trimmedExplicit}"`,
        );
      }
      return trimmedExplicit ?? resolveFineGrainedPatDefaultOwner(config.auth);
    }

    return trimmedExplicit;
  }

  function resolveTargetRepository(params: {
    explicitRepo: string | undefined;
    explicitOrg: string | undefined;
  }): { owner: string; repoName: string; fullName: string } {
    const rawRepo = params.explicitRepo?.trim();

    if (rawRepo && rawRepo.includes("/")) {
      const parsed = parseRepositorySlug(rawRepo, "repo");
      if (
        params.explicitOrg !== undefined &&
        params.explicitOrg.trim().toLowerCase() !== parsed.owner.toLowerCase()
      ) {
        throw new ValidationError(
          `Conflicting owner in "org" ("${params.explicitOrg}") and "repo" ("${parsed.fullName}")`,
        );
      }
      resolveEffectiveOwner(parsed.owner);

      if (
        config.auth.type === "github-actions" &&
        actionsContext?.repository !== undefined &&
        parsed.repo.toLowerCase() !==
          actionsContext.repository.repo.toLowerCase()
      ) {
        throw new ValidationError(
          `GitHub Actions GITHUB_TOKEN is scoped exclusively to "${actionsContext.repository.fullName}" and cannot query "${parsed.fullName}"`,
        );
      }

      return {
        owner: parsed.owner,
        repoName: parsed.repo,
        fullName: parsed.fullName,
      };
    }

    if (rawRepo) {
      const owner = resolveEffectiveOwner(params.explicitOrg);
      if (!owner) {
        throw new ValidationError(
          `Repository "${rawRepo}" is missing an owner: pass "owner/repo" or specify "org"`,
        );
      }
      if (
        config.auth.type === "github-actions" &&
        actionsContext?.repository !== undefined &&
        rawRepo.toLowerCase() !== actionsContext.repository.repo.toLowerCase()
      ) {
        throw new ValidationError(
          `GitHub Actions GITHUB_TOKEN is scoped exclusively to "${actionsContext.repository.fullName}" and cannot query "${owner}/${rawRepo}"`,
        );
      }
      return {
        owner,
        repoName: rawRepo,
        fullName: `${owner}/${rawRepo}`,
      };
    }

    if (
      config.auth.type === "github-actions" &&
      actionsContext?.repository !== undefined
    ) {
      resolveEffectiveOwner(params.explicitOrg);
      return {
        owner: actionsContext.repository.owner,
        repoName: actionsContext.repository.repo,
        fullName: actionsContext.repository.fullName,
      };
    }

    throw new ValidationError(
      'Option "repo" ("owner/repo") is required when querying by Issue/PR number outside a bound GitHub Actions repository',
    );
  }

  async function resolveTokenForOptionalOrg(
    org: string | undefined,
    signal?: AbortSignal,
  ): Promise<string> {
    if (
      org === undefined &&
      config.auth.type === "github-app" &&
      config.auth.installationId === undefined
    ) {
      throw new ValidationError(
        'Option "org" is required when using GitHub App auth without a fixed "installationId"',
      );
    }
    return tokenProvider.getToken(org, signal);
  }

  async function executeNodesActivity(
    query: NodesActivityQuery,
  ): Promise<NodesActivityResult> {
    const parsedQuery = nodesActivityQuerySchema.safeParse(query);
    if (!parsedQuery.success) {
      throw new ValidationError(
        `Invalid nodes activity query: ${parsedQuery.error.message}`,
      );
    }

    const actor = parsedQuery.data.actor;
    const normalizedTarget = actor?.toLowerCase();
    const includeProjects =
      parsedQuery.data.includeProjects ?? defaultIncludeProjects;
    assertProjectsSupported(includeProjects);

    const effectiveOwner = resolveEffectiveOwner(parsedQuery.data.org);
    const window = resolveTimeWindow({
      since: parsedQuery.data.since,
      ...(parsedQuery.data.until !== undefined
        ? { until: parsedQuery.data.until }
        : {}),
      nowMs: now(),
    });

    const token = await resolveTokenForOptionalOrg(
      effectiveOwner,
      query.signal,
    );
    const httpClient = new GitHubHttpClient({
      token,
      apiBaseUrl,
      graphqlUrl,
      userAgent,
      fetchImpl,
      signal: query.signal,
    });

    const uniqueIds = [...new Set(parsedQuery.data.ids)];
    const { nodes: fetchedNodes, warnings: fetchWarnings } =
      await fetchIssueAndPrNodes(httpClient, {
        nodeIds: uniqueIds,
        startIso: window.startIso,
        includeProjects,
      });

    const perNodeEditCount = new Map<FetchedIssueOrPrNode, number>();
    const needEditsNodeIdSet = new Set<string>();
    for (const fetched of fetchedNodes) {
      const itemNodeIds = collectNeedEditsNodeIdsFromFetchedNodes(
        [fetched],
        normalizedTarget,
        window.startMs,
        window.endMs,
      );
      perNodeEditCount.set(fetched, itemNodeIds.length);
      for (const id of itemNodeIds) {
        needEditsNodeIdSet.add(id);
      }
    }
    const needEditsNodeIds = [...needEditsNodeIdSet];

    const { editsByNodeId, warnings: editWarnings } =
      needEditsNodeIds.length > 0
        ? await fetchUserContentEditsBatch(httpClient, needEditsNodeIds)
        : { editsByNodeId: new Map<string, NodeEditHistory>(), warnings: [] };

    const warnings: ActivityWarning[] = [...fetchWarnings, ...editWarnings];
    const items: IssueOrPrActivityResult[] = [];
    const allEvents: IssueOrPrActivityEvent[] = [];

    for (const fetched of fetchedNodes) {
      const itemResult = buildIssueOrPrActivityResultFromNode({
        fetched,
        editsByNodeId,
        fetchedEditNodesCount: perNodeEditCount.get(fetched) ?? 0,
        editWarnings,
        actor,
        normalizedTarget,
        window,
      });
      items.push(itemResult);
      allEvents.push(...itemResult.events);
    }

    allEvents.sort(
      (a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt),
    );

    return {
      ids: uniqueIds,
      ...(actor !== undefined ? { actor } : {}),
      window: {
        startIso: window.startIso,
        endIso: window.endIso,
      },
      items,
      events: allEvents,
      meta: {
        requestedNodes: uniqueIds.length,
        resolvedNodes: items.length,
        fetchedEditNodes: needEditsNodeIds.length,
        warnings,
      },
    };
  }

  return {
    async getIssueOrPrActivity(
      query: IssueOrPrActivityQuery,
    ): Promise<IssueOrPrActivityResult> {
      const parsedQuery = issueOrPrActivityQuerySchema.safeParse(query);
      if (!parsedQuery.success) {
        throw new ValidationError(
          `Invalid issue/PR activity query: ${parsedQuery.error.message}`,
        );
      }

      if (parsedQuery.data.id !== undefined) {
        const batchResult = await executeNodesActivity({
          ids: [parsedQuery.data.id],
          since: parsedQuery.data.since,
          ...(parsedQuery.data.until !== undefined
            ? { until: parsedQuery.data.until }
            : {}),
          ...(parsedQuery.data.actor !== undefined
            ? { actor: parsedQuery.data.actor }
            : {}),
          ...(parsedQuery.data.org !== undefined
            ? { org: parsedQuery.data.org }
            : {}),
          ...(parsedQuery.data.includeProjects !== undefined
            ? { includeProjects: parsedQuery.data.includeProjects }
            : {}),
          ...(query.signal !== undefined ? { signal: query.signal } : {}),
        });

        const item = batchResult.items[0];
        if (!item) {
          throw new GitHubApiError({
            message: `GitHub Issue or PullRequest node "${parsedQuery.data.id}" not found or inaccessible`,
            status: 404,
            url: graphqlUrl,
          });
        }
        return item;
      }

      const actor = parsedQuery.data.actor;
      const normalizedTarget = actor?.toLowerCase();
      const includeProjects =
        parsedQuery.data.includeProjects ?? defaultIncludeProjects;
      assertProjectsSupported(includeProjects);

      const targetRepo = resolveTargetRepository({
        explicitRepo: parsedQuery.data.repo,
        explicitOrg: parsedQuery.data.org,
      });

      const window = resolveTimeWindow({
        since: parsedQuery.data.since,
        ...(parsedQuery.data.until !== undefined
          ? { until: parsedQuery.data.until }
          : {}),
        nowMs: now(),
      });

      const token = await resolveTokenForOptionalOrg(
        targetRepo.owner,
        query.signal,
      );
      const httpClient = new GitHubHttpClient({
        token,
        apiBaseUrl,
        graphqlUrl,
        userAgent,
        fetchImpl,
        signal: query.signal,
      });

      const fetched = await fetchRepoIssueOrPrByNumber(httpClient, {
        owner: targetRepo.owner,
        name: targetRepo.repoName,
        number: parsedQuery.data.number,
        startIso: window.startIso,
        includeProjects,
      });

      if (!fetched) {
        throw new GitHubApiError({
          message: `GitHub Issue or PullRequest "${targetRepo.fullName}#${parsedQuery.data.number}" not found or inaccessible`,
          status: 404,
          url: graphqlUrl,
        });
      }

      const needEditsNodeIds = collectNeedEditsNodeIdsFromFetchedNodes(
        [fetched],
        normalizedTarget,
        window.startMs,
        window.endMs,
      );

      const { editsByNodeId, warnings: editWarnings } =
        needEditsNodeIds.length > 0
          ? await fetchUserContentEditsBatch(httpClient, needEditsNodeIds)
          : { editsByNodeId: new Map<string, NodeEditHistory>(), warnings: [] };

      return buildIssueOrPrActivityResultFromNode({
        fetched,
        editsByNodeId,
        fetchedEditNodesCount: needEditsNodeIds.length,
        editWarnings,
        actor,
        normalizedTarget,
        window,
      });
    },

    async getNodesActivity(
      query: NodesActivityQuery,
    ): Promise<NodesActivityResult> {
      return executeNodesActivity(query);
    },

    async getUserDailyActivity(
      query: DailyActivityQuery,
    ): Promise<DailyActivityResult> {
      const parsedQuery = dailyActivityQuerySchema.safeParse(query);
      if (!parsedQuery.success) {
        throw new ValidationError(
          `Invalid activity query: ${parsedQuery.error.message}`,
        );
      }

      const includeProjects =
        parsedQuery.data.includeProjects ?? defaultIncludeProjects;
      assertProjectsSupported(includeProjects);

      const org = resolveEffectiveOwner(parsedQuery.data.org);
      if (!org) {
        throw new ValidationError(
          'Option "org" is required for getUserDailyActivity (unless bound via auth.owner or GITHUB_REPOSITORY)',
        );
      }

      const username = parsedQuery.data.username;
      const normalizedTarget = username.toLowerCase();
      const timeZone = parsedQuery.data.timeZone ?? DEFAULT_TIME_ZONE;

      // Step 1: Resolve target day window in UTC
      const window = resolveDayWindow(parsedQuery.data.date, timeZone);

      const token = await tokenProvider.getToken(org, query.signal);
      const httpClient = new GitHubHttpClient({
        token,
        apiBaseUrl,
        graphqlUrl,
        userAgent,
        fetchImpl,
        signal: query.signal,
      });

      // Step 2: Discover active repositories (single-repo direct lookup for github-actions; org/user scan otherwise)
      let scannedRepos: number;
      let activeRepos: Awaited<
        ReturnType<typeof listActiveOrgRepositories>
      >["activeRepos"];

      if (config.auth.type === "github-actions") {
        const boundRepo = actionsContext?.repository;
        const requestedRepos = parsedQuery.data.repos;
        let targetRepoName: string;

        if (requestedRepos && requestedRepos.length > 0) {
          const uniqueMap = new Map<string, string>();
          for (const r of requestedRepos) {
            const trimmed = r.trim();
            if (!uniqueMap.has(trimmed.toLowerCase())) {
              uniqueMap.set(trimmed.toLowerCase(), trimmed);
            }
          }
          const uniqueRepos = [...uniqueMap.values()];

          if (boundRepo) {
            const mismatch = uniqueRepos.find(
              (r) => r.toLowerCase() !== boundRepo.repo.toLowerCase(),
            );
            if (mismatch) {
              throw new ValidationError(
                `GitHub Actions GITHUB_TOKEN is scoped exclusively to "${boundRepo.fullName}" and cannot scan repository "${mismatch}"`,
              );
            }
            targetRepoName = boundRepo.repo;
          } else {
            if (uniqueRepos.length !== 1) {
              throw new ValidationError(
                'GitHub Actions GITHUB_TOKEN is scoped to a single repository: pass exactly one repository in "repos" or set auth.repository / GITHUB_REPOSITORY',
              );
            }
            targetRepoName = uniqueRepos[0]!;
          }
        } else {
          if (!boundRepo) {
            throw new ValidationError(
              'GitHub Actions GITHUB_TOKEN is scoped to a single repository: set GITHUB_REPOSITORY, auth.repository, or pass a single repository in "repos"',
            );
          }
          targetRepoName = boundRepo.repo;
        }

        const singleResult = await fetchSingleRepository(httpClient, {
          owner: org,
          name: targetRepoName,
          startMs: window.startMs,
        });
        scannedRepos = singleResult.scannedRepos;
        activeRepos = singleResult.activeRepos;
      } else {
        const listResult = await listActiveOrgRepositories(httpClient, {
          org,
          startMs: window.startMs,
          ...(parsedQuery.data.repos !== undefined
            ? { repoFilter: parsedQuery.data.repos }
            : {}),
          allowUserFallback:
            config.auth.type === "fine-grained-pat" ||
            config.auth.type === "token",
        });
        scannedRepos = listResult.scannedRepos;
        activeRepos = listResult.activeRepos;
      }

      const warnings: ActivityWarning[] = [];

      // Step 3: Concurrently execute Route A (GraphQL Issue/PR scan) and Route B (REST branch push scan)
      const [repoScans, branchPushResults] = await Promise.all([
        mapWithConcurrency(activeRepos, concurrency, (repo) =>
          scanRepositoryWork(httpClient, {
            org,
            repo,
            startIso: window.startIso,
            startMs: window.startMs,
            includeProjects,
          }),
        ),
        mapWithConcurrency(
          activeRepos.filter(
            (repo) =>
              repo.pushedAt !== null &&
              Date.parse(repo.pushedAt) >= window.startMs,
          ),
          concurrency,
          (repo) =>
            collectRepoBranchPushes(httpClient, {
              org,
              repo,
              username,
              startMs: window.startMs,
              endMs: window.endMs,
            }),
        ),
      ]);

      // Step 4: Batch-fetch userContentEdits for nodes requiring initialBody or diff calculation
      const needEditsNodeIds = collectNeedEditsNodeIdsFromScans(
        repoScans,
        normalizedTarget,
        window.startMs,
        window.endMs,
      );

      const { editsByNodeId, warnings: editWarnings } =
        needEditsNodeIds.length > 0
          ? await fetchUserContentEditsBatch(httpClient, needEditsNodeIds)
          : { editsByNodeId: new Map<string, NodeEditHistory>(), warnings: [] };

      warnings.push(...editWarnings);

      const events: DailyActivityEvent[] = [];

      for (const scan of repoScans) {
        events.push(
          ...buildEventsFromRepoScan({
            scan,
            editsByNodeId,
            username,
            normalizedTarget,
            startMs: window.startMs,
            endMs: window.endMs,
          }),
        );
      }

      for (const pushResult of branchPushResults) {
        warnings.push(...pushResult.warnings);
        events.push(...pushResult.events);
      }

      events.sort(
        (a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt),
      );

      return {
        org,
        username,
        date: window.date,
        timeZone: window.timeZone,
        window: {
          startIso: window.startIso,
          endIso: window.endIso,
        },
        events,
        meta: {
          scannedRepos,
          activeRepos: activeRepos.length,
          fetchedEditNodes: needEditsNodeIds.length,
          warnings,
        },
      };
    },
  };
}

function extractClientConfig(
  options: GitHubActivityClientConfig,
): GitHubActivityClientConfig {
  return {
    auth: options.auth,
    ...(options.apiBaseUrl !== undefined
      ? { apiBaseUrl: options.apiBaseUrl }
      : {}),
    ...(options.graphqlUrl !== undefined
      ? { graphqlUrl: options.graphqlUrl }
      : {}),
    ...(options.userAgent !== undefined
      ? { userAgent: options.userAgent }
      : {}),
    ...(options.concurrency !== undefined
      ? { concurrency: options.concurrency }
      : {}),
    ...(options.includeProjects !== undefined
      ? { includeProjects: options.includeProjects }
      : {}),
    ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  };
}

export async function getIssueOrPrActivity(
  options: GetIssueOrPrActivityOptions,
): Promise<IssueOrPrActivityResult> {
  const client = createGitHubActivityClient(extractClientConfig(options));

  const base = {
    since: options.since,
    ...(options.until !== undefined ? { until: options.until } : {}),
    ...(options.actor !== undefined ? { actor: options.actor } : {}),
    ...(options.org !== undefined ? { org: options.org } : {}),
    ...(options.includeProjects !== undefined
      ? { includeProjects: options.includeProjects }
      : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  };

  if (options.id !== undefined) {
    return client.getIssueOrPrActivity({
      ...base,
      id: options.id,
    });
  }

  return client.getIssueOrPrActivity({
    ...base,
    number: options.number,
    ...(options.repo !== undefined ? { repo: options.repo } : {}),
  });
}

export async function getNodesActivity(
  options: GetNodesActivityOptions,
): Promise<NodesActivityResult> {
  const client = createGitHubActivityClient(extractClientConfig(options));

  return client.getNodesActivity({
    ids: options.ids,
    since: options.since,
    ...(options.until !== undefined ? { until: options.until } : {}),
    ...(options.actor !== undefined ? { actor: options.actor } : {}),
    ...(options.org !== undefined ? { org: options.org } : {}),
    ...(options.includeProjects !== undefined
      ? { includeProjects: options.includeProjects }
      : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  });
}

export async function getUserDailyActivity(
  options: GetUserDailyActivityOptions,
): Promise<DailyActivityResult> {
  const client = createGitHubActivityClient(extractClientConfig(options));

  return client.getUserDailyActivity({
    ...(options.org !== undefined ? { org: options.org } : {}),
    username: options.username,
    date: options.date,
    ...(options.timeZone !== undefined ? { timeZone: options.timeZone } : {}),
    ...(options.repos !== undefined ? { repos: options.repos } : {}),
    ...(options.includeProjects !== undefined
      ? { includeProjects: options.includeProjects }
      : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  });
}
