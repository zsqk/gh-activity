# @zsqk/gh-activity

Stateless, on-demand TypeScript library for collecting structured GitHub Issue/PR activity and organization/repository member daily engineering activity (all 10 event types with restored `initialBody`, Unified Diffs, metadata `before`/`after` reverse replay, and branch push commits).

Runs on pure Web Standard APIs (`fetch`, `crypto.subtle`, `Intl.DateTimeFormat`) and supports Node.js 20+, Deno, Bun, GitHub Actions, and Cloudflare Workers.

## Installation

```sh
pnpm add @zsqk/gh-activity
```

## Authentication Modes & Minimal Read-Only Permissions

No webhook endpoint is required. Three first-class read-only designs are supported (plus a generic `token` mode):

| Mode (`auth.type`)       | Scope                       | Minimal Read-Only Permissions                                                   | Notes                                                                                                                                                                                   |
| :----------------------- | :-------------------------- | :------------------------------------------------------------------------------ | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`"github-app"`**       | Multi-repo / Multi-org      | Repo: `Contents`, `Issues`, `Pull requests`, `Metadata` (Optional: `Projects`)  | Recommended for org-wide services; auto-resolves installation ID & caches tokens                                                                                                        |
| **`"fine-grained-pat"`** | Single Org or Personal User | Repo: `Contents`, `Issues`, `Pull requests`, `Metadata` (Optional: `Projects`)  | Enforces `github_pat_` prefix (rejects over-privileged `ghp_` Classic PATs); supports multi-owner PAT maps and personal user namespaces                                                 |
| **`"github-actions"`**   | Single Workflow Repo        | Workflow `permissions`: `contents: read`, `issues: read`, `pull-requests: read` | Auto-reads `GITHUB_TOKEN`, `GITHUB_REPOSITORY`, `GITHUB_API_URL`, `GITHUB_GRAPHQL_URL`; uses direct single-repo GraphQL queries (`Projects` V2 not supported by Actions `GITHUB_TOKEN`) |

## Usage

### 1. Query an Issue or Pull Request by Node ID or Number (Primary Primitive)

Pass either a GraphQL Global Node ID (`id: "I_..."` / `"PR_..."`) or a repository Issue/PR `number` with a `[since, until]` time window (`until` defaults to now; `actor` is optional):

```ts
import { createGitHubActivityClient } from "@zsqk/gh-activity";

const client = createGitHubActivityClient({
  auth: {
    type: "fine-grained-pat",
    token: process.env.GITHUB_PAT!, // must start with "github_pat_"
    owner: "zsqk",
  },
});

// Query by GraphQL Node ID
const byNodeId = await client.getIssueOrPrActivity({
  id: "I_kwDO...",
  since: "2026-12-22T00:00:00.000Z",
  until: "2026-12-22T23:59:59.999Z",
});

// Or query by repository + Issue/PR number (owner inherited from auth.owner)
const byNumber = await client.getIssueOrPrActivity({
  repo: "gh-activity",
  number: 42,
  since: "2026-12-22T00:00:00.000Z",
  actor: "octocat",
});
```

For multiple Issue/PR node IDs in a single batched GraphQL query, use `client.getNodesActivity({ ids, since, until?, actor? })`.

### 2. Inside GitHub Actions (`GITHUB_TOKEN`)

Zero-boilerplate setup inside a workflow (`GITHUB_TOKEN`, `GITHUB_REPOSITORY`, and GHES API URLs are auto-detected from environment variables):

```ts
import { createGitHubActivityClient } from "@zsqk/gh-activity";

const client = createGitHubActivityClient({
  auth: { type: "github-actions" },
});

// Automatically targets GITHUB_REPOSITORY
const prActivity = await client.getIssueOrPrActivity({
  number: 42,
  since: "2026-12-22T00:00:00.000Z",
});

// Direct single-repo daily scan without org-level GraphQL permissions
const dailyInThisRepo = await client.getUserDailyActivity({
  username: "octocat",
  date: "2026-12-22",
});
```

### 3. With Fine-grained PAT (Single Owner or Multi-Org Map)

Because each Fine-grained PAT on GitHub is scoped to one resource owner (an Organization or a Personal User), you can pass either a single token or an owner-to-PAT map:

```ts
import { createGitHubActivityClient } from "@zsqk/gh-activity";

const client = createGitHubActivityClient({
  auth: {
    type: "fine-grained-pat",
    token: {
      zsqk: process.env.ZSQK_GITHUB_PAT!,
      "personal-handle": process.env.PERSONAL_GITHUB_PAT!,
    },
  },
});

const result = await client.getUserDailyActivity({
  org: "zsqk",
  username: "octocat",
  date: "2026-12-22",
  timeZone: "Asia/Singapore",
});
```

### 4. With GitHub App Credentials

```ts
import { createGitHubActivityClient } from "@zsqk/gh-activity";

const client = createGitHubActivityClient({
  auth: {
    type: "github-app",
    appId: "123456",
    // Accepts both PKCS#1 ("BEGIN RSA PRIVATE KEY") and PKCS#8 ("BEGIN PRIVATE KEY")
    privateKey: process.env.GITHUB_APP_PRIVATE_KEY!,
  },
  concurrency: 5,
  includeProjects: false,
});

const result = await client.getUserDailyActivity({
  org: "zsqk",
  username: "octocat",
  date: "2026-12-22",
  timeZone: "Asia/Singapore",
});
```

## Event Model (`IssueOrPrActivityEvent` / `DailyActivityEvent`)

`result.events` is sorted ascending by `occurredAt` and contains discriminated union entries:

- `issue_created` | `pr_created`: `{ occurredAt, actor?, repo, number, title, url, initialBody }`
- `issue_body_edited` | `pr_body_edited`: `{ occurredAt, actor?, repo, number, title, url, diff }`
- `issue_meta_updated` | `pr_meta_updated`: `{ occurredAt, actor?, repo, number, title, url, field, delta?, before, after }`
- `issue_comment_created` | `pr_comment_created`: `{ commentType, occurredAt, actor?, repo, targetNumber, url, initialBody, reviewState?, path? }`
- `comment_edited`: `{ commentType, occurredAt, actor?, repo, targetNumber, url, diff }`
- `branch_commits_pushed`: `{ occurredAt, repo, branch, isForcePush, beforeSha, afterSha, compareUrl, commits }` _(returned by `getUserDailyActivity`)_

## Known GitHub Platform Boundaries

1. **~5-minute edit grace window**: Self-edits made within roughly 5 minutes of creation are folded in-place by GitHub without creating a separate `UserContentEdit` node.
2. **Hard-deleted / redacted content**: Permanently deleted items or manually redacted revision snapshots cannot be recovered retroactively (`[redacted]` is substituted for redacted edit entries).
3. **Label renames & deletions**: Renamed labels reflect their current name; deleted label entities resolve to `null`.
4. **External personal fork pushes**: `/repos/{owner}/{repo}/activity` records pushes to organization repository branches, not pushes made to external personal fork repositories.
