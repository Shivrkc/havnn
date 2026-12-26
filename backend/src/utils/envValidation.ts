import { encryptToken, decryptToken } from "./crypto";
import { validateJwtSecret } from "./jwt";

export interface EnvironmentValidationResult {
  valid: boolean;
  errors: string[];
}

export type TrustProxyValue = boolean | number | string;

const ALLOWED_TRUST_PROXY_PRESETS = new Set(["loopback", "linklocal", "uniquelocal"]);

/**
 * Resolves TRUST_PROXY into a safe Express `trust proxy` setting.
 * Defaults to `false` when unset/disabled and maps `true`/`1` to 1 hop (e.g. Render proxy).
 */
export function resolveTrustProxySetting(raw?: string): {
  valid: boolean;
  value: TrustProxyValue;
  error?: string;
} {
  const trimmed = raw?.trim();
  if (!trimmed || trimmed.toLowerCase() === "false" || trimmed === "0") {
    return { valid: true, value: false };
  }

  if (trimmed.toLowerCase() === "true" || trimmed === "1") {
    return { valid: true, value: 1 };
  }

  if (/^\d+$/.test(trimmed)) {
    const hops = Number(trimmed);
    if (hops >= 1 && hops <= 10) {
      return { valid: true, value: hops };
    }
    return {
      valid: false,
      value: false,
      error: "TRUST_PROXY hop count must be an integer between 1 and 10.",
    };
  }

  const preset = trimmed.toLowerCase();
  if (ALLOWED_TRUST_PROXY_PRESETS.has(preset)) {
    return { valid: true, value: preset };
  }

  return {
    valid: false,
    value: false,
    error:
      "TRUST_PROXY must be false, 0, true, an integer (1-10), or one of: loopback, linklocal, uniquelocal.",
  };
}

/**
 * Validates required environment configuration for the API server in production.
 * Preserves local development and test workflows outside NODE_ENV=production.
 * Never logs or includes secret values in error messages.
 */
export function validateApiEnvironment(
  env: NodeJS.ProcessEnv = process.env
): EnvironmentValidationResult {
  if (env.NODE_ENV !== "production") {
    return { valid: true, errors: [] };
  }

  const errors: string[] = [];

  const databaseUrl = env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    errors.push("DATABASE_URL is missing or empty.");
  } else {
    try {
      const parsed = new URL(databaseUrl);
      if (parsed.protocol !== "postgresql:" && parsed.protocol !== "postgres:") {
        errors.push("DATABASE_URL must use a postgresql:// or postgres:// protocol.");
      }
    } catch {
      errors.push("DATABASE_URL is not a valid URL.");
    }
  }

  const encryptionKey = env.ENCRYPTION_KEY;
  if (!encryptionKey || !encryptionKey.trim()) {
    errors.push("ENCRYPTION_KEY is missing or empty.");
  } else {
    const isHex64 = /^[0-9a-fA-F]{64}$/.test(encryptionKey);
    const isUtf832 = Buffer.byteLength(encryptionKey, "utf8") === 32;
    if (!isHex64 && !isUtf832) {
      errors.push("ENCRYPTION_KEY must be a 64-character hex key or a 32-byte UTF-8 key.");
    } else if (env === process.env) {
      try {
        const encrypted = encryptToken("havn-api-preflight");
        if (decryptToken(encrypted) !== "havn-api-preflight") {
          errors.push("ENCRYPTION_KEY failed cipher round-trip verification.");
        }
      } catch {
        errors.push("ENCRYPTION_KEY failed cipher initialization.");
      }
    }
  }

  try {
    validateJwtSecret(env.JWT_SECRET, "production");
  } catch (err: any) {
    errors.push(err?.message || "JWT_SECRET is invalid.");
  }

  const frontendUrl = env.FRONTEND_URL?.trim();
  if (!frontendUrl) {
    errors.push("FRONTEND_URL is missing or empty.");
  } else {
    try {
      const parsed = new URL(frontendUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        errors.push("FRONTEND_URL must use http:// or https://.");
      }
    } catch {
      errors.push("FRONTEND_URL is not a valid URL.");
    }
  }

  const trustProxy = resolveTrustProxySetting(env.TRUST_PROXY);
  if (!trustProxy.valid && trustProxy.error) {
    errors.push(trustProxy.error);
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}
