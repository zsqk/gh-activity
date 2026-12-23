import {
  DEFAULT_API_BASE_URL,
  DEFAULT_USER_AGENT,
  GITHUB_API_VERSION,
  JWT_CLOCK_SKEW_SECONDS,
  JWT_LIFETIME_SECONDS,
  TOKEN_REFRESH_BUFFER_MS,
} from "./constants.ts";
import { GitHubAuthError } from "./errors.ts";
import {
  installationLookupResponseSchema,
  installationTokenResponseSchema,
} from "./schemas.ts";
import type { GitHubActivityAuthConfig, GitHubAppAuthConfig } from "./types.ts";

// ASN.1 DER prefix for PKCS#8 PrivateKeyInfo with rsaEncryption OID (1.2.840.113549.1.1.1)
const PKCS8_VERSION = new Uint8Array([0x02, 0x01, 0x00]);
const RSA_ALGORITHM_IDENTIFIER = new Uint8Array([
  0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01,
  0x05, 0x00,
]);

const textEncoder = new TextEncoder();

function encodeAsn1Length(length: number): Uint8Array {
  if (length < 0x80) {
    return new Uint8Array([length]);
  }

  const bytes: number[] = [];
  let remaining = length;
  while (remaining > 0) {
    bytes.unshift(remaining & 0xff);
    remaining >>= 8;
  }
  return new Uint8Array([0x80 | bytes.length, ...bytes]);
}

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const chunk of chunks) {
    total += chunk.length;
  }
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.length;
  }
  return output;
}

function wrapPkcs1InPkcs8(pkcs1Der: Uint8Array): Uint8Array {
  const privateKeyOctetString = concatBytes([
    new Uint8Array([0x04]),
    encodeAsn1Length(pkcs1Der.length),
    pkcs1Der,
  ]);
  const inner = concatBytes([
    PKCS8_VERSION,
    RSA_ALGORITHM_IDENTIFIER,
    privateKeyOctetString,
  ]);
  return concatBytes([
    new Uint8Array([0x30]),
    encodeAsn1Length(inner.length),
    inner,
  ]);
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function decodePrivateKeyToPkcs8(pem: string): Uint8Array {
  const normalized = pem.trim();
  const isPkcs1 =
    normalized.includes("-----BEGIN RSA PRIVATE KEY-----") &&
    normalized.includes("-----END RSA PRIVATE KEY-----");
  const isPkcs8 =
    normalized.includes("-----BEGIN PRIVATE KEY-----") &&
    normalized.includes("-----END PRIVATE KEY-----");

  if (!isPkcs1 && !isPkcs8) {
    throw new GitHubAuthError(
      "Unsupported private key PEM format: expected RSA PRIVATE KEY (PKCS#1) or PRIVATE KEY (PKCS#8)",
    );
  }

  const base64Body = normalized
    .replace(/-----BEGIN [A-Z0-9 ]+-----/g, "")
    .replace(/-----END [A-Z0-9 ]+-----/g, "")
    .replace(/\s+/g, "");

  if (!base64Body) {
    throw new GitHubAuthError("Private key PEM body is empty");
  }

  let der: Uint8Array;
  try {
    der = base64ToBytes(base64Body);
  } catch (error) {
    throw new GitHubAuthError(
      "Failed to decode base64 private key PEM",
      undefined,
      {
        cause: error,
      },
    );
  }

  return isPkcs1 ? wrapPkcs1InPkcs8(der) : der;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export async function createGitHubAppJwt(params: {
  appId: string | number;
  privateKey: string;
  nowMs?: number;
}): Promise<string> {
  const nowSeconds = Math.floor((params.nowMs ?? Date.now()) / 1000);
  const headerJson = JSON.stringify({ alg: "RS256", typ: "JWT" });
  const payloadJson = JSON.stringify({
    iat: nowSeconds - JWT_CLOCK_SKEW_SECONDS,
    exp: nowSeconds + JWT_LIFETIME_SECONDS,
    iss: String(params.appId),
  });

  const signingInput = `${bytesToBase64Url(textEncoder.encode(headerJson))}.${bytesToBase64Url(textEncoder.encode(payloadJson))}`;
  const pkcs8Bytes = decodePrivateKeyToPkcs8(params.privateKey);

  let cryptoKey: CryptoKey;
  try {
    cryptoKey = await crypto.subtle.importKey(
      "pkcs8",
      toArrayBuffer(pkcs8Bytes),
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"],
    );
  } catch (error) {
    throw new GitHubAuthError(
      "Failed to import GitHub App RSA private key",
      undefined,
      {
        cause: error,
      },
    );
  }

  const signatureBuffer = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    cryptoKey,
    toArrayBuffer(textEncoder.encode(signingInput)),
  );
  const signatureB64 = bytesToBase64Url(new Uint8Array(signatureBuffer));
  return `${signingInput}.${signatureB64}`;
}

interface CachedInstallationToken {
  token: string;
  expiresAtMs: number;
}

export interface TokenProvider {
  getToken(org: string, signal?: AbortSignal): Promise<string>;
}

export function createTokenProvider(params: {
  auth: GitHubActivityAuthConfig;
  apiBaseUrl?: string;
  userAgent?: string;
  fetchImpl?: typeof globalThis.fetch;
  now?: () => number;
}): TokenProvider {
  if (params.auth.type === "token") {
    const tokenConfig = params.auth.token;
    return {
      async getToken(org: string): Promise<string> {
        const resolved =
          typeof tokenConfig === "function"
            ? await tokenConfig(org)
            : tokenConfig;
        if (!resolved || resolved.trim() === "") {
          throw new GitHubAuthError(
            `Resolved empty GitHub token for org "${org}"`,
          );
        }
        return resolved.trim();
      },
    };
  }

  return createGitHubAppTokenProvider({
    auth: params.auth,
    apiBaseUrl: (params.apiBaseUrl ?? DEFAULT_API_BASE_URL).replace(/\/+$/, ""),
    userAgent: params.userAgent ?? DEFAULT_USER_AGENT,
    fetchImpl: params.fetchImpl ?? globalThis.fetch,
    now: params.now ?? Date.now,
  });
}

function createGitHubAppTokenProvider(params: {
  auth: GitHubAppAuthConfig;
  apiBaseUrl: string;
  userAgent: string;
  fetchImpl: typeof globalThis.fetch;
  now: () => number;
}): TokenProvider {
  const tokenCache = new Map<string, CachedInstallationToken>();
  const installationIdCache = new Map<string, number>();
  const inflightFetches = new Map<string, Promise<CachedInstallationToken>>();

  async function resolveInstallationId(
    org: string,
    jwt: string,
    signal?: AbortSignal,
  ): Promise<number> {
    if (params.auth.installationId !== undefined) {
      return params.auth.installationId;
    }

    const cacheKey = org.toLowerCase();
    const cachedId = installationIdCache.get(cacheKey);
    if (cachedId !== undefined) {
      return cachedId;
    }

    const url = `${params.apiBaseUrl}/orgs/${encodeURIComponent(org)}/installation`;
    const response = await params.fetchImpl(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": GITHUB_API_VERSION,
        "User-Agent": params.userAgent,
      },
      signal,
    });

    if (!response.ok) {
      const bodyText = await response.text().catch(() => "");
      throw new GitHubAuthError(
        `Failed to resolve GitHub App installation for org "${org}" (HTTP ${response.status}): ${bodyText}`,
        response.status,
      );
    }

    const parsed = installationLookupResponseSchema.safeParse(
      await response.json(),
    );
    if (!parsed.success) {
      throw new GitHubAuthError(
        `Unexpected installation lookup response for org "${org}": ${parsed.error.message}`,
      );
    }

    installationIdCache.set(cacheKey, parsed.data.id);
    return parsed.data.id;
  }

  async function requestInstallationToken(
    org: string,
    signal?: AbortSignal,
  ): Promise<CachedInstallationToken> {
    const jwt = await createGitHubAppJwt({
      appId: params.auth.appId,
      privateKey: params.auth.privateKey,
      nowMs: params.now(),
    });

    const installationId = await resolveInstallationId(org, jwt, signal);
    const url = `${params.apiBaseUrl}/app/installations/${installationId}/access_tokens`;
    const response = await params.fetchImpl(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": GITHUB_API_VERSION,
        "User-Agent": params.userAgent,
      },
      signal,
    });

    if (!response.ok) {
      const bodyText = await response.text().catch(() => "");
      throw new GitHubAuthError(
        `Failed to create installation access token for org "${org}" (HTTP ${response.status}): ${bodyText}`,
        response.status,
      );
    }

    const parsed = installationTokenResponseSchema.safeParse(
      await response.json(),
    );
    if (!parsed.success) {
      throw new GitHubAuthError(
        `Unexpected installation token response for org "${org}": ${parsed.error.message}`,
      );
    }

    const expiresAtMs = Date.parse(parsed.data.expires_at);
    if (Number.isNaN(expiresAtMs)) {
      throw new GitHubAuthError(
        `Invalid expires_at timestamp "${parsed.data.expires_at}" in installation token response`,
      );
    }

    return {
      token: parsed.data.token,
      expiresAtMs,
    };
  }

  return {
    async getToken(org: string, signal?: AbortSignal): Promise<string> {
      const cacheKey = `${org.toLowerCase()}:${params.auth.installationId ?? "auto"}`;
      const cached = tokenCache.get(cacheKey);
      if (
        cached &&
        params.now() < cached.expiresAtMs - TOKEN_REFRESH_BUFFER_MS
      ) {
        return cached.token;
      }

      const existingInflight = inflightFetches.get(cacheKey);
      if (existingInflight) {
        const entry = await existingInflight;
        return entry.token;
      }

      const promise = requestInstallationToken(org, signal)
        .then((entry) => {
          tokenCache.set(cacheKey, entry);
          return entry;
        })
        .finally(() => {
          inflightFetches.delete(cacheKey);
        });

      inflightFetches.set(cacheKey, promise);
      const entry = await promise;
      return entry.token;
    },
  };
}
