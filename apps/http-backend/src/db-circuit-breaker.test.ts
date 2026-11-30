import { Request, Response } from "express";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { errorHandler } from "./middlewares/error.middleware";

vi.mock("./utils/token", () => ({
  verifyToken: () => ({ userId: "user", type: "access", tokenVersion: 0 }),
}));

// A real Prisma client pointed at a closed port: a genuine "database is down".
const environment = {
  DATABASE_URL: "postgresql://user:password@127.0.0.1:1/unreachable",
  DB_RETRY_BASE_DELAY_MS: "1",
  DB_CIRCUIT_OPEN_MS: "200",
};

type Db = typeof import("@repo/db/client");

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("database circuit breaker", () => {
  let db: Db["prismaClient"];
  let authenticate: typeof import("./middlewares/auth.middleware.js").authenticate;
  const previous: Record<string, string | undefined> = {};
  const query = () => db.user.findMany();

  beforeAll(async () => {
    for (const [key, value] of Object.entries(environment)) {
      previous[key] = process.env[key];
      process.env[key] = value;
    }
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    db = (await import("@repo/db/client")).prismaClient;
    ({ authenticate } = await import("./middlewares/auth.middleware.js"));
  });

  afterAll(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    vi.restoreAllMocks();
  });

  // The steps share the breaker's state, so they run as one sequence.
  it("opens after five failures, fails fast, and recovers", async () => {
    for (let failure = 0; failure < 5; failure += 1) {
      await expect(query()).rejects.toMatchObject({ code: "P1001" });
    }

    const rejected = await query().catch((error: unknown) => error);
    expect(rejected).toMatchObject({
      code: "DB_CIRCUIT_OPEN",
      statusCode: 503,
    });

    const res = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn().mockReturnThis(),
      setHeader: vi.fn(),
      set: vi.fn(),
    };
    errorHandler(
      rejected as Error,
      {} as Request,
      res as unknown as Response,
      vi.fn(),
    );
    expect(res.status).toHaveBeenCalledWith(503);

    // A signed-in user must be told the service is down, not signed out.
    const next = vi.fn();
    await authenticate(
      { cookies: { accessToken: "token" } } as unknown as Request,
      {} as Response,
      next,
    );
    expect(next).toHaveBeenCalledWith(
      expect.objectContaining({ code: "DB_CIRCUIT_OPEN" }),
    );

    // A failed probe after the cool-down opens the breaker again.
    await wait(250);
    await expect(query()).rejects.toMatchObject({ code: "P1001" });
    await expect(query()).rejects.toMatchObject({ code: "DB_CIRCUIT_OPEN" });

    // The database "comes back": two successful probes close the breaker.
    await wait(250);
    Object.assign(db.user, { findMany: async () => [] });
    await expect(query()).resolves.toEqual([]);
    await expect(query()).resolves.toEqual([]);
    await expect(Promise.all([query(), query()])).resolves.toEqual([[], []]);
  }, 30_000);
});
