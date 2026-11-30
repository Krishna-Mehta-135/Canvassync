/**
 * File intent:
 * Provide request-level idempotency for mutation endpoints (`POST/PUT/PATCH/DELETE`)
 * using an `Idempotency-Key` header.
 *
 * Core behavior:
 * - same key + same request body => replay the original response
 * - same key + different body => 409 conflict
 * - concurrent duplicate requests => wait for first completion, then replay
 * - only non-5xx responses are cached and replayed
 * - for signed-in users the entry is also shared through Redis, so other API
 *   instances see it. Unauthenticated (auth) requests stay in process memory
 *   so that credentials and session cookies are never written to Redis.
 */
import crypto from "node:crypto";
import { NextFunction, Request, RequestHandler, Response } from "express";
import { ApiError } from "../utils/ApiError";
import { redisStore, SharedStore } from "./idempotency.store";

type CachedResponse = {
  statusCode: number;
  headers: Record<string, string | string[]>;
  body: unknown;
  bodyKind: "json" | "send" | "end";
  fingerprint: string;
  expiresAt: number;
};

type PendingEntry = {
  fingerprint: string;
  promise: Promise<CachedResponse>;
  resolve: (response: CachedResponse) => void;
  reject: (error: unknown) => void;
};

type IdempotencyState = {
  pending?: PendingEntry;
  cached?: CachedResponse;
};

const IDEMPOTENCY_WINDOW_MS = Number(
  process.env.IDEMPOTENCY_WINDOW_MS ?? "600000",
);
const IDEMPOTENCY_MAX_ENTRIES = Number(
  process.env.IDEMPOTENCY_MAX_ENTRIES ?? "2000",
);

// Limit on how long an unfinished claim blocks other instances.
const SHARED_PENDING_MS = 60_000;
const SHARED_WAIT_MS = 10_000;
const SHARED_POLL_MS = 100;

type SharedEntry = {
  fingerprint: string;
  response?: Omit<CachedResponse, "body"> & { body: unknown; base64?: boolean };
};

const CONFLICT = "Idempotency key already used with a different request body";

function encodeEntry(response: CachedResponse) {
  const base64 = Buffer.isBuffer(response.body);
  const body = base64
    ? (response.body as Buffer).toString("base64")
    : response.body;
  const entry: SharedEntry = {
    fingerprint: response.fingerprint,
    response: { ...response, body, base64 },
  };
  return JSON.stringify(entry);
}

function decodeResponse(
  stored: NonNullable<SharedEntry["response"]>,
): CachedResponse {
  const { base64, ...response } = stored;
  return base64
    ? { ...response, body: Buffer.from(response.body as string, "base64") }
    : response;
}

function warnShared(error: unknown) {
  console.warn("[idempotency] shared store unavailable", {
    error: error instanceof Error ? error.message : error,
  });
}

/**
 * Claims the key for this instance. Returns the other instance's response if
 * it already has one, or null when this request should run.
 */
async function claimShared(
  store: SharedStore,
  key: string,
  fingerprint: string,
): Promise<CachedResponse | null> {
  const deadline = Date.now() + SHARED_WAIT_MS;

  while (true) {
    let raw: string | null;
    try {
      const claimed = await store.setIfAbsent(
        key,
        JSON.stringify({ fingerprint }),
        SHARED_PENDING_MS,
      );
      if (claimed) return null;
      raw = await store.get(key);
    } catch (error) {
      warnShared(error);
      return null;
    }

    if (raw) {
      const entry = JSON.parse(raw) as SharedEntry;
      if (entry.fingerprint !== fingerprint) throw new ApiError(409, CONFLICT);
      if (entry.response) return decodeResponse(entry.response);
    }

    if (Date.now() >= deadline) {
      throw new ApiError(409, "A request with this key is still in progress");
    }
    await new Promise((resolve) => setTimeout(resolve, SHARED_POLL_MS));
  }
}

/**
 * Deterministic JSON stringify so semantically equivalent payloads always hash
 * to the same fingerprint regardless of object key order.
 */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }

  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }

  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(obj[key])}`).join(",")}}`;
}

/**
 * Request-body fingerprint used to detect key reuse with different payloads.
 */
function hashRequestBody(body: unknown) {
  return crypto
    .createHash("sha256")
    .update(stableStringify(body ?? null))
    .digest("hex");
}

/**
 * Builds actor scope for idempotency keys.
 *
 * Authenticated scope is preferred (`user:<id>`). IP fallback is used for
 * unauthenticated endpoints like signup/forgot-password.
 */
function getActorScope(req: Request) {
  if (typeof req.userId === "string" && req.userId.length > 0) {
    return `user:${req.userId}`;
  }

  const forwardedFor = req.headers["x-forwarded-for"];
  if (typeof forwardedFor === "string" && forwardedFor.length > 0) {
    const firstForwardedFor = forwardedFor.split(",")[0];
    if (firstForwardedFor) {
      return `ip:${firstForwardedFor.trim()}`;
    }
  }

  if (Array.isArray(forwardedFor) && forwardedFor.length > 0) {
    const firstForwardedFor = forwardedFor[0];
    if (firstForwardedFor) {
      return `ip:${firstForwardedFor.trim()}`;
    }
  }

  return `ip:${req.ip || req.socket.remoteAddress || "unknown"}`;
}

/**
 * Removes expired cache entries and bounds map size to avoid unbounded memory.
 */
function pruneExpiredEntries(
  idempotencyStore: Map<string, IdempotencyState>,
  now: number,
) {
  for (const [key, state] of idempotencyStore.entries()) {
    if (state.cached && state.cached.expiresAt <= now) {
      idempotencyStore.delete(key);
      continue;
    }

    if (!state.cached && !state.pending) {
      idempotencyStore.delete(key);
    }
  }

  if (idempotencyStore.size <= IDEMPOTENCY_MAX_ENTRIES) {
    return;
  }

  const entries = Array.from(idempotencyStore.entries());
  entries.sort((left, right) => {
    const leftExpiry = left[1].cached?.expiresAt ?? Number.POSITIVE_INFINITY;
    const rightExpiry = right[1].cached?.expiresAt ?? Number.POSITIVE_INFINITY;
    return leftExpiry - rightExpiry;
  });

  for (const [key] of entries) {
    if (idempotencyStore.size <= IDEMPOTENCY_MAX_ENTRIES) {
      break;
    }

    idempotencyStore.delete(key);
  }
}

/**
 * Removes headers that should not be replayed verbatim.
 *
 * `content-length` and transfer headers are recalculated by Express.
 */
function sanitizeHeaders(headers: Record<string, unknown>) {
  const sanitized: Record<string, string | string[]> = {};
  const excludedHeaders = new Set([
    "content-length",
    "transfer-encoding",
    "connection",
    "date",
  ]);

  for (const [key, value] of Object.entries(headers)) {
    if (excludedHeaders.has(key.toLowerCase())) {
      continue;
    }

    if (typeof value === "string" || Array.isArray(value)) {
      sanitized[key] = value;
    }
  }

  return sanitized;
}

/**
 * Only replay responses that are safe to cache.
 *
 * 5xx responses are treated as transient server failures and are not cached.
 */
function isReplayableStatus(statusCode: number) {
  return statusCode < 500;
}

/**
 * Writes previously cached response to the current request.
 */
function replayCachedResponse(res: Response, cached: CachedResponse) {
  res.status(cached.statusCode);
  res.set(cached.headers);

  if (cached.bodyKind === "json") {
    return res.json(cached.body);
  }

  if (cached.bodyKind === "end") {
    return res.end(cached.body);
  }

  return res.send(cached.body);
}

const handleRequest = async (
  idempotencyStore: Map<string, IdempotencyState>,
  sharedStore: SharedStore,
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  // Idempotency is relevant only for mutating methods.
  if (
    req.method !== "POST" &&
    req.method !== "PUT" &&
    req.method !== "PATCH" &&
    req.method !== "DELETE"
  ) {
    return next();
  }

  const headerValue = req.header("Idempotency-Key");
  const idempotencyKey =
    typeof headerValue === "string" ? headerValue.trim() : "";
  // No idempotency key means pass-through behavior.
  if (!idempotencyKey) {
    return next();
  }

  const fingerprint = hashRequestBody(req.body);
  const storeKey = `${req.method}:${req.baseUrl || ""}:${req.path}:${getActorScope(req)}:${idempotencyKey}`;
  const now = Date.now();
  pruneExpiredEntries(idempotencyStore, now);

  const existingState = idempotencyStore.get(storeKey);
  if (existingState?.cached) {
    // Same key but different payload is a protocol misuse.
    if (existingState.cached.fingerprint !== fingerprint) {
      throw new ApiError(
        409,
        "Idempotency key already used with a different request body",
      );
    }

    return replayCachedResponse(res, existingState.cached);
  }

  if (existingState?.pending) {
    // If the first in-flight request used a different payload, reject.
    if (existingState.pending.fingerprint !== fingerprint) {
      throw new ApiError(
        409,
        "Idempotency key already used with a different request body",
      );
    }

    // Wait for the first request to finish and replay its response.
    const cached = await existingState.pending.promise;
    return replayCachedResponse(res, cached);
  }

  let resolvePending!: (response: CachedResponse) => void;
  let rejectPending!: (error: unknown) => void;
  const pendingPromise = new Promise<CachedResponse>((resolve, reject) => {
    resolvePending = resolve;
    rejectPending = reject;
  });
  // Prevent unhandled promise rejections if no other request awaits this
  pendingPromise.catch(() => {});

  idempotencyStore.set(storeKey, {
    pending: {
      fingerprint,
      promise: pendingPromise,
      resolve: resolvePending,
      reject: rejectPending,
    },
  });

  const shared = req.userId ? sharedStore : null;
  if (shared) {
    let remote: CachedResponse | null;
    try {
      remote = await claimShared(shared, storeKey, fingerprint);
    } catch (error) {
      idempotencyStore.delete(storeKey);
      rejectPending(error);
      throw error;
    }

    if (remote) {
      idempotencyStore.set(storeKey, { cached: remote });
      resolvePending(remote);
      return replayCachedResponse(res, remote);
    }
  }

  const releaseShared = () => {
    shared?.delete(storeKey).catch(warnShared);
  };

  let capturedBody: unknown;
  let capturedBodyKind: CachedResponse["bodyKind"] = "send";
  let captured = false;

  const originalJson = res.json.bind(res) as unknown as (
    body: unknown,
  ) => unknown;
  const originalSend = res.send.bind(res) as unknown as (
    body?: unknown,
  ) => unknown;
  const originalEnd = res.end.bind(res) as unknown as (
    ...args: unknown[]
  ) => unknown;

  res.json = ((body: unknown) => {
    // Capture exactly what the handler wrote so replay is faithful.
    capturedBody = body;
    capturedBodyKind = "json";
    return originalJson(body);
  }) as Response["json"];

  res.send = ((body: unknown) => {
    capturedBody = body;
    capturedBodyKind = "send";
    return originalSend(body);
  }) as Response["send"];

  res.end = ((chunk?: unknown, encoding?: unknown, callback?: unknown) => {
    if (typeof chunk !== "function") {
      capturedBody = chunk;
      capturedBodyKind = "end";
    }

    return originalEnd(chunk, encoding, callback);
  }) as Response["end"];

  const finalize = () => {
    if (captured) {
      return;
    }

    captured = true;
    const statusCode = res.statusCode;

    if (!isReplayableStatus(statusCode)) {
      // Do not cache server-failure responses.
      idempotencyStore.delete(storeKey);
      releaseShared();
      rejectPending(
        new ApiError(statusCode, "Non-replayable idempotency response"),
      );
      return;
    }

    const cachedResponse: CachedResponse = {
      statusCode,
      headers: sanitizeHeaders(res.getHeaders()),
      body: capturedBody,
      bodyKind: capturedBodyKind,
      fingerprint,
      expiresAt: Date.now() + IDEMPOTENCY_WINDOW_MS,
    };

    idempotencyStore.set(storeKey, { cached: cachedResponse });
    shared
      ?.set(storeKey, encodeEntry(cachedResponse), IDEMPOTENCY_WINDOW_MS)
      .catch(warnShared);
    resolvePending(cachedResponse);
  };

  const failPending = (error: unknown) => {
    if (captured) {
      return;
    }

    // Ensure waiting duplicates are unblocked and key can be reused later.
    captured = true;
    idempotencyStore.delete(storeKey);
    releaseShared();
    rejectPending(error);
  };

  res.once("finish", finalize);
  res.once("close", () => {
    // If client disconnects before response flush, fail pending entry.
    if (!res.writableEnded) {
      failPending(
        new ApiError(499, "Request closed before a response could be cached"),
      );
    }
  });

  try {
    return next();
  } catch (error) {
    failPending(error);
    throw error;
  }
};

export function createIdempotencyMiddleware(
  sharedStore: SharedStore,
): RequestHandler {
  const localStore = new Map<string, IdempotencyState>();
  return async (req, res, next) => {
    await handleRequest(localStore, sharedStore, req, res, next);
  };
}

export const idempotencyMiddleware: RequestHandler =
  createIdempotencyMiddleware(redisStore);
