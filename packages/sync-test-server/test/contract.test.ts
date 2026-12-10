/** Run the shared sync contract against the open in-memory test server. */
import {
  exportAccountPrivateKey,
  exportAccountPublicKey,
  generateAccountKeyPair,
} from "@gumply/sync-crypto";
import { startTestSyncServer } from "../src/index.js";
import { runSyncContract } from "./contract.js";

const ACCOUNT = "acct-ada";
const SECOND = "acct-bob";
const KEYLESS = "acct-carol";
const ADMIN = "acct-admin";

const VALID = "token-ada";
const TOKEN_SECOND = "token-bob";
const TOKEN_KEYLESS = "token-carol";
const TOKEN_ADMIN = "token-admin";
const BAD = "token-bad";
const UNKNOWN = "token-unknown";

const EMAIL_A = "ada@example.test";
const EMAIL_B = "bob@example.test";
const EMAIL_KEYLESS = "carol@example.test";
const EMAIL_ADMIN = "admin@example.test";
const UNKNOWN_EMAIL = "nobody@example.test";

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

runSyncContract("open test server", async () => {
  const aKeys = await generateAccountKeyPair();
  const bKeys = await generateAccountKeyPair();
  const publicA = b64(await exportAccountPublicKey(aKeys));
  const privateA = b64(await exportAccountPrivateKey(aKeys));
  const publicB = b64(await exportAccountPublicKey(bKeys));
  const privateB = b64(await exportAccountPrivateKey(bKeys));

  let clockMs = Date.now();
  const clock = {
    now: () => new Date(clockMs),
    advance: (ms: number) => {
      clockMs += ms;
    },
  };

  const server = await startTestSyncServer({
    accountId: ACCOUNT,
    now: clock.now,
    auth: {
      verify: async (token) => {
        if (token === BAD) throw new Error("bad token");
        return { subject: token };
      },
      resolveAccount: async (identity) => {
        const subject = (identity as { subject: string }).subject;
        if (subject === UNKNOWN) return null;
        if (subject === VALID) return { id: ACCOUNT };
        if (subject === TOKEN_SECOND) return { id: SECOND };
        if (subject === TOKEN_KEYLESS) return { id: KEYLESS };
        if (subject === TOKEN_ADMIN) return { id: ADMIN };
        return null;
      },
      isAllowlisted: async (accountId) => [ACCOUNT, SECOND, KEYLESS].includes(accountId),
    },
  });

  server.createAccount(SECOND);
  server.createAccount(KEYLESS);
  server.createAccount(ADMIN);
  server.putAccountPublic(ACCOUNT, new Uint8Array(Buffer.from(publicA, "base64")));
  server.putAccountPublic(SECOND, new Uint8Array(Buffer.from(publicB, "base64")));
  server.setAccountEmail(ACCOUNT, EMAIL_A);
  server.setAccountEmail(SECOND, EMAIL_B);
  server.setAccountEmail(KEYLESS, EMAIL_KEYLESS);
  server.setAccountEmail(ADMIN, EMAIL_ADMIN);

  return {
    baseUrl: server.baseUrl,
    accountId: ACCOUNT,
    ticketSessionDelayMs: async (ticket) => server.wsTicketSessionDelayMs(ticket),
    token: VALID,
    tokenThatFailsVerification: BAD,
    tokenForUnknownAccount: UNKNOWN,
    tokenForDisallowedAccount: TOKEN_ADMIN,
    accountKeys: { publicKey: publicA, privateKey: privateA },
    accountEmail: EMAIL_A,
    secondAccount: {
      accountId: SECOND,
      email: EMAIL_B,
      token: TOKEN_SECOND,
      publicKey: publicB,
      privateKey: privateB,
    },
    keylessAccount: { accountId: KEYLESS, email: EMAIL_KEYLESS, token: TOKEN_KEYLESS },
    disallowedAccountId: ADMIN,
    disallowedEmail: EMAIL_ADMIN,
    unknownEmail: UNKNOWN_EMAIL,
    clock: { advance: clock.advance },
    frameCounter: async (vaultId, epoch) => server.frameCounter(vaultId, epoch),
    close: () => server.close(),
  };
});
