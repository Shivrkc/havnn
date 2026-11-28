import "../../utils/setupTestEnv";
import assert from "assert";
import { createProject, updateProject } from "../project.controller";
import { validateCreateProject, validateUpdateProject } from "../../middleware/validation.middleware";

async function runTest() {
  console.log("Starting Project Update Validation Regression Test...\n");

  let resStatus = 0;
  let resJson: any = null;

  const mockRes = {
    status(code: number) {
      resStatus = code;
      return this;
    },
    json(data: any) {
      resJson = data;
      return this;
    },
  } as any;

  // 1. Test empty string name
  console.log("1. Testing empty string name update...");
  resStatus = 0;
  resJson = null;
  await updateProject(
    {
      user: { id: "user-1", email: "test@example.com" },
      params: { id: "proj-1" },
      body: { name: "" },
    } as any,
    mockRes
  );
  assert.strictEqual(resStatus, 400);
  assert.strictEqual(resJson?.success, false);
  assert.strictEqual(resJson?.message, "Project name is required");
  console.log("   ✓ Empty string project name rejected with 400");

  // 2. Test whitespace-only name
  console.log("2. Testing whitespace-only name update...");
  resStatus = 0;
  resJson = null;
  await updateProject(
    {
      user: { id: "user-1", email: "test@example.com" },
      params: { id: "proj-1" },
      body: { name: "    " },
    } as any,
    mockRes
  );
  assert.strictEqual(resStatus, 400);
  assert.strictEqual(resJson?.success, false);
  assert.strictEqual(resJson?.message, "Project name is required");
  console.log("   ✓ Whitespace-only project name rejected with 400");

  // 3. Test non-string name
  console.log("3. Testing non-string name update...");
  resStatus = 0;
  resJson = null;
  await updateProject(
    {
      user: { id: "user-1", email: "test@example.com" },
      params: { id: "proj-1" },
      body: { name: 123 },
    } as any,
    mockRes
  );
  assert.strictEqual(resStatus, 400);
  assert.strictEqual(resJson?.success, false);
  assert.strictEqual(resJson?.message, "Project name is required");
  console.log("   ✓ Non-string project name rejected with 400");

  // 4. Test undefined name allows update and forwards undefined
  console.log("4. Testing undefined name preserves existing project name...");
  const servicePath = require.resolve("../../services/project.service");
  const controllerPath = require.resolve("../project.controller");
  const hadServiceCache = Object.prototype.hasOwnProperty.call(require.cache, servicePath);
  const hadControllerCache = Object.prototype.hasOwnProperty.call(require.cache, controllerPath);
  const originalServiceEntry = require.cache[servicePath];
  const originalControllerEntry = require.cache[controllerPath];

  const realProjectService = require(servicePath);
  let capturedUpdateData: any = null;
  const mockedProjectService = {
    ...realProjectService,
    updateUserProject: async (id: string, userId: string, data: any) => {
      capturedUpdateData = data;
      return { id, userId, ...data };
    },
  };

  try {
    (require.cache as Record<string, any>)[servicePath] = {
      ...(originalServiceEntry || {}),
      id: servicePath,
      filename: servicePath,
      loaded: true,
      exports: mockedProjectService,
    };
    delete require.cache[controllerPath];

    const { updateProject: mockedUpdateProject } = require("../project.controller");

    resStatus = 0;
    resJson = null;
    await mockedUpdateProject(
      {
        user: { id: "user-1", email: "test@example.com" },
        params: { id: "proj-1" },
        body: { description: "Updated description without renaming" },
      } as any,
      mockRes
    );
    assert.strictEqual(resStatus, 200);
    assert.strictEqual(resJson?.success, true);
    assert.strictEqual(capturedUpdateData.name, undefined);
    assert.strictEqual(capturedUpdateData.description, "Updated description without renaming");
    console.log("   ✓ Undefined project name is allowed and preserved");

    // 5. Test valid name is trimmed and forwarded to service
    console.log("5. Testing valid name trimming and update...");
    capturedUpdateData = null;
    resStatus = 0;
    resJson = null;
    await mockedUpdateProject(
      {
        user: { id: "user-1", email: "test@example.com" },
        params: { id: "proj-1" },
        body: { name: "   My Updated Project   " },
      } as any,
      mockRes
    );
    assert.strictEqual(resStatus, 200);
    assert.strictEqual(resJson?.success, true);
    assert.strictEqual(capturedUpdateData.name, "My Updated Project");
    console.log("   ✓ Valid project name is properly trimmed and accepted");

    // 6. Test Project.status mass assignment prevention (validation + controller)
    console.log("6. Testing Project.status mass-assignment prevention...");
    let nextCalled = false;
    const createReq: any = {
      user: { id: "user-1", email: "test@example.com" },
      body: { name: "Safe Project", status: "deleting" },
    };
    validateCreateProject(createReq, mockRes, () => {
      nextCalled = true;
    });
    assert.strictEqual(nextCalled, true);
    assert.strictEqual("status" in createReq.body, false, "validateCreateProject must strip status");

    nextCalled = false;
    const updateReq: any = {
      user: { id: "user-1", email: "test@example.com" },
      params: { id: "proj-1" },
      body: { name: "Safe Update", status: "deleting" },
    };
    validateUpdateProject(updateReq, mockRes, () => {
      nextCalled = true;
    });
    assert.strictEqual(nextCalled, true);
    assert.strictEqual("status" in updateReq.body, false, "validateUpdateProject must strip status");

    capturedUpdateData = null;
    await mockedUpdateProject(
      {
        user: { id: "user-1", email: "test@example.com" },
        params: { id: "proj-1" },
        body: { name: "Bypass Attempt", status: "deleting" },
      } as any,
      mockRes
    );
    assert.strictEqual("status" in capturedUpdateData, false, "updateProject controller must never forward status");

    let capturedCreateData: any = null;
    mockedProjectService.createProject = async (userId: string, data: any) => {
      capturedCreateData = data;
      return { id: "proj-new", userId, status: "idle", ...data };
    };
    delete require.cache[controllerPath];
    const { createProject: mockedCreateProject } = require("../project.controller");
    await mockedCreateProject(
      {
        user: { id: "user-1", email: "test@example.com" },
        body: { name: "Create Bypass Attempt", status: "deleting" },
      } as any,
      mockRes
    );
    assert.strictEqual("status" in capturedCreateData, false, "createProject controller must never forward status");
    console.log("   ✓ Project.status mass assignment blocked across validation and controllers");
  } finally {
    if (hadServiceCache && originalServiceEntry) {
      require.cache[servicePath] = originalServiceEntry;
    } else {
      delete require.cache[servicePath];
    }
    if (hadControllerCache && originalControllerEntry) {
      require.cache[controllerPath] = originalControllerEntry;
    } else {
      delete require.cache[controllerPath];
    }
  }

  console.log("\nAll Project Update Validation tests passed successfully!");
}

runTest().catch((err) => {
  console.error("Test failed:", err);
  process.exit(1);
});
