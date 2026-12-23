import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createGitHubActivityClient,
  getUserDailyActivity,
} from "./aggregator.ts";
import { ZERO_SHA } from "./constants.ts";
import { GitHubApiError } from "./errors.ts";
import type { CommentCreatedEvent } from "./types.ts";

describe("getUserDailyActivity end-to-end pipeline", () => {
  it("collects and normalizes all 10 activity categories, restores initialBody, handles fallbacks, and sorts chronologically", async () => {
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

        if (body.query.includes("query ListOrgRepos")) {
          return new Response(
            JSON.stringify({
              data: {
                organization: {
                  repositories: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [
                      {
                        name: "active-repo",
                        updatedAt: "2026-12-22T10:00:00.000Z",
                        pushedAt: "2026-12-22T09:00:00.000Z",
                        defaultBranchRef: { name: "main" },
                      },
                      {
                        name: "silent-repo",
                        updatedAt: "2026-12-20T00:00:00.000Z",
                        pushedAt: "2026-12-19T00:00:00.000Z",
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
          assert.equal(body.variables.name, "active-repo");
          return new Response(
            JSON.stringify({
              data: {
                repository: {
                  issues: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [
                      {
                        id: "ISSUE_1",
                        number: 1,
                        title: "Fix login timeout",
                        url: "https://github.com/zsqk/active-repo/issues/1",
                        body: "Current edited issue body",
                        createdAt: "2026-12-22T01:00:00.000Z",
                        updatedAt: "2026-12-22T02:00:00.000Z",
                        lastEditedAt: "2026-12-22T01:30:00.000Z",
                        includesCreatedEdit: true,
                        author: { login: "alice" },
                        labels: { nodes: [{ name: "bug" }] },
                        assignees: { nodes: [{ login: "alice" }] },
                        milestone: { title: "v2.0" },
                        comments: {
                          totalCount: 65,
                          nodes: [
                            {
                              id: "IC_NEW",
                              url: "https://github.com/zsqk/active-repo/issues/1#issuecomment-100",
                              body: "Updated comment",
                              createdAt: "2026-12-22T02:00:00.000Z",
                              lastEditedAt: "2026-12-22T02:10:00.000Z",
                              includesCreatedEdit: true,
                              author: { login: "alice" },
                            },
                          ],
                        },
                        timelineItems: {
                          pageInfo: { hasNextPage: false, endCursor: null },
                          nodes: [
                            {
                              __typename: "LabeledEvent",
                              createdAt: "2026-12-22T01:40:00.000Z",
                              actor: { login: "alice" },
                              label: { name: "bug" },
                            },
                          ],
                        },
                      },
                    ],
                  },
                  pullRequests: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [
                      {
                        id: "PR_2",
                        number: 2,
                        title: "feat: add activity collector",
                        url: "https://github.com/zsqk/active-repo/pull/2",
                        body: "PR body v2",
                        headRefName: "feat/collector",
                        baseRefName: "main",
                        isDraft: false,
                        createdAt: "2026-12-22T03:00:00.000Z",
                        updatedAt: "2026-12-22T06:00:00.000Z",
                        closedAt: null,
                        mergedAt: null,
                        lastEditedAt: "2026-12-22T03:30:00.000Z",
                        includesCreatedEdit: true,
                        author: { login: "alice" },
                        labels: { nodes: [] },
                        assignees: { nodes: [] },
                        milestone: null,
                        reviewRequests: {
                          nodes: [{ requestedReviewer: { login: "bob" } }],
                        },
                        comments: {
                          totalCount: 1,
                          nodes: [
                            {
                              id: "PR_IC_1",
                              url: "https://github.com/zsqk/active-repo/pull/2#issuecomment-200",
                              body: "Looks ready for review",
                              createdAt: "2026-12-22T04:00:00.000Z",
                              lastEditedAt: null,
                              includesCreatedEdit: false,
                              author: { login: "alice" },
                            },
                          ],
                        },
                        reviews: {
                          nodes: [
                            // Empty shell COMMENTED review should be filtered out
                            {
                              id: "PR_REV_SHELL",
                              url: "https://github.com/zsqk/active-repo/pull/2#pullrequestreview-1",
                              state: "COMMENTED",
                              body: "",
                              submittedAt: "2026-12-22T04:10:00.000Z",
                              lastEditedAt: null,
                              includesCreatedEdit: false,
                              author: { login: "alice" },
                            },
                            // Substantive review should be kept
                            {
                              id: "PR_REV_APPROVE",
                              url: "https://github.com/zsqk/active-repo/pull/2#pullrequestreview-2",
                              state: "APPROVED",
                              body: "LGTM!",
                              submittedAt: "2026-12-22T04:30:00.000Z",
                              lastEditedAt: null,
                              includesCreatedEdit: false,
                              author: { login: "alice" },
                            },
                          ],
                        },
                        reviewThreads: {
                          pageInfo: { hasNextPage: false, endCursor: null },
                          nodes: [
                            {
                              comments: {
                                pageInfo: {
                                  hasNextPage: false,
                                  endCursor: null,
                                },
                                nodes: [
                                  {
                                    id: "PR_RC_1",
                                    url: "https://github.com/zsqk/active-repo/pull/2#discussion_r1",
                                    path: "src/index.ts",
                                    body: "Nit: rename variable",
                                    createdAt: "2026-12-22T04:10:00.000Z",
                                    lastEditedAt: null,
                                    includesCreatedEdit: false,
                                    author: { login: "alice" },
                                  },
                                ],
                              },
                            },
                          ],
                        },
                        timelineItems: {
                          pageInfo: { hasNextPage: false, endCursor: null },
                          nodes: [
                            {
                              __typename: "ReviewRequestedEvent",
                              createdAt: "2026-12-22T03:45:00.000Z",
                              actor: { login: "alice" },
                              requestedReviewer: { login: "bob" },
                            },
                          ],
                        },
                      },
                    ],
                  },
                },
              },
            }),
            { status: 200 },
          );
        }

        if (body.query.includes("query FetchContentEdits")) {
          const requestedIds = body.variables.nodeIds as string[];
          assert.ok(requestedIds.includes("ISSUE_1"));
          assert.ok(requestedIds.includes("IC_NEW"));
          assert.ok(requestedIds.includes("IC_OLD_FALLBACK"));
          assert.ok(requestedIds.includes("PR_2"));

          return new Response(
            JSON.stringify({
              data: {
                nodes: [
                  {
                    __typename: "Issue",
                    id: "ISSUE_1",
                    includesCreatedEdit: true,
                    userContentEdits: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: [
                        {
                          editedAt: "2026-12-22T01:00:00.000Z",
                          deletedAt: null,
                          diff: "Original issue body",
                          editor: { login: "alice" },
                        },
                        {
                          editedAt: "2026-12-22T01:30:00.000Z",
                          deletedAt: null,
                          diff: "Current edited issue body",
                          editor: { login: "alice" },
                        },
                      ],
                    },
                  },
                  {
                    __typename: "IssueComment",
                    id: "IC_NEW",
                    includesCreatedEdit: true,
                    userContentEdits: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: [
                        {
                          editedAt: "2026-12-22T02:00:00.000Z",
                          deletedAt: null,
                          diff: "Initial comment",
                          editor: { login: "alice" },
                        },
                        {
                          editedAt: "2026-12-22T02:10:00.000Z",
                          deletedAt: null,
                          diff: "Updated comment",
                          editor: { login: "alice" },
                        },
                      ],
                    },
                  },
                  {
                    __typename: "IssueComment",
                    id: "IC_OLD_FALLBACK",
                    includesCreatedEdit: true,
                    userContentEdits: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: [
                        {
                          editedAt: "2026-10-01T00:00:00.000Z",
                          deletedAt: null,
                          diff: "Old floor comment v0",
                          editor: { login: "alice" },
                        },
                        {
                          editedAt: "2026-12-22T02:30:00.000Z",
                          deletedAt: null,
                          diff: "Old floor comment v1",
                          editor: { login: "alice" },
                        },
                      ],
                    },
                  },
                  {
                    __typename: "PullRequest",
                    id: "PR_2",
                    includesCreatedEdit: true,
                    userContentEdits: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: [
                        {
                          editedAt: "2026-12-22T03:00:00.000Z",
                          deletedAt: null,
                          diff: "PR body v1",
                          editor: { login: "alice" },
                        },
                        {
                          editedAt: "2026-12-22T03:30:00.000Z",
                          deletedAt: null,
                          diff: "PR body v2",
                          editor: { login: "alice" },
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

      // Long-thread REST fallback for /issues/comments
      if (url.includes("/repos/zsqk/active-repo/issues/comments?")) {
        return new Response(
          JSON.stringify([
            // Duplicate of IC_NEW should be skipped
            {
              node_id: "IC_NEW",
              html_url:
                "https://github.com/zsqk/active-repo/issues/1#issuecomment-100",
              issue_url:
                "https://api.github.com/repos/zsqk/active-repo/issues/1",
              body: "Updated comment",
              created_at: "2026-12-22T02:00:00.000Z",
              updated_at: "2026-12-22T02:10:00.000Z",
              user: { login: "alice" },
            },
            // Older floor comment edited today
            {
              node_id: "IC_OLD_FALLBACK",
              html_url:
                "https://github.com/zsqk/active-repo/issues/1#issuecomment-1",
              issue_url:
                "https://api.github.com/repos/zsqk/active-repo/issues/1",
              body: "Old floor comment v1",
              created_at: "2026-10-01T00:00:00.000Z",
              updated_at: "2026-12-22T02:30:00.000Z",
              user: { login: "alice" },
            },
          ]),
          { status: 200 },
        );
      }

      // Branch push /activity
      if (url.includes("/repos/zsqk/active-repo/activity?")) {
        return new Response(
          JSON.stringify([
            {
              before: "aaa111",
              after: "bbb222",
              ref: "refs/heads/feat/collector",
              timestamp: "2026-12-22T05:00:00.000Z",
              activity_type: "push",
              actor: { login: "alice" },
            },
            {
              before: ZERO_SHA,
              after: "ccc333",
              ref: "refs/heads/feat/new-branch",
              timestamp: "2026-12-22T05:30:00.000Z",
              activity_type: "push",
              actor: { login: "alice" },
            },
            {
              before: "ddd444",
              after: "eee555",
              ref: "refs/heads/feat/rebased",
              timestamp: "2026-12-22T06:00:00.000Z",
              activity_type: "force_push",
              actor: { login: "alice" },
            },
          ]),
          { status: 200 },
        );
      }

      if (url.includes("/compare/aaa111...bbb222")) {
        return new Response(
          JSON.stringify({
            html_url:
              "https://github.com/zsqk/active-repo/compare/aaa111...bbb222",
            commits: [
              {
                sha: "bbb222",
                html_url: "https://github.com/zsqk/active-repo/commit/bbb222",
                author: { login: "alice" },
                commit: {
                  message: "feat: implement collector",
                  author: { date: "2026-12-22T04:55:00.000Z" },
                },
              },
            ],
          }),
          { status: 200 },
        );
      }

      if (url.includes("/compare/main...ccc333")) {
        return new Response(
          JSON.stringify({
            html_url:
              "https://github.com/zsqk/active-repo/compare/main...ccc333",
            commits: [
              {
                sha: "ccc333",
                html_url: "https://github.com/zsqk/active-repo/commit/ccc333",
                author: { login: "alice" },
                commit: {
                  message: "feat: bootstrap new branch",
                  author: { date: "2026-12-22T05:25:00.000Z" },
                },
              },
            ],
          }),
          { status: 200 },
        );
      }

      if (url.includes("/compare/ddd444...eee555")) {
        return new Response("Not Found", { status: 404 });
      }

      return new Response(`Unexpected request: ${url}`, { status: 500 });
    };

    const result = await getUserDailyActivity({
      auth: { type: "token", token: "ghs_test_token" },
      org: "zsqk",
      username: "alice",
      date: "2026-12-22",
      timeZone: "Asia/Singapore",
      fetch: mockFetch,
    });

    assert.equal(result.org, "zsqk");
    assert.equal(result.username, "alice");
    assert.equal(result.window.startIso, "2026-12-21T16:00:00.000Z");
    assert.equal(result.window.endIso, "2026-12-22T15:59:59.999Z");
    assert.equal(result.meta.scannedRepos, 2);
    assert.equal(result.meta.activeRepos, 1);
    assert.equal(result.meta.fetchedEditNodes, 4);
    assert.equal(result.meta.warnings.length, 1);
    assert.equal(result.meta.warnings[0]?.code, "COMPARE_UNAVAILABLE");

    // Verify chronological ordering
    for (let i = 1; i < result.events.length; i++) {
      const prev = Date.parse(result.events[i - 1]!.occurredAt);
      const curr = Date.parse(result.events[i]!.occurredAt);
      assert.ok(prev <= curr, `Expected sorted order at index ${i}`);
    }

    const kinds = result.events.map((e) => e.kind);
    assert.deepEqual(kinds, [
      "issue_created",
      "issue_body_edited",
      "issue_meta_updated",
      "issue_comment_created",
      "comment_edited",
      "comment_edited",
      "pr_created",
      "pr_body_edited",
      "pr_meta_updated",
      "pr_comment_created",
      "pr_comment_created",
      "pr_comment_created",
      "branch_commits_pushed",
      "branch_commits_pushed",
      "branch_commits_pushed",
    ]);

    const issueCreated = result.events[0];
    if (issueCreated?.kind !== "issue_created") {
      assert.fail("Expected first event to be issue_created");
    }
    assert.equal(issueCreated.initialBody, "Original issue body");

    const prCreated = result.events[6];
    if (prCreated?.kind !== "pr_created") {
      assert.fail("Expected seventh event to be pr_created");
    }
    assert.equal(prCreated.initialBody, "PR body v1");

    // Verify all 3 PR comment types present and empty-shell review omitted
    const prComments = result.events.filter(
      (e): e is CommentCreatedEvent => e.kind === "pr_comment_created",
    );
    assert.deepEqual(
      prComments.map((c) => c.commentType),
      ["pr_issue_comment", "pr_review_comment", "pr_review"],
    );
    assert.equal(prComments[1]?.path, "src/index.ts");
    assert.equal(prComments[2]?.reviewState, "APPROVED");

    // Verify new-branch push compared against main
    const newBranchPush = result.events.find(
      (e) =>
        e.kind === "branch_commits_pushed" && e.branch === "feat/new-branch",
    );
    if (newBranchPush?.kind !== "branch_commits_pushed") {
      assert.fail("Expected branch_commits_pushed event for feat/new-branch");
    }
    assert.equal(newBranchPush.commits.length, 1);
    assert.equal(newBranchPush.commits[0]?.sha, "ccc333");
    assert.ok(requestedUrls.some((u) => u.includes("/compare/main...ccc333")));
  });

  it("throws GitHubApiError when GraphQL returns FORBIDDEN instead of swallowing errors", async () => {
    const client = createGitHubActivityClient({
      auth: { type: "token", token: "ghs_test_token" },
      fetch: async () =>
        new Response(
          JSON.stringify({
            data: null,
            errors: [
              {
                type: "FORBIDDEN",
                message: "Resource not accessible by integration",
              },
            ],
          }),
          { status: 200 },
        ),
    });

    await assert.rejects(
      () =>
        client.getUserDailyActivity({
          org: "zsqk",
          username: "alice",
          date: "2026-12-22",
        }),
      (error: unknown) => {
        if (!(error instanceof GitHubApiError)) {
          assert.fail("Expected GitHubApiError");
        }
        assert.match(error.message, /FORBIDDEN/);
        return true;
      },
    );
  });
});
