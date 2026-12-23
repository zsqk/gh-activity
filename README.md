# gh-activity

Stateless, on-demand GitHub organization member daily activity collector (pnpm TypeScript monorepo).

Given `(org, username, date, timeZone)`, `@zsqk/gh-activity` combines GitHub GraphQL API and REST Activity / Compare APIs to reconstruct all 10 categories of daily engineering activity without requiring webhook queues or a backing database:

1. **Issue created** (`issue_created`) with restored `initialBody` (unpolluted by later edits)
2. **Issue body edited** (`issue_body_edited`) with standard Unified Diff (`+/-`)
3. **Issue metadata updated** (`issue_meta_updated`) with `before` / `after` states
4. **Issue comment created** (`issue_comment_created`) with restored `initialBody`
5. **Issue / PR comment edited** (`comment_edited`) with standard Unified Diff (`+/-`)
6. **Pull request created** (`pr_created`) with restored `initialBody`
7. **Pull request body edited** (`pr_body_edited`) with standard Unified Diff (`+/-`)
8. **Branch commits pushed** (`branch_commits_pushed`) with server push timestamp, branch, and commit list
9. **Pull request comment created** (`pr_comment_created`) covering PR conversation comments, substantive reviews, and inline review thread comments
10. **Pull request metadata updated** (`pr_meta_updated`) with `before` / `after` states

## Monorepo Structure

```text
gh-activity/
├── packages/
│   └── gh-activity/   # @zsqk/gh-activity - cross-runtime TypeScript library (Web Standard APIs)
├── pnpm-workspace.yaml
└── tsconfig.base.json
```

Built strictly against Web Standard APIs (`fetch`, `crypto.subtle`, `Intl.DateTimeFormat`), `@zsqk/gh-activity` runs across Node.js (20+), Deno, Bun, and Cloudflare Workers.

## Quick Start

```ts
import { createGitHubActivityClient } from "@zsqk/gh-activity";

const client = createGitHubActivityClient({
  auth: {
    type: "github-app",
    appId: process.env.GITHUB_APP_ID!,
    // Supports both PKCS#1 (GitHub App default download) and PKCS#8 PEM keys
    privateKey: process.env.GITHUB_APP_PRIVATE_KEY!,
  },
});

const result = await client.getUserDailyActivity({
  org: "zsqk",
  username: "octocat",
  date: "2026-12-22",
  timeZone: "Asia/Singapore",
});

console.log(result.events);
```

See [packages/gh-activity/README.md](packages/gh-activity/README.md) for full configuration options, event schemas, and GitHub App minimal read-only permissions.

## Development

```sh
pnpm install
pnpm run format:check
pnpm run typecheck
pnpm test
pnpm run build
```

## License

[MIT](LICENSE)
