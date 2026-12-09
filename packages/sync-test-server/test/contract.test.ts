/** Run the shared sync contract against the open in-memory test server. */
import { startTestSyncServer } from "../src/index.js";
import { runSyncContract } from "./contract.js";

const ACCOUNT = "acct-ada";
const VALID = "token-valid";
const BAD = "token-bad";
const UNKNOWN = "token-unknown";
const DISALLOWED = "token-disallowed";

runSyncContract("open test server", async () => {
  const server = await startTestSyncServer({
    accountId: ACCOUNT,
    auth: {
      verify: async (token) => {
        if (token === BAD) throw new Error("bad token");
        return { subject: token };
      },
      resolveAccount: async (identity) => {
        const subject = (identity as { subject: string }).subject;
        if (subject === UNKNOWN) return null;
        if (subject === DISALLOWED) return { id: "acct-other" };
        return { id: ACCOUNT };
      },
      isAllowlisted: async (accountId) => accountId === ACCOUNT,
    },
  });
  return {
    baseUrl: server.baseUrl,
    accountId: ACCOUNT,
    token: VALID,
    tokenThatFailsVerification: BAD,
    tokenForUnknownAccount: UNKNOWN,
    tokenForDisallowedAccount: DISALLOWED,
    close: () => server.close(),
  };
});
