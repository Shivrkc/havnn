/*jwt.ts*/
import jwt from "jsonwebtoken";

export interface JwtPayload {
  id: string;
  email: string;
  tokenVersion: number;
}

const MIN_PRODUCTION_JWT_SECRET_BYTES = 32;

const KNOWN_WEAK_OR_PLACEHOLDER_SECRETS = new Set([
  "secret",
  "jwt_secret",
  "jwt-secret",
  "changeme",
  "change-me",
  "change_me",
  "replace-me",
  "replace_me",
  "placeholder",
  "default",
  "development",
  "dev-secret",
  "test-secret",
  "your-secret-key",
  "your_secret_key",
  "your-jwt-secret",
  "your_jwt_secret",
  "supersecretkey",
  "havn-isolated-test-jwt-secret-not-for-production",
]);

/**
 * Validates JWT_SECRET presence and (in production) cryptographic byte length (>= 32 UTF-8 bytes)
 * and rejects known weak/placeholder/development secrets without exposing the secret value.
 */
export function validateJwtSecret(
  secret: string | undefined,
  nodeEnv: string | undefined = process.env.NODE_ENV
): string {
  if (!secret || secret.trim().length === 0) {
    throw new Error("FATAL: JWT_SECRET environment variable is not defined or is empty.");
  }

  if (nodeEnv === "production") {
    const trimmedLower = secret.trim().toLowerCase();
    const byteLength = Buffer.byteLength(secret, "utf8");
    const isRepeatedSingleChar = /^(.)\1+$/.test(secret);
    const containsPlaceholderPattern =
      /your[-_]|change[-_]?me|replace[-_]?me|<[^>]+>|example|placeholder/i.test(secret);

    if (
      byteLength < MIN_PRODUCTION_JWT_SECRET_BYTES ||
      KNOWN_WEAK_OR_PLACEHOLDER_SECRETS.has(trimmedLower) ||
      isRepeatedSingleChar ||
      containsPlaceholderPattern
    ) {
      throw new Error(
        "FATAL: JWT_SECRET must be at least 32 UTF-8 bytes and must not use a weak, development, or placeholder value in production."
      );
    }
  }

  return secret;
}

function getJwtSecret(): string {
  return validateJwtSecret(process.env.JWT_SECRET, process.env.NODE_ENV);
}

export const generateToken = (
  payload: JwtPayload,
  expiresIn: string = "7d"
): string => {
  return jwt.sign(payload, getJwtSecret(), {
    expiresIn,
  } as any);
};

export const verifyToken = (token: string): JwtPayload => {
  return jwt.verify(
    token,
    getJwtSecret()
  ) as JwtPayload;
};