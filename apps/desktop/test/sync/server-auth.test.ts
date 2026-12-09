/**
 * The desktop client's own error mapping over a real JWT check: the same three
 * gates the server applies (signature/issuer/audience, account lookup,
 * allowlist), seen through `SyncApiClient`.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestSyncServer, type TestSyncServer } from "../../../../packages/sync-test-server/src/index.js";
import { createJwtVerifier, startTestIssuer, type TestIssuer } from "../../e2e/support/oidc-issuer.js";
import { SyncApiClient } from "../../src/sync/client.js";

let issuer: TestIssuer;
let server: TestSyncServer;
let accountId: string;

beforeAll(async () => {
  issuer = await startTestIssuer();
  accountId = randomUUID();
  const verify = createJwtVerifier({ issuer: issuer.issuer, audience: issuer.audience, jwksUri: issuer.jwksUri });
  server = await startTestSyncServer({
    accountId,
    auth: {
      verify: (token) => verify(token),
      resolveAccount: async (identity) => {
        const subject = (identity as { subject: string }).subject;
        if (subject === "account-ghost") return null;
        if (subject === "account-admin") return { id: "other-account" };
        return { id: accountId };
      },
      isAllowlisted: async (id) => id === accountId,
    },
  });
});

afterAll(async () => {
  await server?.close();
  await issuer?.close();
});

function client(token: string | null): SyncApiClient {
  return new SyncApiClient({
    baseUrl: () => server.baseUrl,
    getAccessToken: async () => token,
    getDeviceSession: async () => "unused",
  });
}

describe("account auth through the client", () => {
  it("accepts a valid, allowlisted token", async () => {
    await expect(client(await issuer.issueIdToken("account-ada")).me()).resolves.toEqual({ accountId });
  });

  it("maps a token that fails verification to 401 unauthorized", async () => {
    await expect(client("not-a-jwt").me()).rejects.toMatchObject({ status: 401, code: "unauthorized" });
  });

  it("maps a missing token to 401", async () => {
    await expect(client(null).me()).rejects.toMatchObject({ status: 401, code: "not_signed_in" });
  });

  it("rejects an expired token as 401", async () => {
    const expired = await issuer.issueIdToken("account-ada", undefined, -60);
    await expect(client(expired).me()).rejects.toMatchObject({ status: 401, code: "unauthorized" });
  });

  it("rejects a token for the wrong audience as 401", async () => {
    const wrongAudience = await issuer.issueIdToken("account-ada", "some-other-audience");
    await expect(client(wrongAudience).me()).rejects.toMatchObject({ status: 401, code: "unauthorized" });
  });

  it("maps a verified token with no account to 403 unknown_account", async () => {
    const ghost = await issuer.issueIdToken("account-ghost");
    await expect(client(ghost).me()).rejects.toMatchObject({ status: 403, code: "unknown_account" });
  });

  it("maps a non-allowlisted account to 403 sync_not_allowed", async () => {
    const admin = await issuer.issueIdToken("account-admin");
    await expect(client(admin).me()).rejects.toMatchObject({ status: 403, code: "sync_not_allowed" });
  });
});
