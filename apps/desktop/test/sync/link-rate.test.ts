/**
 * The device-link relay's rate rules, matching the real server:
 * one open request per device, at most three open per account, and a
 * three-mismatch lock that ends 24 h after the third.
 */
import { describe, expect, it } from "vitest";
import { startTestSyncServer, type TestSyncServer } from "../../../../packages/sync-test-server/src/index.js";

async function fresh(): Promise<{ server: TestSyncServer; accountId: string }> {
  const server = await startTestSyncServer();
  return { server, accountId: server.accountId };
}

describe("link relay rate rules", () => {
  it("refuses a fourth open request for the account", async () => {
    const { server, accountId } = await fresh();
    try {
      const devices = [0, 1, 2, 3].map(() => server.registerDevice(accountId));
      const transports = devices.map((deviceId) => server.linkTransport(accountId, deviceId));
      await transports[0]!.start(new Uint8Array(32).fill(1));
      await transports[1]!.start(new Uint8Array(32).fill(2));
      await transports[2]!.start(new Uint8Array(32).fill(3));
      await expect(transports[3]!.start(new Uint8Array(32).fill(4))).rejects.toMatchObject({
        status: 429,
        code: "link_rate_limited",
      });
    } finally {
      await server.close();
    }
  });

  it("locks approval after three mismatches within 24 h", async () => {
    const { server, accountId } = await fresh();
    try {
      const deviceId = server.registerDevice(accountId);
      const link = server.linkTransport(accountId, deviceId);
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const { rid } = await link.start(new Uint8Array(32).fill(attempt + 1));
        await link.cancel(rid, "mismatch");
      }
      await expect(link.start(new Uint8Array(32).fill(9))).rejects.toMatchObject({
        status: 429,
        code: "link_locked",
      });
    } finally {
      await server.close();
    }
  });
});
