import {
  COMMENTS_TAIL_SIZE,
  EDIT_BATCH_SIZE,
  ISSUE_PR_PAGE_SIZE,
  NODE_BATCH_SIZE,
  REPO_PAGE_SIZE,
  REST_PAGE_SIZE,
  REVIEWS_TAIL_SIZE,
  REVIEW_THREADS_TAIL_SIZE,
  REVIEW_THREAD_COMMENTS_TAIL_SIZE,
  TIMELINE_PAGE_SIZE,
  USER_CONTENT_EDITS_PAGE_SIZE,
} from "../constants.ts";
import { GitHubApiError } from "../errors.ts";
import type { GitHubHttpClient, GraphQLResult } from "../github-client.ts";
import {
  fetchContentEditsGraphQLResponseSchema,
  fetchIssueAndPrNodesGraphQLResponseSchema,
  fetchRepoIssueOrPrByNumberGraphQLResponseSchema,
  fetchSingleNodeEditsGraphQLResponseSchema,
  orgReposGraphQLResponseSchema,
  restIssueCommentsResponseSchema,
  restPullReviewCommentsResponseSchema,
  scanRepoWorkGraphQLResponseSchema,
  singleRepoMetaGraphQLResponseSchema,
  timelinePageGraphQLResponseSchema,
  userReposGraphQLResponseSchema,
  type GraphQLIssueNode,
  type GraphQLPullRequestNode,
  type OrgReposGraphQLResponse,
  type RawEditNode,
  type RawTimelineNode,
  type RestIssueComment,
  type RestPullReviewComment,
  type ScanRepoWorkGraphQLResponse,
  type SingleRepoMetaGraphQLResponse,
  type UserReposGraphQLResponse,
} from "../schemas.ts";
import type { ActivityWarning } from "../types.ts";

export interface ActiveRepo {
  name: string;
  fullName: string;
  updatedAt: string;
  pushedAt: string | null;
  defaultBranch: string | null;
}

export interface ListActiveReposResult {
  scannedRepos: number;
  activeRepos: ActiveRepo[];
}

export interface RepoWorkScanResult {
  repo: ActiveRepo;
  issues: GraphQLIssueNode[];
  pullRequests: GraphQLPullRequestNode[];
  fallbackIssueComments: RestIssueComment[];
  fallbackReviewComments: RestPullReviewComment[];
}

export type FetchedIssueOrPrNode =
  | {
      kind: "issue";
      repoFullName: string;
      issue: GraphQLIssueNode;
      fallbackIssueComments: RestIssueComment[];
      fallbackReviewComments: [];
    }
  | {
      kind: "pull_request";
      repoFullName: string;
      pullRequest: GraphQLPullRequestNode;
      fallbackIssueComments: RestIssueComment[];
      fallbackReviewComments: RestPullReviewComment[];
    };

export interface FetchIssueAndPrNodesResult {
  nodes: FetchedIssueOrPrNode[];
  missingIds: string[];
  warnings: ActivityWarning[];
}

export interface NodeEditHistory {
  includesCreatedEdit: boolean;
  edits: RawEditNode[];
}

export interface FetchEditsResult {
  editsByNodeId: Map<string, NodeEditHistory>;
  warnings: ActivityWarning[];
}

const LIST_ORG_REPOS_QUERY = `
query ListOrgRepos($org: String!, $cursor: String) {
  organization(login: $org) {
    repositories(
      first: ${REPO_PAGE_SIZE}
      after: $cursor
      orderBy: { field: UPDATED_AT, direction: DESC }
    ) {
      pageInfo { hasNextPage endCursor }
      nodes {
        name
        updatedAt
        pushedAt
        defaultBranchRef { name }
      }
    }
  }
}
`;

const LIST_USER_REPOS_QUERY = `
query ListUserRepos($login: String!, $cursor: String) {
  user(login: $login) {
    repositories(
      first: ${REPO_PAGE_SIZE}
      after: $cursor
      ownerAffiliations: [OWNER]
      orderBy: { field: UPDATED_AT, direction: DESC }
    ) {
      pageInfo { hasNextPage endCursor }
      nodes {
        name
        updatedAt
        pushedAt
        defaultBranchRef { name }
      }
    }
  }
}
`;

const GET_REPOSITORY_META_QUERY = `
query GetRepositoryMeta($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    name
    updatedAt
    pushedAt
    defaultBranchRef { name }
  }
}
`;

function buildTimelineFragments(
  includeProjects: boolean,
  isPullRequest: boolean,
): string {
  const projectFragment = includeProjects
    ? `... on ProjectV2ItemStatusChangedEvent { createdAt actor { login } previousStatus status }`
    : "";

  const commonFragments = `
    __typename
    ... on RenamedTitleEvent { createdAt actor { login } previousTitle currentTitle }
    ... on LabeledEvent { createdAt actor { login } label { name } }
    ... on UnlabeledEvent { createdAt actor { login } label { name } }
    ... on AssignedEvent {
      createdAt
      actor { login }
      assignee {
        ... on User { login }
        ... on Bot { login }
        ... on Mannequin { login }
      }
    }
    ... on UnassignedEvent {
      createdAt
      actor { login }
      assignee {
        ... on User { login }
        ... on Bot { login }
        ... on Mannequin { login }
      }
    }
    ... on MilestonedEvent { createdAt actor { login } milestoneTitle }
    ... on DemilestonedEvent { createdAt actor { login } milestoneTitle }
    ... on ClosedEvent { createdAt actor { login } stateReason }
    ... on ReopenedEvent { createdAt actor { login } }
    ... on LockedEvent { createdAt actor { login } }
    ... on UnlockedEvent { createdAt actor { login } }
    ${projectFragment}
  `;

  if (!isPullRequest) {
    return commonFragments;
  }

  return `
    ${commonFragments}
    ... on ReviewRequestedEvent {
      createdAt
      actor { login }
      requestedReviewer {
        ... on User { login }
        ... on Team { slug }
        ... on Bot { login }
        ... on Mannequin { login }
      }
    }
    ... on ReviewRequestRemovedEvent {
      createdAt
      actor { login }
      requestedReviewer {
        ... on User { login }
        ... on Team { slug }
        ... on Bot { login }
        ... on Mannequin { login }
      }
    }
    ... on ReadyForReviewEvent { createdAt actor { login } }
    ... on ConvertToDraftEvent { createdAt actor { login } }
    ... on BaseRefChangedEvent { createdAt actor { login } previousRefName currentRefName }
    ... on MergedEvent { createdAt actor { login } mergeRefName }
  `;
}

function buildIssueFields(includeProjects: boolean): string {
  const issueTimeline = buildTimelineFragments(includeProjects, false);
  return `
    id
    number
    title
    url
    body
    createdAt
    updatedAt
    lastEditedAt
    includesCreatedEdit
    author { login }
    labels(first: 50) { nodes { name } }
    assignees(first: 20) { nodes { login } }
    milestone { title }
    comments(last: ${COMMENTS_TAIL_SIZE}) {
      totalCount
      nodes {
        id
        url
        body
        createdAt
        lastEditedAt
        includesCreatedEdit
        author { login }
      }
    }
    timelineItems(first: ${TIMELINE_PAGE_SIZE}, since: $startIso) {
      pageInfo { hasNextPage endCursor }
      nodes {
        ${issueTimeline}
      }
    }
  `;
}

function buildPullRequestFields(includeProjects: boolean): string {
  const prTimeline = buildTimelineFragments(includeProjects, true);
  return `
    id
    number
    title
    url
    body
    headRefName
    baseRefName
    isDraft
    createdAt
    updatedAt
    closedAt
    mergedAt
    lastEditedAt
    includesCreatedEdit
    author { login }
    labels(first: 50) { nodes { name } }
    assignees(first: 20) { nodes { login } }
    milestone { title }
    reviewRequests(first: 20) {
      nodes {
        requestedReviewer {
          ... on User { login }
          ... on Team { slug }
          ... on Bot { login }
          ... on Mannequin { login }
        }
      }
    }
    comments(last: ${COMMENTS_TAIL_SIZE}) {
      totalCount
      nodes {
        id
        url
        body
        createdAt
        lastEditedAt
        includesCreatedEdit
        author { login }
      }
    }
    reviews(last: ${REVIEWS_TAIL_SIZE}) {
      nodes {
        id
        url
        state
        body
        submittedAt
        lastEditedAt
        includesCreatedEdit
        author { login }
      }
    }
    reviewThreads(last: ${REVIEW_THREADS_TAIL_SIZE}) {
      pageInfo { hasNextPage endCursor }
      nodes {
        comments(last: ${REVIEW_THREAD_COMMENTS_TAIL_SIZE}) {
          pageInfo { hasNextPage endCursor }
          nodes {
            id
            url
            path
            body
            createdAt
            lastEditedAt
            includesCreatedEdit
            author { login }
          }
        }
      }
    }
    timelineItems(first: ${TIMELINE_PAGE_SIZE}, since: $startIso) {
      pageInfo { hasNextPage endCursor }
      nodes {
        ${prTimeline}
      }
    }
  `;
}

function buildScanRepoWorkQuery(includeProjects: boolean): string {
  const issueFields = buildIssueFields(includeProjects);
  const prFields = buildPullRequestFields(includeProjects);

  return `
query ScanRepoWork(
  $owner: String!
  $name: String!
  $startIso: DateTime!
  $issueCursor: String
  $prCursor: String
  $includeIssues: Boolean!
  $includePrs: Boolean!
) {
  repository(owner: $owner, name: $name) {
    issues(
      first: ${ISSUE_PR_PAGE_SIZE}
      after: $issueCursor
      orderBy: { field: UPDATED_AT, direction: DESC }
    ) @include(if: $includeIssues) {
      pageInfo { hasNextPage endCursor }
      nodes {
        ${issueFields}
      }
    }

    pullRequests(
      first: ${ISSUE_PR_PAGE_SIZE}
      after: $prCursor
      orderBy: { field: UPDATED_AT, direction: DESC }
    ) @include(if: $includePrs) {
      pageInfo { hasNextPage endCursor }
      nodes {
        ${prFields}
      }
    }
  }
}
`;
}

function buildFetchIssueAndPrNodesQuery(includeProjects: boolean): string {
  const issueFields = buildIssueFields(includeProjects);
  const prFields = buildPullRequestFields(includeProjects);

  return `
query FetchIssueAndPrNodes($nodeIds: [ID!]!, $startIso: DateTime!) {
  nodes(ids: $nodeIds) {
    __typename
    ... on Issue {
      repository { nameWithOwner }
      ${issueFields}
    }
    ... on PullRequest {
      repository { nameWithOwner }
      ${prFields}
    }
  }
}
`;
}

function buildFetchRepoIssueOrPrByNumberQuery(
  includeProjects: boolean,
): string {
  const issueFields = buildIssueFields(includeProjects);
  const prFields = buildPullRequestFields(includeProjects);

  return `
query FetchRepoIssueOrPrByNumber(
  $owner: String!
  $name: String!
  $number: Int!
  $startIso: DateTime!
) {
  repository(owner: $owner, name: $name) {
    nameWithOwner
    issueOrPullRequest(number: $number) {
      __typename
      ... on Issue {
        ${issueFields}
      }
      ... on PullRequest {
        ${prFields}
      }
    }
  }
}
`;
}

function buildTimelinePaginationQuery(
  includeProjects: boolean,
  isPullRequest: boolean,
): string {
  const targetType = isPullRequest ? "PullRequest" : "Issue";
  const fragments = buildTimelineFragments(includeProjects, isPullRequest);

  return `
query FetchMoreTimeline($id: ID!, $startIso: DateTime!, $cursor: String!) {
  node(id: $id) {
    ... on ${targetType} {
      timelineItems(first: ${TIMELINE_PAGE_SIZE}, since: $startIso, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          ${fragments}
        }
      }
    }
  }
}
`;
}

const FETCH_CONTENT_EDITS_QUERY = `
query FetchContentEdits($nodeIds: [ID!]!) {
  nodes(ids: $nodeIds) {
    __typename
    ... on Issue {
      id
      includesCreatedEdit
      userContentEdits(first: ${USER_CONTENT_EDITS_PAGE_SIZE}) {
        pageInfo { hasNextPage endCursor }
        nodes { editedAt deletedAt diff editor { login } }
      }
    }
    ... on PullRequest {
      id
      includesCreatedEdit
      userContentEdits(first: ${USER_CONTENT_EDITS_PAGE_SIZE}) {
        pageInfo { hasNextPage endCursor }
        nodes { editedAt deletedAt diff editor { login } }
      }
    }
    ... on IssueComment {
      id
      includesCreatedEdit
      userContentEdits(first: ${USER_CONTENT_EDITS_PAGE_SIZE}) {
        pageInfo { hasNextPage endCursor }
        nodes { editedAt deletedAt diff editor { login } }
      }
    }
    ... on PullRequestReview {
      id
      includesCreatedEdit
      userContentEdits(first: ${USER_CONTENT_EDITS_PAGE_SIZE}) {
        pageInfo { hasNextPage endCursor }
        nodes { editedAt deletedAt diff editor { login } }
      }
    }
    ... on PullRequestReviewComment {
      id
      includesCreatedEdit
      userContentEdits(first: ${USER_CONTENT_EDITS_PAGE_SIZE}) {
        pageInfo { hasNextPage endCursor }
        nodes { editedAt deletedAt diff editor { login } }
      }
    }
  }
}
`;

const FETCH_MORE_NODE_EDITS_QUERY = `
query FetchMoreNodeEdits($id: ID!, $cursor: String!) {
  node(id: $id) {
    __typename
    ... on Issue {
      id
      includesCreatedEdit
      userContentEdits(first: ${USER_CONTENT_EDITS_PAGE_SIZE}, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes { editedAt deletedAt diff editor { login } }
      }
    }
    ... on PullRequest {
      id
      includesCreatedEdit
      userContentEdits(first: ${USER_CONTENT_EDITS_PAGE_SIZE}, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes { editedAt deletedAt diff editor { login } }
      }
    }
    ... on IssueComment {
      id
      includesCreatedEdit
      userContentEdits(first: ${USER_CONTENT_EDITS_PAGE_SIZE}, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes { editedAt deletedAt diff editor { login } }
      }
    }
    ... on PullRequestReview {
      id
      includesCreatedEdit
      userContentEdits(first: ${USER_CONTENT_EDITS_PAGE_SIZE}, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes { editedAt deletedAt diff editor { login } }
      }
    }
    ... on PullRequestReviewComment {
      id
      includesCreatedEdit
      userContentEdits(first: ${USER_CONTENT_EDITS_PAGE_SIZE}, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes { editedAt deletedAt diff editor { login } }
      }
    }
  }
}
`;

function parseRepoOwnerAndName(
  nameWithOwner: string,
): { owner: string; repoName: string } | null {
  const slashIdx = nameWithOwner.indexOf("/");
  if (slashIdx <= 0 || slashIdx >= nameWithOwner.length - 1) {
    return null;
  }
  return {
    owner: nameWithOwner.slice(0, slashIdx),
    repoName: nameWithOwner.slice(slashIdx + 1),
  };
}

export async function fetchSingleRepository(
  client: GitHubHttpClient,
  params: {
    owner: string;
    name: string;
    startMs: number;
  },
): Promise<ListActiveReposResult> {
  const result: GraphQLResult<SingleRepoMetaGraphQLResponse> =
    await client.graphql({
      query: GET_REPOSITORY_META_QUERY,
      variables: { owner: params.owner, name: params.name },
      schema: singleRepoMetaGraphQLResponseSchema,
      allowPartialErrors: true,
    });

  const fatalErrors = result.errors.filter(
    (error) => error.type !== "NOT_FOUND",
  );
  if (fatalErrors.length > 0) {
    const summary = fatalErrors
      .map((e) => (e.type ? `[${e.type}] ${e.message}` : e.message))
      .join("; ");
    throw new GitHubApiError({
      message: `GitHub GraphQL returned errors: ${summary}`,
      status: 200,
      url: client.graphqlUrl,
      graphqlErrors: fatalErrors,
    });
  }

  const node = result.data.repository;
  if (!node) {
    throw new GitHubApiError({
      message: `GitHub repository "${params.owner}/${params.name}" not found or inaccessible`,
      status: 404,
      url: client.graphqlUrl,
    });
  }

  const updatedMs = Date.parse(node.updatedAt);
  const pushedMs = node.pushedAt ? Date.parse(node.pushedAt) : Number.NaN;
  const isActive =
    (!Number.isNaN(updatedMs) && updatedMs >= params.startMs) ||
    (!Number.isNaN(pushedMs) && pushedMs >= params.startMs);

  return {
    scannedRepos: 1,
    activeRepos: isActive
      ? [
          {
            name: node.name,
            fullName: `${params.owner}/${node.name}`,
            updatedAt: node.updatedAt,
            pushedAt: node.pushedAt,
            defaultBranch: node.defaultBranchRef?.name ?? null,
          },
        ]
      : [],
  };
}

export async function listActiveOrgRepositories(
  client: GitHubHttpClient,
  params: {
    org: string;
    startMs: number;
    repoFilter?: readonly string[];
    allowUserFallback?: boolean;
  },
): Promise<ListActiveReposResult> {
  const filterSet = params.repoFilter
    ? new Set(params.repoFilter.map((name) => name.toLowerCase()))
    : null;
  const matchedFilterNames = new Set<string>();

  let cursor: string | null = null;
  let scannedRepos = 0;
  let useUserQuery = false;
  const activeRepos: ActiveRepo[] = [];

  while (true) {
    const currentCursor: string | null = cursor;
    let nodes: Array<{
      name: string;
      updatedAt: string;
      pushedAt: string | null;
      defaultBranchRef: { name: string } | null;
    } | null>;
    let pageInfo: { hasNextPage: boolean; endCursor: string | null };

    if (!useUserQuery) {
      const result: GraphQLResult<OrgReposGraphQLResponse> =
        await client.graphql({
          query: LIST_ORG_REPOS_QUERY,
          variables: { org: params.org, cursor: currentCursor },
          schema: orgReposGraphQLResponseSchema,
          allowPartialErrors: params.allowUserFallback === true,
        });

      const fatalErrors = result.errors.filter(
        (error) => error.type !== "NOT_FOUND",
      );
      if (fatalErrors.length > 0) {
        const summary = fatalErrors
          .map((e) => (e.type ? `[${e.type}] ${e.message}` : e.message))
          .join("; ");
        throw new GitHubApiError({
          message: `GitHub GraphQL returned errors: ${summary}`,
          status: 200,
          url: client.graphqlUrl,
          graphqlErrors: fatalErrors,
        });
      }

      const orgData = result.data.organization;
      if (!orgData) {
        if (params.allowUserFallback && currentCursor === null) {
          useUserQuery = true;
          continue;
        }
        throw new GitHubApiError({
          message: `GitHub organization "${params.org}" not found or inaccessible`,
          status: 404,
          url: client.graphqlUrl,
        });
      }

      nodes = orgData.repositories.nodes;
      pageInfo = orgData.repositories.pageInfo;
    } else {
      const userResult: GraphQLResult<UserReposGraphQLResponse> =
        await client.graphql({
          query: LIST_USER_REPOS_QUERY,
          variables: { login: params.org, cursor: currentCursor },
          schema: userReposGraphQLResponseSchema,
          allowPartialErrors: true,
        });

      const fatalErrors = userResult.errors.filter(
        (error) => error.type !== "NOT_FOUND",
      );
      if (fatalErrors.length > 0) {
        const summary = fatalErrors
          .map((e) => (e.type ? `[${e.type}] ${e.message}` : e.message))
          .join("; ");
        throw new GitHubApiError({
          message: `GitHub GraphQL returned errors: ${summary}`,
          status: 200,
          url: client.graphqlUrl,
          graphqlErrors: fatalErrors,
        });
      }

      const userData = userResult.data.user;
      if (!userData) {
        throw new GitHubApiError({
          message: `GitHub organization or user "${params.org}" not found or inaccessible`,
          status: 404,
          url: client.graphqlUrl,
        });
      }

      nodes = userData.repositories.nodes;
      pageInfo = userData.repositories.pageInfo;
    }

    let reachedOlderUpdatedAt = false;

    for (const node of nodes) {
      if (!node) {
        continue;
      }
      scannedRepos += 1;

      const updatedMs = Date.parse(node.updatedAt);
      const pushedMs = node.pushedAt ? Date.parse(node.pushedAt) : Number.NaN;
      const isUpdatedActive =
        !Number.isNaN(updatedMs) && updatedMs >= params.startMs;
      const isPushedActive =
        !Number.isNaN(pushedMs) && pushedMs >= params.startMs;

      if (!isUpdatedActive) {
        reachedOlderUpdatedAt = true;
      }

      if (!isUpdatedActive && !isPushedActive) {
        continue;
      }

      const lowerName = node.name.toLowerCase();
      if (filterSet) {
        if (!filterSet.has(lowerName)) {
          continue;
        }
        matchedFilterNames.add(lowerName);
      }

      activeRepos.push({
        name: node.name,
        fullName: `${params.org}/${node.name}`,
        updatedAt: node.updatedAt,
        pushedAt: node.pushedAt,
        defaultBranch: node.defaultBranchRef?.name ?? null,
      });
    }

    const foundAllFiltered =
      filterSet !== null && matchedFilterNames.size >= filterSet.size;
    if (
      !pageInfo.hasNextPage ||
      !pageInfo.endCursor ||
      reachedOlderUpdatedAt ||
      foundAllFiltered
    ) {
      break;
    }

    cursor = pageInfo.endCursor;
  }

  return { scannedRepos, activeRepos };
}

async function fetchRemainingTimelineNodes(
  client: GitHubHttpClient,
  params: {
    nodeId: string;
    startIso: string;
    initialCursor: string;
    includeProjects: boolean;
    isPullRequest: boolean;
  },
): Promise<RawTimelineNode[]> {
  const query = buildTimelinePaginationQuery(
    params.includeProjects,
    params.isPullRequest,
  );
  const extraNodes: RawTimelineNode[] = [];
  let cursor: string | null = params.initialCursor;

  while (cursor) {
    const currentCursor: string = cursor;
    const res = await client.graphql({
      query,
      variables: {
        id: params.nodeId,
        startIso: params.startIso,
        cursor: currentCursor,
      },
      schema: timelinePageGraphQLResponseSchema,
    });

    const timeline = res.data.node?.timelineItems;
    if (!timeline) {
      break;
    }

    for (const item of timeline.nodes) {
      if (item) {
        extraNodes.push(item);
      }
    }

    cursor = timeline.pageInfo.hasNextPage ? timeline.pageInfo.endCursor : null;
  }

  return extraNodes;
}

async function fetchIssueCommentsFromPath(
  client: GitHubHttpClient,
  params: {
    initialPath: string;
    seenNodeIds: ReadonlySet<string>;
  },
): Promise<RestIssueComment[]> {
  const collected: RestIssueComment[] = [];
  let nextPathOrUrl: string | null = params.initialPath;

  while (nextPathOrUrl) {
    const currentUrl: string = nextPathOrUrl;
    const res = await client.restGet({
      pathOrUrl: currentUrl,
      schema: restIssueCommentsResponseSchema,
    });

    for (const comment of res.data) {
      if (!params.seenNodeIds.has(comment.node_id)) {
        collected.push(comment);
      }
    }

    nextPathOrUrl = res.nextUrl;
  }

  return collected;
}

async function fetchPullReviewCommentsFromPath(
  client: GitHubHttpClient,
  params: {
    initialPath: string;
    seenNodeIds: ReadonlySet<string>;
  },
): Promise<RestPullReviewComment[]> {
  const collected: RestPullReviewComment[] = [];
  let nextPathOrUrl: string | null = params.initialPath;

  while (nextPathOrUrl) {
    const currentUrl: string = nextPathOrUrl;
    const res = await client.restGet({
      pathOrUrl: currentUrl,
      schema: restPullReviewCommentsResponseSchema,
    });

    for (const comment of res.data) {
      if (!params.seenNodeIds.has(comment.node_id)) {
        collected.push(comment);
      }
    }

    nextPathOrUrl = res.nextUrl;
  }

  return collected;
}

async function fetchRepoIssueCommentsFallback(
  client: GitHubHttpClient,
  params: {
    org: string;
    repoName: string;
    startIso: string;
    seenNodeIds: ReadonlySet<string>;
  },
): Promise<RestIssueComment[]> {
  return fetchIssueCommentsFromPath(client, {
    initialPath: `/repos/${encodeURIComponent(params.org)}/${encodeURIComponent(params.repoName)}/issues/comments?since=${encodeURIComponent(params.startIso)}&per_page=${REST_PAGE_SIZE}`,
    seenNodeIds: params.seenNodeIds,
  });
}

async function fetchRepoPullReviewCommentsFallback(
  client: GitHubHttpClient,
  params: {
    org: string;
    repoName: string;
    startIso: string;
    seenNodeIds: ReadonlySet<string>;
  },
): Promise<RestPullReviewComment[]> {
  return fetchPullReviewCommentsFromPath(client, {
    initialPath: `/repos/${encodeURIComponent(params.org)}/${encodeURIComponent(params.repoName)}/pulls/comments?since=${encodeURIComponent(params.startIso)}&per_page=${REST_PAGE_SIZE}`,
    seenNodeIds: params.seenNodeIds,
  });
}

async function fetchSingleIssueCommentsFallback(
  client: GitHubHttpClient,
  params: {
    owner: string;
    repoName: string;
    number: number;
    startIso: string;
    seenNodeIds: ReadonlySet<string>;
  },
): Promise<RestIssueComment[]> {
  return fetchIssueCommentsFromPath(client, {
    initialPath: `/repos/${encodeURIComponent(params.owner)}/${encodeURIComponent(params.repoName)}/issues/${params.number}/comments?since=${encodeURIComponent(params.startIso)}&per_page=${REST_PAGE_SIZE}`,
    seenNodeIds: params.seenNodeIds,
  });
}

async function fetchSinglePullReviewCommentsFallback(
  client: GitHubHttpClient,
  params: {
    owner: string;
    repoName: string;
    number: number;
    startIso: string;
    seenNodeIds: ReadonlySet<string>;
  },
): Promise<RestPullReviewComment[]> {
  return fetchPullReviewCommentsFromPath(client, {
    initialPath: `/repos/${encodeURIComponent(params.owner)}/${encodeURIComponent(params.repoName)}/pulls/${params.number}/comments?since=${encodeURIComponent(params.startIso)}&per_page=${REST_PAGE_SIZE}`,
    seenNodeIds: params.seenNodeIds,
  });
}

async function hydrateFetchedIssueNode(
  client: GitHubHttpClient,
  params: {
    repoFullName: string;
    issue: GraphQLIssueNode;
    startIso: string;
    includeProjects: boolean;
  },
): Promise<FetchedIssueOrPrNode> {
  const { repoFullName, issue, startIso, includeProjects } = params;

  if (
    issue.timelineItems.pageInfo.hasNextPage &&
    issue.timelineItems.pageInfo.endCursor
  ) {
    const more = await fetchRemainingTimelineNodes(client, {
      nodeId: issue.id,
      startIso,
      initialCursor: issue.timelineItems.pageInfo.endCursor,
      includeProjects,
      isPullRequest: false,
    });
    issue.timelineItems.nodes.push(...more);
  }

  const seenCommentIds = new Set<string>();
  for (const comment of issue.comments.nodes) {
    if (comment) {
      seenCommentIds.add(comment.id);
    }
  }

  let fallbackIssueComments: RestIssueComment[] = [];
  if (issue.comments.totalCount > COMMENTS_TAIL_SIZE) {
    const parsedRepo = parseRepoOwnerAndName(repoFullName);
    if (parsedRepo) {
      fallbackIssueComments = await fetchSingleIssueCommentsFallback(client, {
        owner: parsedRepo.owner,
        repoName: parsedRepo.repoName,
        number: issue.number,
        startIso,
        seenNodeIds: seenCommentIds,
      });
    }
  }

  return {
    kind: "issue",
    repoFullName,
    issue,
    fallbackIssueComments,
    fallbackReviewComments: [],
  };
}

async function hydrateFetchedPullRequestNode(
  client: GitHubHttpClient,
  params: {
    repoFullName: string;
    pullRequest: GraphQLPullRequestNode;
    startIso: string;
    includeProjects: boolean;
  },
): Promise<FetchedIssueOrPrNode> {
  const { repoFullName, pullRequest, startIso, includeProjects } = params;

  if (
    pullRequest.timelineItems.pageInfo.hasNextPage &&
    pullRequest.timelineItems.pageInfo.endCursor
  ) {
    const more = await fetchRemainingTimelineNodes(client, {
      nodeId: pullRequest.id,
      startIso,
      initialCursor: pullRequest.timelineItems.pageInfo.endCursor,
      includeProjects,
      isPullRequest: true,
    });
    pullRequest.timelineItems.nodes.push(...more);
  }

  const seenIssueCommentIds = new Set<string>();
  for (const comment of pullRequest.comments.nodes) {
    if (comment) {
      seenIssueCommentIds.add(comment.id);
    }
  }

  const seenReviewCommentIds = new Set<string>();
  let needsReviewCommentsFallback =
    pullRequest.reviewThreads.pageInfo.hasNextPage;
  for (const thread of pullRequest.reviewThreads.nodes) {
    if (!thread) {
      continue;
    }
    if (thread.comments.pageInfo.hasNextPage) {
      needsReviewCommentsFallback = true;
    }
    for (const reviewComment of thread.comments.nodes) {
      if (reviewComment) {
        seenReviewCommentIds.add(reviewComment.id);
      }
    }
  }

  const parsedRepo = parseRepoOwnerAndName(repoFullName);
  const [fallbackIssueComments, fallbackReviewComments] = await Promise.all([
    pullRequest.comments.totalCount > COMMENTS_TAIL_SIZE && parsedRepo
      ? fetchSingleIssueCommentsFallback(client, {
          owner: parsedRepo.owner,
          repoName: parsedRepo.repoName,
          number: pullRequest.number,
          startIso,
          seenNodeIds: seenIssueCommentIds,
        })
      : Promise.resolve([]),
    needsReviewCommentsFallback && parsedRepo
      ? fetchSinglePullReviewCommentsFallback(client, {
          owner: parsedRepo.owner,
          repoName: parsedRepo.repoName,
          number: pullRequest.number,
          startIso,
          seenNodeIds: seenReviewCommentIds,
        })
      : Promise.resolve([]),
  ]);

  return {
    kind: "pull_request",
    repoFullName,
    pullRequest,
    fallbackIssueComments,
    fallbackReviewComments,
  };
}

export async function fetchRepoIssueOrPrByNumber(
  client: GitHubHttpClient,
  params: {
    owner: string;
    name: string;
    number: number;
    startIso: string;
    includeProjects: boolean;
  },
): Promise<FetchedIssueOrPrNode | null> {
  const query = buildFetchRepoIssueOrPrByNumberQuery(params.includeProjects);
  const result = await client.graphql({
    query,
    variables: {
      owner: params.owner,
      name: params.name,
      number: params.number,
      startIso: params.startIso,
    },
    schema: fetchRepoIssueOrPrByNumberGraphQLResponseSchema,
    allowPartialErrors: true,
  });

  const fatalErrors = result.errors.filter(
    (error) => error.type !== "NOT_FOUND",
  );
  if (fatalErrors.length > 0) {
    const summary = fatalErrors
      .map((e) => (e.type ? `[${e.type}] ${e.message}` : e.message))
      .join("; ");
    throw new GitHubApiError({
      message: `Failed to fetch ${params.owner}/${params.name}#${params.number}: ${summary}`,
      status: 200,
      url: client.graphqlUrl,
      graphqlErrors: fatalErrors,
    });
  }

  const repoData = result.data.repository;
  const target = repoData?.issueOrPullRequest;
  if (!repoData || !target) {
    return null;
  }

  if (target.__typename === "Issue" && "number" in target) {
    return hydrateFetchedIssueNode(client, {
      repoFullName: repoData.nameWithOwner,
      issue: target,
      startIso: params.startIso,
      includeProjects: params.includeProjects,
    });
  }

  if (target.__typename === "PullRequest" && "number" in target) {
    return hydrateFetchedPullRequestNode(client, {
      repoFullName: repoData.nameWithOwner,
      pullRequest: target,
      startIso: params.startIso,
      includeProjects: params.includeProjects,
    });
  }

  return null;
}

export async function fetchIssueAndPrNodes(
  client: GitHubHttpClient,
  params: {
    nodeIds: readonly string[];
    startIso: string;
    includeProjects: boolean;
  },
): Promise<FetchIssueAndPrNodesResult> {
  const uniqueIds = [...new Set(params.nodeIds)];
  const query = buildFetchIssueAndPrNodesQuery(params.includeProjects);
  const fetchedNodes: FetchedIssueOrPrNode[] = [];
  const missingIds: string[] = [];
  const warnings: ActivityWarning[] = [];

  for (let offset = 0; offset < uniqueIds.length; offset += NODE_BATCH_SIZE) {
    const batch = uniqueIds.slice(offset, offset + NODE_BATCH_SIZE);
    const result = await client.graphql({
      query,
      variables: { nodeIds: batch, startIso: params.startIso },
      schema: fetchIssueAndPrNodesGraphQLResponseSchema,
      allowPartialErrors: true,
    });

    const fatalErrors = result.errors.filter(
      (error) => error.type !== "NOT_FOUND",
    );
    if (fatalErrors.length > 0) {
      const summary = fatalErrors
        .map((e) => (e.type ? `[${e.type}] ${e.message}` : e.message))
        .join("; ");
      throw new GitHubApiError({
        message: `Failed to fetch Issue/PR nodes: ${summary}`,
        status: 200,
        url: client.graphqlUrl,
        graphqlErrors: fatalErrors,
      });
    }

    for (let i = 0; i < batch.length; i++) {
      const requestedId = batch[i]!;
      const node = result.data.nodes[i];
      if (!node) {
        missingIds.push(requestedId);
        continue;
      }

      if (node.__typename === "Issue" && "repository" in node) {
        fetchedNodes.push(
          await hydrateFetchedIssueNode(client, {
            repoFullName: node.repository.nameWithOwner,
            issue: node,
            startIso: params.startIso,
            includeProjects: params.includeProjects,
          }),
        );
        continue;
      }

      if (node.__typename === "PullRequest" && "repository" in node) {
        fetchedNodes.push(
          await hydrateFetchedPullRequestNode(client, {
            repoFullName: node.repository.nameWithOwner,
            pullRequest: node,
            startIso: params.startIso,
            includeProjects: params.includeProjects,
          }),
        );
        continue;
      }

      missingIds.push(requestedId);
    }
  }

  if (missingIds.length > 0) {
    warnings.push({
      code: "NOT_FOUND_NODES",
      message: `Skipped ${missingIds.length} unavailable or non-Issue/PR node(s): ${missingIds.join(", ")}`,
    });
  }

  return {
    nodes: fetchedNodes,
    missingIds,
    warnings,
  };
}

export async function scanRepositoryWork(
  client: GitHubHttpClient,
  params: {
    org: string;
    repo: ActiveRepo;
    startIso: string;
    startMs: number;
    includeProjects: boolean;
  },
): Promise<RepoWorkScanResult> {
  const scanQuery = buildScanRepoWorkQuery(params.includeProjects);

  const issues: GraphQLIssueNode[] = [];
  const pullRequests: GraphQLPullRequestNode[] = [];
  const seenIssueCommentIds = new Set<string>();
  const seenReviewCommentIds = new Set<string>();

  let includeIssues = true;
  let includePrs = true;
  let issueCursor: string | null = null;
  let prCursor: string | null = null;
  let needsIssueCommentsFallback = false;
  let needsReviewCommentsFallback = false;

  while (includeIssues || includePrs) {
    const currentIssueCursor: string | null = issueCursor;
    const currentPrCursor: string | null = prCursor;
    const currentIncludeIssues: boolean = includeIssues;
    const currentIncludePrs: boolean = includePrs;
    const result: GraphQLResult<ScanRepoWorkGraphQLResponse> =
      await client.graphql({
        query: scanQuery,
        variables: {
          owner: params.org,
          name: params.repo.name,
          startIso: params.startIso,
          issueCursor: currentIssueCursor,
          prCursor: currentPrCursor,
          includeIssues: currentIncludeIssues,
          includePrs: currentIncludePrs,
        },
        schema: scanRepoWorkGraphQLResponseSchema,
      });

    const repoData = result.data.repository;
    if (!repoData) {
      break;
    }

    if (includeIssues && repoData.issues) {
      let reachedOlder = false;
      for (const issue of repoData.issues.nodes) {
        if (!issue) {
          continue;
        }
        if (Date.parse(issue.updatedAt) < params.startMs) {
          reachedOlder = true;
          break;
        }
        if (issue.comments.totalCount > COMMENTS_TAIL_SIZE) {
          needsIssueCommentsFallback = true;
        }
        for (const comment of issue.comments.nodes) {
          if (comment) {
            seenIssueCommentIds.add(comment.id);
          }
        }
        issues.push(issue);
      }

      if (
        reachedOlder ||
        !repoData.issues.pageInfo.hasNextPage ||
        !repoData.issues.pageInfo.endCursor
      ) {
        includeIssues = false;
      } else {
        issueCursor = repoData.issues.pageInfo.endCursor;
      }
    } else {
      includeIssues = false;
    }

    if (includePrs && repoData.pullRequests) {
      let reachedOlder = false;
      for (const pr of repoData.pullRequests.nodes) {
        if (!pr) {
          continue;
        }
        if (Date.parse(pr.updatedAt) < params.startMs) {
          reachedOlder = true;
          break;
        }
        if (pr.comments.totalCount > COMMENTS_TAIL_SIZE) {
          needsIssueCommentsFallback = true;
        }
        for (const comment of pr.comments.nodes) {
          if (comment) {
            seenIssueCommentIds.add(comment.id);
          }
        }
        if (pr.reviewThreads.pageInfo.hasNextPage) {
          needsReviewCommentsFallback = true;
        }
        for (const thread of pr.reviewThreads.nodes) {
          if (!thread) {
            continue;
          }
          if (thread.comments.pageInfo.hasNextPage) {
            needsReviewCommentsFallback = true;
          }
          for (const reviewComment of thread.comments.nodes) {
            if (reviewComment) {
              seenReviewCommentIds.add(reviewComment.id);
            }
          }
        }
        pullRequests.push(pr);
      }

      if (
        reachedOlder ||
        !repoData.pullRequests.pageInfo.hasNextPage ||
        !repoData.pullRequests.pageInfo.endCursor
      ) {
        includePrs = false;
      } else {
        prCursor = repoData.pullRequests.pageInfo.endCursor;
      }
    } else {
      includePrs = false;
    }
  }

  // Paginate any Issue or PR whose timelineItems exceeded the first page since startIso
  for (const issue of issues) {
    if (
      issue.timelineItems.pageInfo.hasNextPage &&
      issue.timelineItems.pageInfo.endCursor
    ) {
      const more = await fetchRemainingTimelineNodes(client, {
        nodeId: issue.id,
        startIso: params.startIso,
        initialCursor: issue.timelineItems.pageInfo.endCursor,
        includeProjects: params.includeProjects,
        isPullRequest: false,
      });
      issue.timelineItems.nodes.push(...more);
    }
  }

  for (const pr of pullRequests) {
    if (
      pr.timelineItems.pageInfo.hasNextPage &&
      pr.timelineItems.pageInfo.endCursor
    ) {
      const more = await fetchRemainingTimelineNodes(client, {
        nodeId: pr.id,
        startIso: params.startIso,
        initialCursor: pr.timelineItems.pageInfo.endCursor,
        includeProjects: params.includeProjects,
        isPullRequest: true,
      });
      pr.timelineItems.nodes.push(...more);
    }
  }

  const [fallbackIssueComments, fallbackReviewComments] = await Promise.all([
    needsIssueCommentsFallback
      ? fetchRepoIssueCommentsFallback(client, {
          org: params.org,
          repoName: params.repo.name,
          startIso: params.startIso,
          seenNodeIds: seenIssueCommentIds,
        })
      : Promise.resolve([]),
    needsReviewCommentsFallback
      ? fetchRepoPullReviewCommentsFallback(client, {
          org: params.org,
          repoName: params.repo.name,
          startIso: params.startIso,
          seenNodeIds: seenReviewCommentIds,
        })
      : Promise.resolve([]),
  ]);

  return {
    repo: params.repo,
    issues,
    pullRequests,
    fallbackIssueComments,
    fallbackReviewComments,
  };
}

export async function fetchUserContentEditsBatch(
  client: GitHubHttpClient,
  nodeIds: readonly string[],
): Promise<FetchEditsResult> {
  const uniqueIds = [...new Set(nodeIds)];
  const editsByNodeId = new Map<string, NodeEditHistory>();
  const warnings: ActivityWarning[] = [];

  for (let offset = 0; offset < uniqueIds.length; offset += EDIT_BATCH_SIZE) {
    const batch = uniqueIds.slice(offset, offset + EDIT_BATCH_SIZE);
    const result = await client.graphql({
      query: FETCH_CONTENT_EDITS_QUERY,
      variables: { nodeIds: batch },
      schema: fetchContentEditsGraphQLResponseSchema,
      allowPartialErrors: true,
    });

    // Only allow partial NOT_FOUND errors (e.g. deleted comment); surface permission/fatal errors immediately
    const fatalErrors = result.errors.filter(
      (error) => error.type !== "NOT_FOUND",
    );
    if (fatalErrors.length > 0) {
      const summary = fatalErrors
        .map((e) => (e.type ? `[${e.type}] ${e.message}` : e.message))
        .join("; ");
      throw new GitHubApiError({
        message: `Failed to fetch userContentEdits: ${summary}`,
        status: 200,
        url: client.graphqlUrl,
        graphqlErrors: fatalErrors,
      });
    }

    if (result.errors.length > 0) {
      warnings.push({
        code: "PARTIAL_EDIT_NODES",
        message: `Skipped ${result.errors.length} unavailable node(s) when fetching userContentEdits`,
      });
    }

    for (const node of result.data.nodes) {
      if (!node?.id || !node.userContentEdits) {
        continue;
      }

      const collectedEdits: RawEditNode[] = node.userContentEdits.nodes.filter(
        (edit): edit is RawEditNode => edit !== null,
      );

      let cursor = node.userContentEdits.pageInfo.hasNextPage
        ? node.userContentEdits.pageInfo.endCursor
        : null;

      while (cursor) {
        const currentCursor: string = cursor;
        const more = await client.graphql({
          query: FETCH_MORE_NODE_EDITS_QUERY,
          variables: { id: node.id, cursor: currentCursor },
          schema: fetchSingleNodeEditsGraphQLResponseSchema,
        });
        const moreEdits = more.data.node?.userContentEdits;
        if (!moreEdits) {
          break;
        }
        for (const edit of moreEdits.nodes) {
          if (edit) {
            collectedEdits.push(edit);
          }
        }
        cursor = moreEdits.pageInfo.hasNextPage
          ? moreEdits.pageInfo.endCursor
          : null;
      }

      editsByNodeId.set(node.id, {
        includesCreatedEdit: node.includesCreatedEdit ?? false,
        edits: collectedEdits,
      });
    }
  }

  return { editsByNodeId, warnings };
}
