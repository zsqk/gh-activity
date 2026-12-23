import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createGitHubActivityClient,
  getIssueOrPrActivity,
  getNodesActivity,
  getUserDailyActivity,
} from "./aggregator.ts";
import { GitHubApiError, ValidationError } from "./errors.ts";

describe("getIssueOrPrActivity and getNodesActivity", () => {
  it("fetches a single Issue by node ID filtered by [since, until] across all actors with single-issue comment fallback", async () => {
    const requestedUrls: string[] = [];

    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      requestedUrls.push(url);

      if (url.endsWith("/graphql")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          query: string;
          variables: Record<string, unknown>;
        };

        if (body.query.includes("query FetchIssueAndPrNodes")) {
          assert.deepEqual(body.variables.nodeIds, ["I_kwDO_1"]);
          assert.equal(body.variables.startIso, "2026-12-22T00:00:00.000Z");

          return new Response(
            JSON.stringify({
              data: {
                nodes: [
                  {
                    __typename: "Issue",
                    repository: { nameWithOwner: "acme/core" },
                    id: "I_kwDO_1",
                    number: 101,
                    title: "Refactor collector primitives",
                    url: "https://example.test/acme/core/issues/101",
                    body: "Body v2",
                    createdAt: "2026-12-22T01:00:00.000Z",
                    updatedAt: "2026-12-23T01:00:00.000Z",
                    lastEditedAt: "2026-12-22T02:00:00.000Z",
                    includesCreatedEdit: true,
                    author: { login: "alice" },
                    labels: { nodes: [{ name: "enhancement" }] },
                    assignees: { nodes: [] },
                    milestone: null,
                    comments: {
                      totalCount: 60,
                      nodes: [
                        {
                          id: "IC_1",
                          url: "https://example.test/acme/core/issues/101#issuecomment-1",
                          body: "Looks good",
                          createdAt: "2026-12-22T03:00:00.000Z",
                          lastEditedAt: null,
                          includesCreatedEdit: false,
                          author: { login: "bob" },
                        },
                      ],
                    },
                    timelineItems: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: [
                        {
                          __typename: "LabeledEvent",
                          createdAt: "2026-12-22T01:30:00.000Z",
                          actor: { login: "bob" },
                          label: { name: "bug" },
                        },
                        // Post-until mutation should affect reverse replay but not be emitted
                        {
                          __typename: "UnlabeledEvent",
                          createdAt: "2026-12-23T01:00:00.000Z",
                          actor: { login: "carol" },
                          label: { name: "bug" },
                        },
                      ],
                    },
                  },
                ],
              },
            }),
            { status: 200 },
          );
        }

        if (body.query.includes("query FetchContentEdits")) {
          assert.deepEqual(body.variables.nodeIds, ["I_kwDO_1"]);
          return new Response(
            JSON.stringify({
              data: {
                nodes: [
                  {
                    __typename: "Issue",
                    id: "I_kwDO_1",
                    includesCreatedEdit: true,
                    userContentEdits: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: [
                        {
                          editedAt: "2026-12-22T01:00:00.000Z",
                          deletedAt: null,
                          diff: "Body v1",
                          editor: { login: "alice" },
                        },
                        {
                          editedAt: "2026-12-22T02:00:00.000Z",
                          deletedAt: null,
                          diff: "Body v2",
                          editor: { login: "bob" },
                        },
                      ],
                    },
                  },
                ],
              },
            }),
            { status: 200 },
          );
        }
      }

      // Single-issue REST fallback endpoint (scoped to issue 101, not repo-wide)
      if (url.includes("/repos/acme/core/issues/101/comments?")) {
        return new Response(
          JSON.stringify([
            {
              node_id: "IC_1",
              html_url:
                "https://example.test/acme/core/issues/101#issuecomment-1",
              issue_url: "https://api.example.test/repos/acme/core/issues/101",
              body: "Looks good",
              created_at: "2026-12-22T03:00:00.000Z",
              updated_at: "2026-12-22T03:00:00.000Z",
              user: { login: "bob" },
            },
            {
              node_id: "IC_FALLBACK",
              html_url:
                "https://example.test/acme/core/issues/101#issuecomment-2",
              issue_url: "https://api.example.test/repos/acme/core/issues/101",
              body: "Earlier comment in window",
              created_at: "2026-12-22T02:30:00.000Z",
              updated_at: "2026-12-22T02:30:00.000Z",
              user: { login: "carol" },
            },
          ]),
          { status: 200 },
        );
      }

      return new Response(`Unexpected request: ${url}`, { status: 500 });
    };

    const result = await getIssueOrPrActivity({
      auth: { type: "token", token: "ghs_test_token" },
      id: "I_kwDO_1",
      since: "2026-12-22T00:00:00.000Z",
      until: "2026-12-22T12:00:00.000Z",
      fetch: mockFetch,
    });

    assert.equal(result.id, "I_kwDO_1");
    assert.equal(result.kind, "issue");
    assert.equal(result.repo, "acme/core");
    assert.equal(result.number, 101);
    assert.equal(result.actor, undefined);
    assert.equal(result.meta.fetchedEditNodes, 1);

    // Ensure entity-scoped fallback URL was called
    assert.ok(
      requestedUrls.some((u) =>
        u.includes("/repos/acme/core/issues/101/comments?"),
      ),
    );

    assert.deepEqual(
      result.events.map((e) => [e.kind, e.actor]),
      [
        ["issue_created", "alice"],
        ["issue_meta_updated", "bob"],
        ["issue_body_edited", "bob"],
        ["issue_comment_created", "carol"],
        ["issue_comment_created", "bob"],
      ],
    );

    const created = result.events[0];
    assert.equal(created?.kind, "issue_created");
    if (created?.kind === "issue_created") {
      assert.equal(created.initialBody, "Body v1");
    }

    const labeled = result.events[1];
    assert.equal(labeled?.kind, "issue_meta_updated");
    if (labeled?.kind === "issue_meta_updated") {
      assert.deepEqual(labeled.before, ["enhancement"]);
      assert.deepEqual(labeled.after, ["bug", "enhancement"]);
    }
  });

  it("supports batch getNodesActivity across Issue + PR + missing node and optional actor filter", async () => {
    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;

      if (url.endsWith("/graphql")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          query: string;
          variables: Record<string, unknown>;
        };

        if (body.query.includes("query FetchIssueAndPrNodes")) {
          return new Response(
            JSON.stringify({
              data: {
                nodes: [
                  {
                    __typename: "PullRequest",
                    repository: { nameWithOwner: "acme/core" },
                    id: "PR_kwDO_2",
                    number: 202,
                    title: "feat: expose node primitive",
                    url: "https://example.test/acme/core/pull/202",
                    body: "Initial PR body",
                    headRefName: "feat/node-api",
                    baseRefName: "main",
                    isDraft: false,
                    createdAt: "2026-12-22T01:00:00.000Z",
                    updatedAt: "2026-12-22T04:00:00.000Z",
                    closedAt: null,
                    mergedAt: null,
                    lastEditedAt: null,
                    includesCreatedEdit: false,
                    author: { login: "alice" },
                    labels: { nodes: [] },
                    assignees: { nodes: [] },
                    milestone: null,
                    reviewRequests: { nodes: [] },
                    comments: { totalCount: 0, nodes: [] },
                    reviews: {
                      nodes: [
                        {
                          id: "PRR_1",
                          url: "https://example.test/acme/core/pull/202#pullrequestreview-1",
                          state: "APPROVED",
                          body: "Ship it",
                          submittedAt: "2026-12-22T02:00:00.000Z",
                          lastEditedAt: null,
                          includesCreatedEdit: false,
                          author: { login: "bob" },
                        },
                      ],
                    },
                    reviewThreads: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: [],
                    },
                    timelineItems: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: [],
                    },
                  },
                  null,
                ],
              },
              errors: [
                {
                  type: "NOT_FOUND",
                  message:
                    "Could not resolve to a node with the global id of 'MISSING_ID'.",
                },
              ],
            }),
            { status: 200 },
          );
        }
      }

      return new Response(`Unexpected request: ${url}`, { status: 500 });
    };

    const result = await getNodesActivity({
      auth: { type: "token", token: "ghs_test_token" },
      ids: ["PR_kwDO_2", "MISSING_ID"],
      since: "2026-12-22T00:00:00.000Z",
      until: "2026-12-22T12:00:00.000Z",
      actor: "bob",
      fetch: mockFetch,
    });

    assert.equal(result.meta.requestedNodes, 2);
    assert.equal(result.meta.resolvedNodes, 1);
    assert.equal(result.meta.warnings.length, 1);
    assert.equal(result.meta.warnings[0]?.code, "NOT_FOUND_NODES");
    assert.equal(result.events.length, 1);
    assert.equal(result.events[0]?.kind, "pr_comment_created");
    assert.equal(result.events[0]?.actor, "bob");
  });

  it("supports github-actions GITHUB_TOKEN mode: number lookup without repo, direct single-repo daily scan, and includeProjects guard", async () => {
    const graphqlQueries: string[] = [];
    const requestedUrls: string[] = [];

    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      requestedUrls.push(url);

      if (url.endsWith("/graphql")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          query: string;
          variables: Record<string, unknown>;
        };
        graphqlQueries.push(body.query);

        if (body.query.includes("query FetchRepoIssueOrPrByNumber")) {
          assert.equal(body.variables.owner, "acme");
          assert.equal(body.variables.name, "workflow-repo");
          assert.equal(body.variables.number, 42);
          return new Response(
            JSON.stringify({
              data: {
                repository: {
                  nameWithOwner: "acme/workflow-repo",
                  issueOrPullRequest: {
                    __typename: "PullRequest",
                    id: "PR_ACTIONS_42",
                    number: 42,
                    title: "ci: test actions token",
                    url: "https://example.test/acme/workflow-repo/pull/42",
                    body: "Ready",
                    headRefName: "ci/actions",
                    baseRefName: "main",
                    isDraft: false,
                    createdAt: "2026-12-22T01:00:00.000Z",
                    updatedAt: "2026-12-22T01:00:00.000Z",
                    closedAt: null,
                    mergedAt: null,
                    lastEditedAt: null,
                    includesCreatedEdit: false,
                    author: { login: "alice" },
                    labels: { nodes: [] },
                    assignees: { nodes: [] },
                    milestone: null,
                    reviewRequests: { nodes: [] },
                    comments: { totalCount: 0, nodes: [] },
                    reviews: { nodes: [] },
                    reviewThreads: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: [],
                    },
                    timelineItems: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: [],
                    },
                  },
                },
              },
            }),
            { status: 200 },
          );
        }

        if (body.query.includes("query GetRepositoryMeta")) {
          assert.equal(body.variables.owner, "acme");
          assert.equal(body.variables.name, "workflow-repo");
          return new Response(
            JSON.stringify({
              data: {
                repository: {
                  name: "workflow-repo",
                  updatedAt: "2026-12-22T05:00:00.000Z",
                  pushedAt: null,
                  defaultBranchRef: { name: "main" },
                },
              },
            }),
            { status: 200 },
          );
        }

        if (body.query.includes("query ScanRepoWork")) {
          return new Response(
            JSON.stringify({
              data: {
                repository: {
                  issues: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [],
                  },
                  pullRequests: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [],
                  },
                },
              },
            }),
            { status: 200 },
          );
        }
      }

      return new Response(`Unexpected request: ${url}`, { status: 500 });
    };

    const client = createGitHubActivityClient({
      auth: {
        type: "github-actions",
        env: {
          GITHUB_TOKEN: "ghs_actions_runtime_token",
          GITHUB_REPOSITORY: "acme/workflow-repo",
          GITHUB_API_URL: "https://ghes.example.test/api/v3",
          GITHUB_GRAPHQL_URL: "https://ghes.example.test/api/graphql",
        },
      },
      fetch: mockFetch,
    });

    // 1. Issue/PR lookup by number auto-infers repo & GHES GraphQL URL
    const prActivity = await client.getIssueOrPrActivity({
      number: 42,
      since: "2026-12-22T00:00:00.000Z",
      until: "2026-12-22T12:00:00.000Z",
    });
    assert.equal(prActivity.id, "PR_ACTIONS_42");
    assert.equal(prActivity.events.length, 1);
    assert.ok(requestedUrls.includes("https://ghes.example.test/api/graphql"));

    // 2. Daily activity uses GetRepositoryMeta instead of org-wide ListOrgRepos
    const daily = await client.getUserDailyActivity({
      username: "alice",
      date: "2026-12-22",
    });
    assert.equal(daily.org, "acme");
    assert.equal(daily.meta.scannedRepos, 1);
    assert.equal(daily.meta.activeRepos, 1);
    assert.ok(!graphqlQueries.some((q) => q.includes("ListOrgRepos")));
    assert.ok(graphqlQueries.some((q) => q.includes("GetRepositoryMeta")));

    // 3. Rejects cross-repo scans and includeProjects under GITHUB_TOKEN
    await assert.rejects(
      () =>
        client.getUserDailyActivity({
          username: "alice",
          date: "2026-12-22",
          repos: ["other-repo"],
        }),
      ValidationError,
    );
    await assert.rejects(
      () =>
        client.getIssueOrPrActivity({
          number: 42,
          since: "2026-12-22T00:00:00.000Z",
          includeProjects: true,
        }),
      ValidationError,
    );
  });

  it("supports fine-grained-pat mode with personal user fallback when owner is a User instead of an Organization", async () => {
    const graphqlQueries: string[] = [];

    const mockFetch: typeof globalThis.fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        query: string;
        variables: Record<string, unknown>;
      };
      graphqlQueries.push(body.query);

      if (body.query.includes("query ListOrgRepos")) {
        return new Response(
          JSON.stringify({
            data: { organization: null },
            errors: [
              {
                type: "NOT_FOUND",
                message:
                  "Could not resolve to an Organization with the login of 'personal-dev'.",
              },
            ],
          }),
          { status: 200 },
        );
      }

      if (body.query.includes("query ListUserRepos")) {
        assert.equal(body.variables.login, "personal-dev");
        return new Response(
          JSON.stringify({
            data: {
              user: {
                repositories: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      name: "side-project",
                      updatedAt: "2026-12-22T04:00:00.000Z",
                      pushedAt: null,
                      defaultBranchRef: { name: "main" },
                    },
                  ],
                },
              },
            },
          }),
          { status: 200 },
        );
      }

      if (body.query.includes("query ScanRepoWork")) {
        return new Response(
          JSON.stringify({
            data: {
              repository: {
                issues: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [],
                },
                pullRequests: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [],
                },
              },
            },
          }),
          { status: 200 },
        );
      }

      return new Response("Unexpected", { status: 500 });
    };

    const result = await getUserDailyActivity({
      auth: {
        type: "fine-grained-pat",
        token: "github_pat_personal_readonly",
        owner: "personal-dev",
      },
      username: "personal-dev",
      date: "2026-12-22",
      fetch: mockFetch,
    });

    assert.equal(result.org, "personal-dev");
    assert.equal(result.meta.scannedRepos, 1);
    assert.equal(result.meta.activeRepos, 1);
    assert.ok(graphqlQueries.some((q) => q.includes("query ListUserRepos")));
  });

  it("throws 404 GitHubApiError when getIssueOrPrActivity cannot resolve the node", async () => {
    const client = createGitHubActivityClient({
      auth: { type: "token", token: "ghs_test_token" },
      fetch: async () =>
        new Response(
          JSON.stringify({
            data: { nodes: [null] },
            errors: [{ type: "NOT_FOUND", message: "Not found" }],
          }),
          { status: 200 },
        ),
    });

    await assert.rejects(
      () =>
        client.getIssueOrPrActivity({
          id: "I_MISSING",
          since: "2026-12-22T00:00:00.000Z",
        }),
      (error: unknown) => {
        if (!(error instanceof GitHubApiError)) {
          assert.fail("Expected GitHubApiError");
        }
        assert.equal(error.status, 404);
        return true;
      },
    );
  });

  it("requires org when using GitHub App auth without a fixed installationId", async () => {
    const client = createGitHubActivityClient({
      auth: {
        type: "github-app",
        appId: 123,
        privateKey:
          "-----BEGIN PRIVATE KEY-----\nZmFrZQ==\n-----END PRIVATE KEY-----",
      },
      fetch: async () => new Response("should not be called", { status: 500 }),
    });

    await assert.rejects(
      () =>
        client.getIssueOrPrActivity({
          id: "I_kwDO_1",
          since: "2026-12-22T00:00:00.000Z",
        }),
      ValidationError,
    );
  });
});
