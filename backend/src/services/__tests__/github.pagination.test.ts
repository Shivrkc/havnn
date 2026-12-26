import "../../utils/setupTestEnv";
import assert from "assert";
import crypto from "crypto";
import axios from "axios";
import prisma from "../../lib/prisma";
import { verifyTestDatabaseIdentity } from "../../utils/testDbGuard";
import {
  getGithubRepositories,
  getGithubBranches,
  handleCallback,
  GITHUB_HTTP_TIMEOUT_MS,
} from "../github.service";
import { encryptToken } from "../../utils/crypto";

async function runTest() {
  console.log("Starting GitHub Repository Listing Pagination Regression Test...\n");

  const runId = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  const originalGet = axios.get;
  const originalPost = axios.post;
  const originalClientId = process.env.GITHUB_CONNECT_CLIENT_ID;
  const originalClientSecret = process.env.GITHUB_CONNECT_CLIENT_SECRET;
  let testUser: any;

  try {
    await verifyTestDatabaseIdentity(prisma);

    testUser = await prisma.user.create({
      data: {
        name: "Pagination Test User",
        email: `gh-pagination-${runId}@example.com`,
      },
    });

    await prisma.githubAccount.create({
      data: {
        userId: testUser.id,
        githubUserId: `gh-user-${runId}`,
        githubUsername: `paginationuser-${runId}`,
        accessToken: encryptToken("ghp_fakeToken1234567890abcdef"),
        scope: "repo",
      },
    });
    // -------------------------------------------------------------------------
    // TEST 1: <= 100 repositories returns single page without extra requests
    // -------------------------------------------------------------------------
    console.log("1. Testing <=100 repositories (single page)...");
    const requestedUrls: Array<{ url: string; params: any }> = [];

    const mockReposPage1 = Array.from({ length: 45 }, (_, i) => ({
      id: 1000 + i,
      name: `repo-${i + 1}`,
      full_name: `paginationuser/repo-${i + 1}`,
      owner: { login: "paginationuser" },
      html_url: `https://github.com/paginationuser/repo-${i + 1}`,
      clone_url: `https://github.com/paginationuser/repo-${i + 1}.git`,
      default_branch: "main",
      private: false,
      description: `Test repo ${i + 1}`,
    }));

    (axios as any).get = async (url: string, config: any) => {
      requestedUrls.push({ url, params: config?.params });
      return {
        data: mockReposPage1,
        headers: {}, // No Link header when results fit on single page
      };
    };

    const reposSinglePage = await getGithubRepositories(testUser.id);

    assert.strictEqual(requestedUrls.length, 1, "Must make exactly 1 request for <= 100 repositories");
    assert.strictEqual(requestedUrls[0].params?.page, 1);
    assert.strictEqual(requestedUrls[0].params?.per_page, 100);
    assert.strictEqual(reposSinglePage.length, 45, "Must return all 45 repositories");
    assert.strictEqual(reposSinglePage[0].fullName, "paginationuser/repo-1");
    assert.strictEqual(reposSinglePage[44].fullName, "paginationuser/repo-45");
    console.log("   ✓ Single-page fetching verified: 1 request, 45 repos returned\n");

    // -------------------------------------------------------------------------
    // TEST 2: > 100 repositories follows GitHub pagination to fetch page 2
    // -------------------------------------------------------------------------
    console.log("2. Testing >100 repositories (multi-page pagination via Link header)...");
    requestedUrls.length = 0;

    const page1Repos = Array.from({ length: 100 }, (_, i) => ({
      id: 2000 + i,
      name: `repo-${i + 1}`,
      full_name: `paginationuser/repo-${i + 1}`,
      owner: { login: "paginationuser" },
      html_url: `https://github.com/paginationuser/repo-${i + 1}`,
      clone_url: `https://github.com/paginationuser/repo-${i + 1}.git`,
      default_branch: "main",
      private: i % 2 === 0,
      description: `Page 1 repo ${i + 1}`,
    }));

    const page2Repos = Array.from({ length: 35 }, (_, i) => ({
      id: 3000 + i,
      name: `repo-${100 + i + 1}`,
      full_name: `paginationuser/repo-${100 + i + 1}`,
      owner: { login: "paginationuser" },
      html_url: `https://github.com/paginationuser/repo-${100 + i + 1}`,
      clone_url: `https://github.com/paginationuser/repo-${100 + i + 1}.git`,
      default_branch: "main",
      private: false,
      description: `Page 2 repo ${100 + i + 1}`,
    }));

    (axios as any).get = async (url: string, config: any) => {
      requestedUrls.push({ url, params: config?.params });
      const page = config?.params?.page || 1;

      if (page === 1) {
        return {
          data: page1Repos,
          headers: {
            link: '<https://api.github.com/user/repos?page=2&per_page=100>; rel="next", <https://api.github.com/user/repos?page=2&per_page=100>; rel="last"',
          },
        };
      } else if (page === 2) {
        return {
          data: page2Repos,
          headers: {
            link: '<https://api.github.com/user/repos?page=1&per_page=100>; rel="prev", <https://api.github.com/user/repos?page=1&per_page=100>; rel="first"',
          },
        };
      }
      return { data: [], headers: {} };
    };

    const reposMultiPage = await getGithubRepositories(testUser.id);

    assert.strictEqual(requestedUrls.length, 2, "Must make exactly 2 requests to fetch all 135 repositories");
    assert.strictEqual(requestedUrls[0].params?.page, 1);
    assert.strictEqual(requestedUrls[1].params?.page, 2);
    assert.strictEqual(reposMultiPage.length, 135, "Must return combined 135 repositories");
    assert.strictEqual(reposMultiPage[0].fullName, "paginationuser/repo-1");
    assert.strictEqual(reposMultiPage[99].fullName, "paginationuser/repo-100");
    // Verify page 2 repositories are present
    assert.strictEqual(reposMultiPage[100].fullName, "paginationuser/repo-101");
    assert.strictEqual(reposMultiPage[134].fullName, "paginationuser/repo-135");
    console.log("   ✓ Multi-page pagination verified: 2 requests, 135 repos returned with page 2 included\n");

    // -------------------------------------------------------------------------
    // TEST 3: Explicit page parameter fetches only that specific page
    // -------------------------------------------------------------------------
    console.log("3. Testing explicit page parameter (options.page = 2)...");
    requestedUrls.length = 0;

    const pageOnlyRepos = await getGithubRepositories(testUser.id, { page: 2, perPage: 100 });

    assert.strictEqual(requestedUrls.length, 1, "Must make only 1 request when explicit page is given");
    assert.strictEqual(requestedUrls[0].params?.page, 2);
    assert.strictEqual(pageOnlyRepos.length, 35, "Must return only page 2's 35 repositories");
    assert.strictEqual(pageOnlyRepos[0].fullName, "paginationuser/repo-101");
    console.log("   ✓ Explicit page parameter verified: fetched only requested page\n");

    // -------------------------------------------------------------------------
    // TEST 4: maxPages boundary limit is respected
    // -------------------------------------------------------------------------
    console.log("4. Testing maxPages boundary enforcement...");
    requestedUrls.length = 0;

    (axios as any).get = async (url: string, config: any) => {
      requestedUrls.push({ url, params: config?.params });
      const page = config?.params?.page || 1;
      return {
        data: Array.from({ length: 100 }, (_, i) => ({
          id: page * 1000 + i,
          name: `repo-${page}-${i}`,
          full_name: `paginationuser/repo-${page}-${i}`,
        })),
        headers: {
          link: `<https://api.github.com/user/repos?page=${page + 1}&per_page=100>; rel="next"`,
        },
      };
    };

    const cappedRepos = await getGithubRepositories(testUser.id, { maxPages: 3 });
    assert.strictEqual(requestedUrls.length, 3, "Must not exceed maxPages requests");
    assert.strictEqual(cappedRepos.length, 300, "Must return exactly 300 repos for maxPages=3");
    console.log("   ✓ maxPages limit verified: stopped at page 3\n");

    // -------------------------------------------------------------------------
    // TEST 5: Timeout configuration & timeout error propagation across all 5 requests
    // -------------------------------------------------------------------------
    console.log("5. Testing GitHub Axios timeout configuration and error handling...");
    const observedTimeouts: Array<{ op: string; timeout: unknown }> = [];

    (axios as any).get = async (url: string, config: any) => {
      observedTimeouts.push({ op: `GET:${url}`, timeout: config?.timeout });
      if (url.includes("/branches")) {
        return { data: [{ name: "main", protected: true }] };
      }
      if (url === "https://api.github.com/user") {
        return { data: { id: 999888, login: `callbackuser-${runId}` } };
      }
      return { data: [], headers: {} };
    };
    (axios as any).post = async (url: string, _body: any, config: any) => {
      observedTimeouts.push({ op: `POST:${url}`, timeout: config?.timeout });
      return { data: { access_token: "gho_test_token", scope: "repo" } };
    };

    await getGithubRepositories(testUser.id, { page: 1 });
    await getGithubRepositories(testUser.id);
    await getGithubBranches(testUser.id, "paginationuser", "repo-1");

    const rawState = crypto.randomBytes(16).toString("hex");
    const stateHash = crypto.createHash("sha256").update(rawState).digest("hex");
    await prisma.githubOauthState.create({
      data: {
        userId: testUser.id,
        stateHash,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    process.env.GITHUB_CONNECT_CLIENT_ID = "test-client-id";
    process.env.GITHUB_CONNECT_CLIENT_SECRET = "test-client-secret";
    await handleCallback("test-code", rawState);

    assert.strictEqual(observedTimeouts.length, 5, "Expected 5 GitHub Axios calls across repo/branch/callback");
    for (const entry of observedTimeouts) {
      assert.strictEqual(
        entry.timeout,
        GITHUB_HTTP_TIMEOUT_MS,
        `Missing/incorrect timeout on ${entry.op}`
      );
    }

    (axios as any).get = async () => {
      const err: any = new Error(`timeout of ${GITHUB_HTTP_TIMEOUT_MS}ms exceeded`);
      err.code = "ECONNABORTED";
      throw err;
    };
    await assert.rejects(
      () => getGithubBranches(testUser.id, "paginationuser", "repo-1"),
      (err: any) => err?.code === "ECONNABORTED"
    );
    console.log("   ✓ All 5 GitHub Axios requests enforce 10s timeout and propagate timeout errors\n");

    console.log("==================================================================");
    console.log("  ALL GITHUB PAGINATION REGRESSION TESTS PASSED SUCCESSFULLY!     ");
    console.log("==================================================================");
  } finally {
    axios.get = originalGet;
    axios.post = originalPost;
    if (originalClientId === undefined) delete process.env.GITHUB_CONNECT_CLIENT_ID;
    else process.env.GITHUB_CONNECT_CLIENT_ID = originalClientId;
    if (originalClientSecret === undefined) delete process.env.GITHUB_CONNECT_CLIENT_SECRET;
    else process.env.GITHUB_CONNECT_CLIENT_SECRET = originalClientSecret;
    try {
      if (testUser?.id) {
        await prisma.githubOauthState.deleteMany({ where: { userId: testUser.id } });
        await prisma.githubAccount.deleteMany({ where: { userId: testUser.id } });
        await prisma.user.deleteMany({ where: { id: testUser.id } });
      }
    } catch {}
    await prisma.$disconnect().catch(() => {});
  }
}

runTest().catch((err) => {
  console.error("❌ Test failed:", err);
  process.exit(1);
});
