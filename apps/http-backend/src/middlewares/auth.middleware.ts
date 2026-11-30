import { NextFunction, Request, Response } from "express";
import { ApiError } from "../utils/ApiError";
import { verifyToken } from "../utils/token";
import { prismaClient } from "@repo/db/client";

declare module "express" {
  interface Request {
    userId?: string;
  }
}

export async function authenticate(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  let decoded: ReturnType<typeof verifyToken>;

  try {
    const accessToken = req.cookies?.accessToken;

    if (!accessToken) {
      throw new ApiError(401, "Access token missing");
    }

    decoded = verifyToken(accessToken);

    if (decoded.type !== "access") {
      throw new ApiError(401, "Invalid token type");
    }
  } catch (error) {
    if (error instanceof ApiError) {
      return next(error);
    }

    return next(new ApiError(401, "Unauthorized"));
  }

  try {
    // Verify token version hasn't been revoked
    const user = await prismaClient.user.findUnique({
      where: { id: decoded.userId },
      select: { tokenVersion: true },
    });

    if (!user || (user.tokenVersion ?? 0) !== decoded.tokenVersion) {
      return next(new ApiError(401, "Token has been revoked"));
    }
  } catch (error) {
    // A database failure is not an authentication failure.
    return next(error);
  }

  req.userId = decoded.userId;
  next();
}
