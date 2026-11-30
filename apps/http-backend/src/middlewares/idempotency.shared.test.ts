import EventEmitter from "node:events";
import { NextFunction, Request, Response } from "express";
import { describe, expect, it, vi } from "vitest";

import { ApiError } from "../utils/ApiError";
import { createIdempotencyMiddleware } from "./idempotency.middleware";
import { SharedStore } from "./idempotency.store";

vi.mock("@repo/redis-sync", () => ({ sharedRedisClient: {} }));

/** Behaves like Redis: values are strings and NX only sets a missing key. */
function createSharedStore(): SharedStore & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    setIfAbsent: async (key, value) => {
      if (values.has(key)) return false;
      values.set(key, value);
      return true;
    },
    get: async (key) => values.get(key) ?? null,
    set: async (key, value) => void values.set(key, value),
    delete: async (key) => void values.delete(key),
  };
}

function request(userId: string | undefined, body: unknown = { name: "a" }) {
  return {
    method: "POST",
    path: "/rooms",
    userId,
    body,
    headers: {},
    socket: {},
    header: () => "key-1",
  } as unknown as Request;
}

function response() {
  return Object.assign(new EventEmitter(), {
    statusCode: 200,
    status: vi.fn(function (this: { statusCode: number }, code: number) {
      this.statusCode = code;
      return this;
    }),
    set: vi.fn(),
    json: vi.fn(),
    send: vi.fn(),
    end: vi.fn(),
    getHeaders: () => ({}),
  }) as unknown as Response & EventEmitter;
}

function handler(res: Response & EventEmitter, status = 201): NextFunction {
  return vi.fn(() => {
    res.statusCode = status;
    res.json({ id: 1 });
    res.emit("finish");
  });
}

describe("idempotency across instances", () => {
  it("replays a response produced by another instance", async () => {
    const store = createSharedStore();
    const first = createIdempotencyMiddleware(store);
    const second = createIdempotencyMiddleware(store);
    const res1 = response();
    await first(request("u1"), res1, handler(res1));

    const res2 = response();
    const next = vi.fn();
    await second(request("u1"), res2, next);

    expect(next).not.toHaveBeenCalled();
    expect(res2.status).toHaveBeenCalledWith(201);
    expect(res2.json).toHaveBeenCalledWith({ id: 1 });
  });

  it("rejects the same key with a different body on another instance", async () => {
    const store = createSharedStore();
    const res1 = response();
    await createIdempotencyMiddleware(store)(
      request("u1"),
      res1,
      handler(res1),
    );

    await expect(
      createIdempotencyMiddleware(store)(
        request("u1", { name: "b" }),
        response(),
        vi.fn(),
      ),
    ).rejects.toThrow(ApiError);
  });

  it("waits for a request still running on another instance", async () => {
    const store = createSharedStore();
    const res1 = response();
    await createIdempotencyMiddleware(store)(request("u1"), res1, vi.fn());

    const res2 = response();
    const next = vi.fn();
    const duplicate = createIdempotencyMiddleware(store)(
      request("u1"),
      res2,
      next,
    );
    res1.statusCode = 201;
    res1.json({ id: 1 });
    res1.emit("finish");
    await duplicate;

    expect(next).not.toHaveBeenCalled();
    expect(res2.status).toHaveBeenCalledWith(201);
  });

  it("lets another instance retry after a server error", async () => {
    const store = createSharedStore();
    const res1 = response();
    await createIdempotencyMiddleware(store)(
      request("u1"),
      res1,
      handler(res1, 500),
    );

    const next = vi.fn();
    await createIdempotencyMiddleware(store)(request("u1"), response(), next);

    expect(next).toHaveBeenCalled();
  });

  it("keeps unauthenticated requests out of the shared store", async () => {
    const store = createSharedStore();
    const res = response();
    await createIdempotencyMiddleware(store)(
      request(undefined),
      res,
      handler(res),
    );

    expect(store.values.size).toBe(0);
  });

  it("still handles the request when the shared store is down", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const down = async () => {
      throw new Error("ECONNREFUSED");
    };
    const middleware = createIdempotencyMiddleware({
      setIfAbsent: down,
      get: down,
      set: down,
      delete: down,
    });
    const res = response();
    const next = handler(res);

    await middleware(request("u1"), res, next);

    expect(next).toHaveBeenCalled();
  });
});
