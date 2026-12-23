import { z } from "zod";
import { MAX_CONCURRENCY } from "./constants.ts";

const nonEmptyString = z.string().trim().min(1);

export const githubAppAuthConfigSchema = z.object({
  type: z.literal("github-app"),
  appId: z.union([nonEmptyString, z.number().int().positive()]),
  privateKey: nonEmptyString,
  installationId: z.number().int().positive().optional(),
});

export const githubFineGrainedPatAuthConfigSchema = z.object({
  type: z.literal("fine-grained-pat"),
  token: z.union([
    nonEmptyString,
    z.record(z.string(), nonEmptyString),
    z.custom<(org?: string) => string | Promise<string>>(
      (v) => typeof v === "function",
    ),
  ]),
  owner: nonEmptyString.optional(),
});

export const githubActionsAuthConfigSchema = z.object({
  type: z.literal("github-actions"),
  token: nonEmptyString.optional(),
  repository: nonEmptyString.optional(),
  env: z.record(z.string(), z.string().optional()).optional(),
});

export const githubTokenAuthConfigSchema = z.object({
  type: z.literal("token"),
  token: z.union([
    nonEmptyString,
    z.custom<(org: string) => string | Promise<string>>(
      (v) => typeof v === "function",
    ),
  ]),
});

export const clientConfigSchema = z.object({
  auth: z.discriminatedUnion("type", [
    githubAppAuthConfigSchema,
    githubFineGrainedPatAuthConfigSchema,
    githubActionsAuthConfigSchema,
    githubTokenAuthConfigSchema,
  ]),
  apiBaseUrl: z.string().url().optional(),
  graphqlUrl: z.string().url().optional(),
  userAgent: nonEmptyString.optional(),
  concurrency: z.number().int().min(1).max(MAX_CONCURRENCY).optional(),
  includeProjects: z.boolean().optional(),
});

const timestampInput = z.union([nonEmptyString, z.date()]);

const issueOrPrActivityBaseFields = {
  since: timestampInput,
  until: timestampInput.optional(),
  actor: nonEmptyString.optional(),
  org: nonEmptyString.optional(),
  includeProjects: z.boolean().optional(),
};

export const issueOrPrActivityQuerySchema = z.union([
  z.object({
    ...issueOrPrActivityBaseFields,
    id: nonEmptyString,
    number: z.undefined().optional(),
    repo: z.undefined().optional(),
  }),
  z.object({
    ...issueOrPrActivityBaseFields,
    id: z.undefined().optional(),
    number: z.number().int().positive(),
    repo: nonEmptyString.optional(),
  }),
]);

export const nodesActivityQuerySchema = z.object({
  ids: z.array(nonEmptyString).min(1, "ids must contain at least one node ID"),
  since: timestampInput,
  until: timestampInput.optional(),
  actor: nonEmptyString.optional(),
  org: nonEmptyString.optional(),
  includeProjects: z.boolean().optional(),
});

export const dailyActivityQuerySchema = z.object({
  org: nonEmptyString.optional(),
  username: nonEmptyString,
  date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "date must be formatted as YYYY-MM-DD"),
  timeZone: nonEmptyString.optional(),
  repos: z.array(nonEmptyString).optional(),
  includeProjects: z.boolean().optional(),
});

export const installationLookupResponseSchema = z.object({
  id: z.number().int().positive(),
});

export const installationTokenResponseSchema = z.object({
  token: z.string().min(1),
  expires_at: z.string().min(1),
});

export const restActivityItemSchema = z.object({
  id: z.number().optional(),
  before: z.string(),
  after: z.string(),
  ref: z.string(),
  timestamp: z.string(),
  activity_type: z.string(),
  actor: z
    .object({
      login: z.string(),
    })
    .nullable()
    .optional(),
});

export const restActivityResponseSchema = z.array(restActivityItemSchema);

export const restCompareCommitSchema = z.object({
  sha: z.string(),
  html_url: z.string(),
  author: z
    .object({
      login: z.string(),
    })
    .nullable()
    .optional(),
  commit: z.object({
    message: z.string(),
    author: z
      .object({
        date: z.string().optional(),
      })
      .nullable()
      .optional(),
    committer: z
      .object({
        date: z.string().optional(),
      })
      .nullable()
      .optional(),
  }),
});

export const restCompareResponseSchema = z.object({
  html_url: z.string().optional(),
  commits: z.array(restCompareCommitSchema).default([]),
});

export const restIssueCommentSchema = z.object({
  node_id: z.string(),
  html_url: z.string(),
  issue_url: z.string(),
  body: z.string().nullable().optional(),
  created_at: z.string(),
  updated_at: z.string(),
  user: z
    .object({
      login: z.string(),
    })
    .nullable()
    .optional(),
});

export const restIssueCommentsResponseSchema = z.array(restIssueCommentSchema);

export const restPullReviewCommentSchema = z.object({
  node_id: z.string(),
  html_url: z.string(),
  pull_request_url: z.string(),
  path: z.string(),
  body: z.string().nullable().optional(),
  created_at: z.string(),
  updated_at: z.string(),
  user: z
    .object({
      login: z.string(),
    })
    .nullable()
    .optional(),
});

export const restPullReviewCommentsResponseSchema = z.array(
  restPullReviewCommentSchema,
);

export const pageInfoSchema = z.object({
  hasNextPage: z.boolean(),
  endCursor: z.string().nullable(),
});

const actorSchema = z
  .object({
    login: z.string(),
  })
  .nullable();

const repoMetaNodeSchema = z.object({
  name: z.string(),
  updatedAt: z.string(),
  pushedAt: z.string().nullable(),
  defaultBranchRef: z
    .object({
      name: z.string(),
    })
    .nullable(),
});

const repoConnectionSchema = z.object({
  pageInfo: pageInfoSchema,
  nodes: z.array(repoMetaNodeSchema.nullable()),
});

export const orgReposGraphQLResponseSchema = z.object({
  organization: z
    .object({
      repositories: repoConnectionSchema,
    })
    .nullable(),
});

export const userReposGraphQLResponseSchema = z.object({
  user: z
    .object({
      repositories: repoConnectionSchema,
    })
    .nullable(),
});

export const singleRepoMetaGraphQLResponseSchema = z.object({
  repository: repoMetaNodeSchema.nullable(),
});

const reviewerSchema = z
  .object({
    login: z.string().optional(),
    slug: z.string().optional(),
  })
  .nullable()
  .optional();

export const rawTimelineNodeSchema = z
  .object({
    __typename: z.string(),
    createdAt: z.string().optional(),
    actor: actorSchema.optional(),
    previousTitle: z.string().optional(),
    currentTitle: z.string().optional(),
    label: z.object({ name: z.string() }).nullable().optional(),
    assignee: z.object({ login: z.string().optional() }).nullable().optional(),
    milestoneTitle: z.string().optional(),
    stateReason: z.string().nullable().optional(),
    requestedReviewer: reviewerSchema,
    previousRefName: z.string().optional(),
    currentRefName: z.string().optional(),
    mergeRefName: z.string().optional(),
    previousStatus: z.string().nullable().optional(),
    status: z.string().nullable().optional(),
  })
  .nullable();

const graphqlCommentNodeSchema = z
  .object({
    id: z.string(),
    url: z.string(),
    body: z.string(),
    createdAt: z.string(),
    lastEditedAt: z.string().nullable(),
    includesCreatedEdit: z.boolean(),
    author: actorSchema,
  })
  .nullable();

const graphqlReviewNodeSchema = z
  .object({
    id: z.string(),
    url: z.string(),
    state: z.string(),
    body: z.string(),
    submittedAt: z.string().nullable(),
    lastEditedAt: z.string().nullable(),
    includesCreatedEdit: z.boolean(),
    author: actorSchema,
  })
  .nullable();

const graphqlReviewThreadCommentSchema = z
  .object({
    id: z.string(),
    url: z.string(),
    path: z.string(),
    body: z.string(),
    createdAt: z.string(),
    lastEditedAt: z.string().nullable(),
    includesCreatedEdit: z.boolean(),
    author: actorSchema,
  })
  .nullable();

const graphqlIssueNodeObjectSchema = z.object({
  id: z.string(),
  number: z.number().int(),
  title: z.string(),
  url: z.string(),
  body: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  lastEditedAt: z.string().nullable(),
  includesCreatedEdit: z.boolean(),
  author: actorSchema,
  labels: z.object({
    nodes: z.array(z.object({ name: z.string() }).nullable()),
  }),
  assignees: z.object({
    nodes: z.array(z.object({ login: z.string() }).nullable()),
  }),
  milestone: z.object({ title: z.string() }).nullable(),
  comments: z.object({
    totalCount: z.number().int(),
    nodes: z.array(graphqlCommentNodeSchema),
  }),
  timelineItems: z.object({
    pageInfo: pageInfoSchema,
    nodes: z.array(rawTimelineNodeSchema),
  }),
});

const graphqlIssueNodeSchema = graphqlIssueNodeObjectSchema.nullable();

const graphqlPullRequestNodeObjectSchema = z.object({
  id: z.string(),
  number: z.number().int(),
  title: z.string(),
  url: z.string(),
  body: z.string(),
  headRefName: z.string(),
  baseRefName: z.string(),
  isDraft: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
  closedAt: z.string().nullable(),
  mergedAt: z.string().nullable(),
  lastEditedAt: z.string().nullable(),
  includesCreatedEdit: z.boolean(),
  author: actorSchema,
  labels: z.object({
    nodes: z.array(z.object({ name: z.string() }).nullable()),
  }),
  assignees: z.object({
    nodes: z.array(z.object({ login: z.string() }).nullable()),
  }),
  milestone: z.object({ title: z.string() }).nullable(),
  reviewRequests: z.object({
    nodes: z.array(
      z
        .object({
          requestedReviewer: reviewerSchema,
        })
        .nullable(),
    ),
  }),
  comments: z.object({
    totalCount: z.number().int(),
    nodes: z.array(graphqlCommentNodeSchema),
  }),
  reviews: z.object({
    nodes: z.array(graphqlReviewNodeSchema),
  }),
  reviewThreads: z.object({
    pageInfo: pageInfoSchema,
    nodes: z.array(
      z
        .object({
          comments: z.object({
            pageInfo: pageInfoSchema,
            nodes: z.array(graphqlReviewThreadCommentSchema),
          }),
        })
        .nullable(),
    ),
  }),
  timelineItems: z.object({
    pageInfo: pageInfoSchema,
    nodes: z.array(rawTimelineNodeSchema),
  }),
});

const graphqlPullRequestNodeSchema =
  graphqlPullRequestNodeObjectSchema.nullable();

const graphqlIssueWithRepoNodeSchema = graphqlIssueNodeObjectSchema.extend({
  __typename: z.literal("Issue"),
  repository: z.object({
    nameWithOwner: z.string(),
  }),
});

const graphqlPullRequestWithRepoNodeSchema =
  graphqlPullRequestNodeObjectSchema.extend({
    __typename: z.literal("PullRequest"),
    repository: z.object({
      nameWithOwner: z.string(),
    }),
  });

const graphqlUnknownNodeSchema = z.object({
  __typename: z.string(),
  id: z.string().optional(),
});

export const fetchIssueAndPrNodesGraphQLResponseSchema = z.object({
  nodes: z.array(
    z
      .union([
        graphqlIssueWithRepoNodeSchema,
        graphqlPullRequestWithRepoNodeSchema,
        graphqlUnknownNodeSchema,
      ])
      .nullable(),
  ),
});

export const fetchRepoIssueOrPrByNumberGraphQLResponseSchema = z.object({
  repository: z
    .object({
      nameWithOwner: z.string(),
      issueOrPullRequest: z
        .union([
          graphqlIssueNodeObjectSchema.extend({
            __typename: z.literal("Issue"),
          }),
          graphqlPullRequestNodeObjectSchema.extend({
            __typename: z.literal("PullRequest"),
          }),
          graphqlUnknownNodeSchema,
        ])
        .nullable(),
    })
    .nullable(),
});

export const scanRepoWorkGraphQLResponseSchema = z.object({
  repository: z
    .object({
      issues: z
        .object({
          pageInfo: pageInfoSchema,
          nodes: z.array(graphqlIssueNodeSchema),
        })
        .optional(),
      pullRequests: z
        .object({
          pageInfo: pageInfoSchema,
          nodes: z.array(graphqlPullRequestNodeSchema),
        })
        .optional(),
    })
    .nullable(),
});

export const timelinePageGraphQLResponseSchema = z.object({
  node: z
    .object({
      timelineItems: z
        .object({
          pageInfo: pageInfoSchema,
          nodes: z.array(rawTimelineNodeSchema),
        })
        .optional(),
    })
    .nullable(),
});

export const rawEditNodeSchema = z.object({
  editedAt: z.string(),
  deletedAt: z.string().nullable(),
  diff: z.string().nullable(),
  editor: actorSchema,
});

export const contentEditsNodeSchema = z
  .object({
    __typename: z.string(),
    id: z.string().optional(),
    includesCreatedEdit: z.boolean().optional(),
    userContentEdits: z
      .object({
        pageInfo: pageInfoSchema,
        nodes: z.array(rawEditNodeSchema.nullable()),
      })
      .optional(),
  })
  .nullable();

export const fetchContentEditsGraphQLResponseSchema = z.object({
  nodes: z.array(contentEditsNodeSchema),
});

export const fetchSingleNodeEditsGraphQLResponseSchema = z.object({
  node: contentEditsNodeSchema,
});

export type OrgReposGraphQLResponse = z.infer<
  typeof orgReposGraphQLResponseSchema
>;
export type UserReposGraphQLResponse = z.infer<
  typeof userReposGraphQLResponseSchema
>;
export type SingleRepoMetaGraphQLResponse = z.infer<
  typeof singleRepoMetaGraphQLResponseSchema
>;
export type ScanRepoWorkGraphQLResponse = z.infer<
  typeof scanRepoWorkGraphQLResponseSchema
>;
export type FetchIssueAndPrNodesGraphQLResponse = z.infer<
  typeof fetchIssueAndPrNodesGraphQLResponseSchema
>;
export type FetchRepoIssueOrPrByNumberGraphQLResponse = z.infer<
  typeof fetchRepoIssueOrPrByNumberGraphQLResponseSchema
>;
export type RawTimelineNode = NonNullable<
  z.infer<typeof rawTimelineNodeSchema>
>;
export type RawEditNode = z.infer<typeof rawEditNodeSchema>;
export type GraphQLIssueNode = NonNullable<
  z.infer<typeof graphqlIssueNodeSchema>
>;
export type GraphQLPullRequestNode = NonNullable<
  z.infer<typeof graphqlPullRequestNodeSchema>
>;
export type GraphQLIssueWithRepoNode = z.infer<
  typeof graphqlIssueWithRepoNodeSchema
>;
export type GraphQLPullRequestWithRepoNode = z.infer<
  typeof graphqlPullRequestWithRepoNodeSchema
>;
export type GraphQLCommentNode = NonNullable<
  z.infer<typeof graphqlCommentNodeSchema>
>;
export type GraphQLReviewNode = NonNullable<
  z.infer<typeof graphqlReviewNodeSchema>
>;
export type GraphQLReviewThreadComment = NonNullable<
  z.infer<typeof graphqlReviewThreadCommentSchema>
>;
export type RestActivityItem = z.infer<typeof restActivityItemSchema>;
export type RestCompareCommit = z.infer<typeof restCompareCommitSchema>;
export type RestIssueComment = z.infer<typeof restIssueCommentSchema>;
export type RestPullReviewComment = z.infer<typeof restPullReviewCommentSchema>;
