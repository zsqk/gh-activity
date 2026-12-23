# @zsqk/gh-activity

Stateless, on-demand TypeScript library for collecting a GitHub organization member's complete daily engineering activity (all 10 event types with restored `initialBody`, Unified Diffs, metadata `before`/`after` reverse replay, and branch push commits).

Runs on pure Web Standard APIs (`fetch`, `crypto.subtle`, `Intl.DateTimeFormat`) and supports Node.js 20+, Deno, Bun, and Cloudflare Workers.

## Installation

```sh
pnpm add @zsqk/gh-activity
```

## GitHub App Minimal Read-Only Permissions

No webhook endpoint is required. Grant the GitHub App only read-only permissions:

| Scope               | Permission              | Access    | Purpose                                                                          |
| :------------------ | :---------------------- | :-------- | :------------------------------------------------------------------------------- |
| Repository          | `Contents`              | Read-only | `/repos/{owner}/{repo}/activity` push timeline and `/compare` commits            |
| Repository          | `Issues`                | Read-only | Issue body, comments, timeline, and PR `userContentEdits`                        |
| Repository          | `Pull requests`         | Read-only | PR body, reviews, inline review threads, and PR timeline                         |
| Repository          | `Metadata`              | Read-only | Listing organization repositories                                                |
| Organization / Repo | `Projects` _(optional)_ | Read-only | Required only when `includeProjects: true` for `ProjectV2ItemStatusChangedEvent` |

## Usage

### With GitHub App Credentials (Recommended)

```ts
import { createGitHubActivityClient } from "@zsqk/gh-activity";

const client = createGitHubActivityClient({
  auth: {
    type: "github-app",
    appId: "123456",
    // Accepts both PKCS#1 ("BEGIN RSA PRIVATE KEY") and PKCS#8 ("BEGIN PRIVATE KEY")
    privateKey: process.env.GITHUB_APP_PRIVATE_KEY!,
    // Optional: automatically resolved via GET /orgs/{org}/installation when omitted
    installationId: undefined,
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

### With an Existing Token or Custom Token Provider

```ts
import { getUserDailyActivity } from "@zsqk/gh-activity";

const result = await getUserDailyActivity({
  auth: {
    type: "token",
    token: async (org) => fetchTokenForOrg(org),
  },
  org: "zsqk",
  username: "octocat",
  date: "2026-12-22",
  repos: ["api", "web"],
});
```

## Event Model (`DailyActivityEvent`)

`result.events` is sorted ascending by `occurredAt` and contains discriminated union entries:

- `issue_created` | `pr_created`: `{ occurredAt, repo, number, title, url, initialBody }`
- `issue_body_edited` | `pr_body_edited`: `{ occurredAt, repo, number, title, url, diff }`
- `issue_meta_updated` | `pr_meta_updated`: `{ occurredAt, repo, number, title, url, field, delta?, before, after }`
- `issue_comment_created` | `pr_comment_created`: `{ commentType, occurredAt, repo, targetNumber, url, initialBody, reviewState?, path? }`
- `comment_edited`: `{ commentType, occurredAt, repo, targetNumber, url, diff }`
- `branch_commits_pushed`: `{ occurredAt, repo, branch, isForcePush, beforeSha, afterSha, compareUrl, commits }`

## Known GitHub Platform Boundaries

1. **~5-minute edit grace window**: Self-edits made within roughly 5 minutes of creation are folded in-place by GitHub without creating a separate `UserContentEdit` node.
2. **Hard-deleted / redacted content**: Permanently deleted items or manually redacted revision snapshots cannot be recovered retroactively (`[redacted]` is substituted for redacted edit entries).
3. **Label renames & deletions**: Renamed labels reflect their current name; deleted label entities resolve to `null`.
4. **External personal fork pushes**: `/repos/{owner}/{repo}/activity` records pushes to organization repository branches, not pushes made to external personal fork repositories.
