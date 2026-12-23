import { REST_PAGE_SIZE, ZERO_SHA } from "../constants.ts";
import { GitHubApiError } from "../errors.ts";
import type { GitHubHttpClient } from "../github-client.ts";
import {
  restActivityResponseSchema,
  restCompareResponseSchema,
  type RestActivityItem,
} from "../schemas.ts";
import type {
  ActivityWarning,
  BranchCommitsPushedEvent,
  BranchPushCommit,
} from "../types.ts";
import type { ActiveRepo } from "./graphql.ts";

const BRANCH_REF_PREFIX = "refs/heads/";

export interface CollectBranchPushesResult {
  events: BranchCommitsPushedEvent[];
  warnings: ActivityWarning[];
}

function buildFallbackCompareUrl(
  org: string,
  repoName: string,
  baseRef: string,
  headSha: string,
): string {
  return `https://github.com/${encodeURIComponent(org)}/${encodeURIComponent(repoName)}/compare/${encodeURIComponent(baseRef)}...${encodeURIComponent(headSha)}`;
}

async function fetchCompareCommits(
  client: GitHubHttpClient,
  params: {
    org: string;
    repoName: string;
    baseRef: string;
    headSha: string;
  },
): Promise<{ compareUrl: string; commits: BranchPushCommit[] }> {
  const commits: BranchPushCommit[] = [];
  let compareUrl = buildFallbackCompareUrl(
    params.org,
    params.repoName,
    params.baseRef,
    params.headSha,
  );

  let nextPathOrUrl: string | null =
    `/repos/${encodeURIComponent(params.org)}/${encodeURIComponent(params.repoName)}/compare/${encodeURIComponent(params.baseRef)}...${encodeURIComponent(params.headSha)}?per_page=${REST_PAGE_SIZE}`;

  while (nextPathOrUrl) {
    const currentUrl: string = nextPathOrUrl;
    const res = await client.restGet({
      pathOrUrl: currentUrl,
      schema: restCompareResponseSchema,
    });

    if (res.data.html_url) {
      compareUrl = res.data.html_url;
    }

    for (const item of res.data.commits) {
      const commit: BranchPushCommit = {
        sha: item.sha,
        message: item.commit.message,
        authoredDate:
          item.commit.author?.date ?? item.commit.committer?.date ?? "",
        url: item.html_url,
      };
      if (item.author?.login) {
        commit.authorLogin = item.author.login;
      }
      commits.push(commit);
    }

    nextPathOrUrl = res.nextUrl;
  }

  return { compareUrl, commits };
}

export async function collectRepoBranchPushes(
  client: GitHubHttpClient,
  params: {
    org: string;
    repo: ActiveRepo;
    username: string;
    startMs: number;
    endMs: number;
  },
): Promise<CollectBranchPushesResult> {
  const normalizedTarget = params.username.toLowerCase();
  const matchedPushes: RestActivityItem[] = [];
  const warnings: ActivityWarning[] = [];

  let nextPathOrUrl: string | null =
    `/repos/${encodeURIComponent(params.org)}/${encodeURIComponent(params.repo.name)}/activity?actor=${encodeURIComponent(params.username)}&per_page=${REST_PAGE_SIZE}`;

  while (nextPathOrUrl) {
    const currentUrl: string = nextPathOrUrl;
    let page: RestActivityItem[];
    let nextUrl: string | null;

    try {
      const res = await client.restGet({
        pathOrUrl: currentUrl,
        schema: restActivityResponseSchema,
      });
      page = res.data;
      nextUrl = res.nextUrl;
    } catch (error) {
      if (
        error instanceof GitHubApiError &&
        (error.status === 404 || error.status === 409)
      ) {
        warnings.push({
          code: "ACTIVITY_UNAVAILABLE",
          repo: params.repo.fullName,
          message: `Repository activity endpoint returned HTTP ${error.status} for ${params.repo.fullName}`,
        });
        return { events: [], warnings };
      }
      throw error;
    }

    let reachedOlder = false;
    for (const item of page) {
      const ts = Date.parse(item.timestamp);
      if (Number.isNaN(ts)) {
        continue;
      }
      if (ts < params.startMs) {
        reachedOlder = true;
        continue;
      }
      if (ts > params.endMs) {
        continue;
      }
      if (
        item.activity_type !== "push" &&
        item.activity_type !== "force_push"
      ) {
        continue;
      }
      if (!item.ref.startsWith(BRANCH_REF_PREFIX)) {
        continue;
      }
      if (
        item.actor?.login &&
        item.actor.login.toLowerCase() !== normalizedTarget
      ) {
        continue;
      }
      matchedPushes.push(item);
    }

    if (reachedOlder || !nextUrl || page.length === 0) {
      break;
    }

    nextPathOrUrl = nextUrl;
  }

  const events: BranchCommitsPushedEvent[] = [];

  for (const push of matchedPushes) {
    const branch = push.ref.slice(BRANCH_REF_PREFIX.length);
    const isNewBranch = push.before === ZERO_SHA;
    const baseRef = isNewBranch ? params.repo.defaultBranch : push.before;

    if (!baseRef) {
      warnings.push({
        code: "MISSING_DEFAULT_BRANCH",
        repo: params.repo.fullName,
        message: `Cannot compare initial push on branch "${branch}" because repository has no default branch`,
      });
      events.push({
        kind: "branch_commits_pushed",
        occurredAt: push.timestamp,
        repo: params.repo.fullName,
        branch,
        isForcePush: push.activity_type === "force_push",
        beforeSha: push.before,
        afterSha: push.after,
        compareUrl: buildFallbackCompareUrl(
          params.org,
          params.repo.name,
          push.before,
          push.after,
        ),
        commits: [],
      });
      continue;
    }

    try {
      const compared = await fetchCompareCommits(client, {
        org: params.org,
        repoName: params.repo.name,
        baseRef,
        headSha: push.after,
      });

      events.push({
        kind: "branch_commits_pushed",
        occurredAt: push.timestamp,
        repo: params.repo.fullName,
        branch,
        isForcePush: push.activity_type === "force_push",
        beforeSha: push.before,
        afterSha: push.after,
        compareUrl: compared.compareUrl,
        commits: compared.commits,
      });
    } catch (error) {
      if (
        error instanceof GitHubApiError &&
        (error.status === 404 || error.status === 422)
      ) {
        warnings.push({
          code: "COMPARE_UNAVAILABLE",
          repo: params.repo.fullName,
          message: `Compare ${baseRef}...${push.after} unavailable (HTTP ${error.status})`,
        });
        events.push({
          kind: "branch_commits_pushed",
          occurredAt: push.timestamp,
          repo: params.repo.fullName,
          branch,
          isForcePush: push.activity_type === "force_push",
          beforeSha: push.before,
          afterSha: push.after,
          compareUrl: buildFallbackCompareUrl(
            params.org,
            params.repo.name,
            baseRef,
            push.after,
          ),
          commits: [],
        });
        continue;
      }
      throw error;
    }
  }

  return { events, warnings };
}
