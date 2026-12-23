import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { describe, it } from "node:test";
import { createGitHubAppJwt, createTokenProvider } from "./auth.ts";
import { GitHubAuthError, ValidationError } from "./errors.ts";

function decodeBase64UrlJson(segment: string): Record<string, unknown> {
  const padded = segment.replace(/-/g, "+").replace(/_/g, "/");
  const json = Buffer.from(padded, "base64").toString("utf8");
  return JSON.parse(json) as Record<string, unknown>;
}

describe("auth", () => {
  const keyPair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pkcs1Pem = keyPair.privateKey
    .export({ type: "pkcs1", format: "pem" })
    .toString();
  const pkcs8Pem = keyPair.privateKey
    .export({ type: "pkcs8", format: "pem" })
    .toString();
  const publicKeyPem = keyPair.publicKey
    .export({ type: "spki", format: "pem" })
    .toString();

  it("signs valid RS256 JWTs from both PKCS#1 (GitHub App default) and PKCS#8 PEM keys", async () => {
    const fixedNowMs = Date.parse("2026-12-22T10:00:00.000Z");

    for (const privateKey of [pkcs1Pem, pkcs8Pem]) {
      const jwt = await createGitHubAppJwt({
        appId: 123456,
        privateKey,
        nowMs: fixedNowMs,
      });

      const parts = jwt.split(".");
      assert.equal(parts.length, 3);
      const [headerPart, payloadPart, signaturePart] = parts as [
        string,
        string,
        string,
      ];

      const header = decodeBase64UrlJson(headerPart);
      const payload = decodeBase64UrlJson(payloadPart);
      assert.deepEqual(header, { alg: "RS256", typ: "JWT" });
      assert.equal(payload.iss, "123456");
      assert.equal(payload.iat, Math.floor(fixedNowMs / 1000) - 60);
      assert.equal(payload.exp, Math.floor(fixedNowMs / 1000) + 9 * 60);

      const signature = Buffer.from(
        signaturePart.replace(/-/g, "+").replace(/_/g, "/"),
        "base64",
      );
      const valid = verify(
        "RSA-SHA256",
        Buffer.from(`${headerPart}.${payloadPart}`),
        publicKeyPem,
        signature,
      );
      assert.equal(valid, true);
    }
  });

  it("resolves installation ID, caches installation token across concurrent calls, and refreshes near expiry", async () => {
    let currentTimeMs = Date.parse("2026-12-22T10:00:00.000Z");
    let installationLookups = 0;
    let tokenCreates = 0;

    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      const authHeader = new Headers(init?.headers).get("authorization");
      assert.ok(authHeader?.startsWith("Bearer "));

      if (url.endsWith("/orgs/zsqk/installation")) {
        installationLookups += 1;
        return new Response(JSON.stringify({ id: 98765 }), { status: 200 });
      }
      if (url.endsWith("/app/installations/98765/access_tokens")) {
        tokenCreates += 1;
        const expiresAt = new Date(
          currentTimeMs + 60 * 60 * 1000,
        ).toISOString();
        return new Response(
          JSON.stringify({
            token: `ghs_token_${tokenCreates}`,
            expires_at: expiresAt,
          }),
          { status: 201 },
        );
      }
      return new Response("Not Found", { status: 404 });
    };

    const provider = createTokenProvider({
      auth: { type: "github-app", appId: "123456", privateKey: pkcs1Pem },
      fetchImpl: mockFetch,
      now: () => currentTimeMs,
    });

    // Concurrent calls should share one in-flight token exchange
    const [t1, t2] = await Promise.all([
      provider.getToken("zsqk"),
      provider.getToken("zsqk"),
    ]);
    assert.equal(t1, "ghs_token_1");
    assert.equal(t2, "ghs_token_1");
    assert.equal(installationLookups, 1);
    assert.equal(tokenCreates, 1);

    // Still valid 30 minutes later -> cache hit
    currentTimeMs += 30 * 60 * 1000;
    const t3 = await provider.getToken("zsqk");
    assert.equal(t3, "ghs_token_1");
    assert.equal(tokenCreates, 1);

    // Within 60s refresh buffer -> refreshes token without re-fetching installation ID
    currentTimeMs += 29 * 60 * 1000 + 30 * 1000;
    const t4 = await provider.getToken("zsqk");
    assert.equal(t4, "ghs_token_2");
    assert.equal(installationLookups, 1);
    assert.equal(tokenCreates, 2);
  });

  it("rejects invalid private keys with GitHubAuthError", async () => {
    await assert.rejects(
      () => createGitHubAppJwt({ appId: 1, privateKey: "not-a-pem" }),
      GitHubAuthError,
    );
  });

  it("validates fine-grained-pat prefix, rejects Classic PATs, and supports owner-to-PAT maps", async () => {
    const classicPatProvider = createTokenProvider({
      auth: { type: "fine-grained-pat", token: "ghp_classicToken123" },
    });
    await assert.rejects(
      () => classicPatProvider.getToken("zsqk"),
      (err: unknown) =>
        err instanceof GitHubAuthError && /Classic PAT/.test(err.message),
    );

    const boundProvider = createTokenProvider({
      auth: {
        type: "fine-grained-pat",
        token: "github_pat_single_owner",
        owner: "zsqk",
      },
    });
    assert.equal(
      await boundProvider.getToken("ZSQK"),
      "github_pat_single_owner",
    );
    assert.equal(await boundProvider.getToken(), "github_pat_single_owner");
    await assert.rejects(
      () => boundProvider.getToken("other-org"),
      GitHubAuthError,
    );

    const mapProvider = createTokenProvider({
      auth: {
        type: "fine-grained-pat",
        token: {
          zsqk: "github_pat_org_a",
          acme: "github_pat_org_b",
        },
      },
    });
    assert.equal(await mapProvider.getToken("Acme"), "github_pat_org_b");
    await assert.rejects(() => mapProvider.getToken(), GitHubAuthError);
  });

  it("resolves github-actions token and repository scope from environment", async () => {
    const actionsProvider = createTokenProvider({
      auth: {
        type: "github-actions",
        env: {
          GITHUB_TOKEN: "ghs_actions_token_1",
          GITHUB_REPOSITORY: "zsqk/gh-activity",
        },
      },
    });

    assert.equal(await actionsProvider.getToken("zsqk"), "ghs_actions_token_1");
    assert.equal(await actionsProvider.getToken(), "ghs_actions_token_1");
    await assert.rejects(
      () => actionsProvider.getToken("other-org"),
      GitHubAuthError,
    );

    assert.throws(
      () =>
        createTokenProvider({
          auth: {
            type: "github-actions",
            repository: "malformed-repo-slug",
          },
        }),
      ValidationError,
    );
  });
});
