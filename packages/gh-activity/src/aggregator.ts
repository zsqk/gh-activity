import {
  createTokenProvider,
  resolveFineGrainedPatDefaultOwner,
  resolveGitHubActionsContext,
  type TokenProvider,
} from "./auth.ts";
import { collectRepoBranchPushes } from "./collectors/branch-push.ts";
import {
  fetchSingleRepository,
  fetchUserContentEditsBatch,
  listActiveOrgRepositories,
  scanRepositoryWork,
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
import { ValidationError } from "./errors.ts";
import { GitHubHttpClient } from "./github-client.ts";
import {
  clientConfigSchema,
  dailyActivityQuerySchema,
  type RawTimelineNode,
} from "./schemas.ts";
import { resolveDayWindow } from "./time.ts";
import { extractMetaUpdates } from "./transformers/meta-replay.ts";
import { resolveBodyAndDiffs } from "./transformers/text-diff.ts";
import type {
  ActivityWarning,
  CommentType,
  DailyActivityEvent,
  DailyActivityQuery,
  DailyActivityResult,
  GetUserDailyActivityOptions,
  GitHubActivityClient,
  GitHubActivityClientConfig,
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
  normalizedTarget: string,
): boolean {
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
  normalizedTarget: string;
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

function collectNeedEditsNodeIds(
  scans: readonly RepoWorkScanResult[],
  normalizedTarget: string,
  startMs: number,
  endMs: number,
): string[] {
  const nodeIds = new Set<string>();

  for (const scan of scans) {
    for (const issue of scan.issues) {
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

    for (const pr of scan.pullRequests) {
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

    // REST fallback comments have updated_at >= startIso; fetch edits when updated after creation
    for (const comment of scan.fallbackIssueComments) {
      if (comment.updated_at !== comment.created_at) {
        nodeIds.add(comment.node_id);
      }
    }

    for (const reviewComment of scan.fallbackReviewComments) {
      if (reviewComment.updated_at !== reviewComment.created_at) {
        nodeIds.add(reviewComment.node_id);
      }
    }
  }

  return [...nodeIds];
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

  const emitCommentEvents = (input: {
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
  }): void => {
    const editRecord = editsByNodeId.get(input.id);
    const { initialBody, diffs } = resolveBodyAndDiffs({
      label: `${repoFullName}#${input.targetNumber}:${input.commentType}`,
      currentBody: input.body,
      createdAt: input.createdAt,
      includesCreatedEdit:
        editRecord?.includesCreatedEdit ?? input.includesCreatedEdit,
      rawEdits: editRecord?.edits ?? [],
      targetUser: username,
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
        repo: repoFullName,
        targetNumber: input.targetNumber,
        url: input.url,
        diff: diffItem.diff,
      });
    }
  };

  for (const issue of scan.issues) {
    const issueEdits = editsByNodeId.get(issue.id);
    const { initialBody, diffs } = resolveBodyAndDiffs({
      label: `${repoFullName}#${issue.number}`,
      currentBody: issue.body,
      createdAt: issue.createdAt,
      includesCreatedEdit:
        issueEdits?.includesCreatedEdit ?? issue.includesCreatedEdit,
      rawEdits: issueEdits?.edits ?? [],
      targetUser: username,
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
        targetUser: username,
        startMs,
        endMs,
      }),
    );

    for (const comment of issue.comments.nodes) {
      if (!comment) {
        continue;
      }
      emitCommentEvents({
        id: comment.id,
        kind: "issue_comment_created",
        commentType: "issue_comment",
        targetNumber: issue.number,
        url: comment.url,
        body: comment.body,
        createdAt: comment.createdAt,
        includesCreatedEdit: comment.includesCreatedEdit,
        authorLogin: comment.author?.login,
      });
    }
  }

  for (const pr of scan.pullRequests) {
    const prEdits = editsByNodeId.get(pr.id);
    const { initialBody, diffs } = resolveBodyAndDiffs({
      label: `${repoFullName}#${pr.number}`,
      currentBody: pr.body,
      createdAt: pr.createdAt,
      includesCreatedEdit:
        prEdits?.includesCreatedEdit ?? pr.includesCreatedEdit,
      rawEdits: prEdits?.edits ?? [],
      targetUser: username,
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
      .map(
        (req) => req?.requestedReviewer?.login ?? req?.requestedReviewer?.slug,
      )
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
        targetUser: username,
        startMs,
        endMs,
      }),
    );

    for (const comment of pr.comments.nodes) {
      if (!comment) {
        continue;
      }
      emitCommentEvents({
        id: comment.id,
        kind: "pr_comment_created",
        commentType: "pr_issue_comment",
        targetNumber: pr.number,
        url: comment.url,
        body: comment.body,
        createdAt: comment.createdAt,
        includesCreatedEdit: comment.includesCreatedEdit,
        authorLogin: comment.author?.login,
      });
    }

    for (const review of pr.reviews.nodes) {
      if (!review?.submittedAt) {
        continue;
      }
      emitCommentEvents({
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
        });
      }
    }
  }

  for (const fallbackComment of scan.fallbackIssueComments) {
    const targetNumber = parseIssueOrPrNumberFromUrl(fallbackComment.issue_url);
    if (targetNumber === null) {
      continue;
    }
    const isPr = fallbackComment.html_url.includes("/pull/");
    emitCommentEvents({
      id: fallbackComment.node_id,
      kind: isPr ? "pr_comment_created" : "issue_comment_created",
      commentType: isPr ? "pr_issue_comment" : "issue_comment",
      targetNumber,
      url: fallbackComment.html_url,
      body: fallbackComment.body ?? "",
      createdAt: fallbackComment.created_at,
      includesCreatedEdit: false,
      authorLogin: fallbackComment.user?.login,
    });
  }

  for (const fallbackReview of scan.fallbackReviewComments) {
    const targetNumber = parseIssueOrPrNumberFromUrl(
      fallbackReview.pull_request_url,
    );
    if (targetNumber === null) {
      continue;
    }
    emitCommentEvents({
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
    });
  }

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

  return {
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
      const needEditsNodeIds = collectNeedEditsNodeIds(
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
