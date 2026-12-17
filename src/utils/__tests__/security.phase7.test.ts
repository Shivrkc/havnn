import assert from "assert";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { shouldHandleUnauthorizedRedirect } from "../../services/api";

console.log("Starting Phase 7.3.2 Frontend Security & CSP Tests...");

// 1. Global 401 redirect guard tests
assert.strictEqual(
  shouldHandleUnauthorizedRedirect("/auth/login", "/login"),
  false,
  "Public login endpoint must not trigger redirect"
);
assert.strictEqual(
  shouldHandleUnauthorizedRedirect("/auth/register", "/signup"),
  false,
  "Public register endpoint must not trigger redirect"
);
assert.strictEqual(
  shouldHandleUnauthorizedRedirect("/auth/oauth/exchange", "/oauth/callback"),
  false,
  "OAuth exchange endpoint must not trigger redirect"
);
assert.strictEqual(
  shouldHandleUnauthorizedRedirect("/auth/me", "/login"),
  false,
  "Already on /login must not loop redirect"
);
assert.strictEqual(
  shouldHandleUnauthorizedRedirect("/auth/me", "/oauth/callback"),
  false,
  "On /oauth/callback must preserve callback error handling"
);
assert.strictEqual(
  shouldHandleUnauthorizedRedirect("/projects", "/dashboard"),
  true,
  "Active dashboard session 401 must clear tokens and redirect"
);
assert.strictEqual(
  shouldHandleUnauthorizedRedirect("/auth/me", "/dashboard"),
  true,
  "Active /auth/me 401 on dashboard must trigger redirect"
);
console.log("   ✓ Global 401 redirect exclusion & loop-prevention checks passed");

// 2. Vercel CSP & security headers verification
const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const vercelConfig = JSON.parse(
  fs.readFileSync(path.join(rootDir, "vercel.json"), "utf8")
);
const headerRule = vercelConfig.headers?.[0];
assert.ok(headerRule, "vercel.json must define headers");
const headerMap = new Map<string, string>(
  headerRule.headers.map((h: { key: string; value: string }) => [h.key, h.value])
);

assert.strictEqual(headerMap.get("X-Content-Type-Options"), "nosniff");
assert.strictEqual(headerMap.get("X-Frame-Options"), "DENY");
assert.strictEqual(
  headerMap.get("Referrer-Policy"),
  "strict-origin-when-cross-origin"
);
assert.ok(headerMap.has("Permissions-Policy"));

const csp = headerMap.get("Content-Security-Policy") || "";
assert.ok(csp.includes("default-src 'self'"), "CSP must set default-src 'self'");
assert.ok(csp.includes("script-src 'self';"), "CSP must restrict script-src to 'self'");
assert.ok(!csp.includes("unsafe-eval"), "CSP must not allow unsafe-eval");
assert.ok(
  !csp.match(/script-src[^;]*unsafe-inline/),
  "CSP script-src must not allow unsafe-inline"
);
assert.ok(csp.includes("frame-ancestors 'none'"), "CSP must block framing");
assert.ok(csp.includes("base-uri 'self'"), "CSP must restrict base-uri");
assert.ok(csp.includes("object-src 'none'"), "CSP must block object-src");
assert.ok(
  !csp.match(/img-src[^;]*\shttps:(?:\s|;|$)/),
  "CSP img-src must not use broad https: wildcard"
);
console.log("   ✓ Vercel CSP & security headers verified");

// 3. Externalized theme-init.js & zero inline script in index.html
const indexHtml = fs.readFileSync(path.join(rootDir, "index.html"), "utf8");
assert.ok(
  indexHtml.includes('<script src="/theme-init.js"></script>'),
  "index.html must load external /theme-init.js"
);
assert.ok(
  !indexHtml.match(/<script(?![^>]*\bsrc=)[^>]*>/i),
  "index.html must not contain inline <script> blocks"
);
assert.ok(
  fs.existsSync(path.join(rootDir, "public", "theme-init.js")),
  "public/theme-init.js must exist"
);
console.log("   ✓ Externalized theme-init.js & inline-script removal verified");

console.log("\nALL PHASE 7.3.2 FRONTEND SECURITY TESTS PASSED!");
