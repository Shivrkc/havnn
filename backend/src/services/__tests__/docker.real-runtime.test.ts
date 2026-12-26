import assert from "assert";
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { spawn } from "child_process";
import {
  verifyDockerDaemon,
  inspectImageExposedPort,
  startApplicationContainer,
  inspectContainerState,
  getContainerRuntimeLogs,
  stopDockerContainer,
  deleteDockerImage,
} from "../docker.service";

function runDockerCli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("docker", args, { shell: false, windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => {
      stdout += c.toString("utf8");
    });
    child.stderr.on("data", (c: Buffer) => {
      stderr += c.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

async function runRealDockerRuntimeTests() {
  console.log("==================================================================");
  console.log("  PHASE 6 (GAP B): REAL DOCKER ENGINE RUNTIME & SECURITY TESTS    ");
  console.log("==================================================================\n");

  const runId = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "havn-real-docker-"));
  const imageTag = `havn-runtime-test:${runId}`;
  const deploymentId = `real-docker-${runId}`;
  const projectId = `proj-real-docker-${runId}`;
  let containerName: string | null = null;

  try {
    // 1. Verify Docker daemon is reachable
    console.log("[1/6] Verifying local Docker daemon...");
    await verifyDockerDaemon();
    console.log("   ✓ Docker daemon responsive");

    // 2. Build minimal alpine:latest HTTP server image (offline-capable, no apk add)
    console.log("[2/6] Building minimal alpine:latest test image...");
    fs.writeFileSync(
      path.join(tempDir, "Dockerfile"),
      [
        "FROM alpine:latest",
        "EXPOSE 8080",
        "USER 10001:10001",
        "CMD [\"sh\", \"-c\", \"echo 'havn-real-docker-ready'; while true; do printf 'HTTP/1.1 200 OK\\\\r\\\\nContent-Length: 2\\\\r\\\\nConnection: close\\\\r\\\\n\\\\r\\\\nOK' | nc -l -p 8080; done\"]",
        "",
      ].join("\n"),
      "utf8"
    );

    const buildRes = await runDockerCli(["build", "-t", imageTag, tempDir]);
    assert.strictEqual(
      buildRes.code,
      0,
      `docker build failed: ${buildRes.stderr || buildRes.stdout}`
    );

    const exposedPort = await inspectImageExposedPort(imageTag);
    assert.strictEqual(exposedPort, 8080, "inspectImageExposedPort should detect EXPOSE 8080");
    console.log(`   ✓ Built ${imageTag} with exposed port ${exposedPort}`);

    // 3. Start container via real startApplicationContainer()
    console.log("[3/6] Starting hardened container via startApplicationContainer()...");
    const started = await startApplicationContainer({
      deploymentId,
      projectId,
      imageTag,
      internalPort: 8080,
      containerUser: "10001:10001",
    });
    containerName = started.containerName;
    assert.ok(started.containerId, "Container ID must be returned");
    assert.ok(started.hostPort > 0, "Dynamic host port must be allocated");
    assert.strictEqual(started.internalPort, 8080);

    // Give busybox httpd a brief moment to emit startup log and bind
    await new Promise((r) => setTimeout(r, 400));

    // 4. Inspect real Docker HostConfig, Config & Port bindings
    console.log("[4/6] Verifying real Docker security flags, limits & loopback binding...");
    const inspectRes = await runDockerCli([
      "inspect",
      containerName,
      "--format",
      "{{json .HostConfig}}|||{{json .Config}}|||{{json .NetworkSettings.Ports}}",
    ]);
    assert.strictEqual(inspectRes.code, 0, `docker inspect failed: ${inspectRes.stderr}`);
    const [hostConfigRaw, configRaw, portsRaw] = inspectRes.stdout.trim().split("|||");
    const hostConfig = JSON.parse(hostConfigRaw);
    const config = JSON.parse(configRaw);
    const ports = JSON.parse(portsRaw);

    assert.ok(
      Array.isArray(hostConfig.CapDrop) && hostConfig.CapDrop.includes("ALL"),
      "Container must drop ALL Linux capabilities"
    );
    assert.strictEqual(hostConfig.ReadonlyRootfs, true, "Container rootfs must be read-only");
    assert.ok(
      Array.isArray(hostConfig.SecurityOpt) &&
        hostConfig.SecurityOpt.includes("no-new-privileges:true"),
      "Container must enforce no-new-privileges:true"
    );
    assert.ok(hostConfig.Memory > 0, "Memory limit must be applied");
    assert.ok(hostConfig.NanoCpus > 0, "CPU limit must be applied");
    assert.ok(hostConfig.PidsLimit > 0, "PID limit must be applied");
    assert.ok(hostConfig.Tmpfs && hostConfig.Tmpfs["/tmp"], "/tmp tmpfs mount must be present");
    assert.strictEqual(config.User, "10001:10001", "Non-root user must be enforced");

    const binding = ports["8080/tcp"]?.[0];
    assert.ok(binding, "8080/tcp port binding must exist");
    assert.strictEqual(binding.HostIp, "127.0.0.1", "Published port must bind to 127.0.0.1 only");

    // Verify live HTTP response over loopback
    const httpRes = await fetch(`${started.localUrl}/`);
    assert.strictEqual(httpRes.status, 200);
    assert.strictEqual((await httpRes.text()).trim(), "OK");

    // Verify read-only rootfs blocks writes to /etc while /tmp tmpfs allows writes
    const roWrite = await runDockerCli(["exec", containerName, "sh", "-c", "touch /etc/ro-test"]);
    assert.notStrictEqual(roWrite.code, 0, "Writing to /etc must fail under --read-only");

    const tmpWrite = await runDockerCli([
      "exec",
      containerName,
      "sh",
      "-c",
      "touch /tmp/rw-test && rm /tmp/rw-test",
    ]);
    assert.strictEqual(tmpWrite.code, 0, "Writing to /tmp tmpfs must succeed");
    console.log("   ✓ Security hardening, resource limits, loopback HTTP & rootfs/tmpfs verified");

    // 5. Verify runtime log retrieval
    console.log("[5/6] Verifying getContainerRuntimeLogs()...");
    const logs = await getContainerRuntimeLogs(containerName, 50);
    assert.ok(
      logs.some((line) => line.includes("havn-real-docker-ready")),
      `Expected startup log line, got: ${JSON.stringify(logs)}`
    );
    console.log("   ✓ Runtime logs retrieved cleanly");

    // 6. Stop container and verify removal
    console.log("[6/6] Stopping container via stopDockerContainer() & verifying cleanup...");
    await stopDockerContainer(containerName);
    const afterState = await inspectContainerState(containerName);
    assert.strictEqual(afterState.exists, false, "Stopped container must be removed");
    containerName = null;
    console.log("   ✓ Container stopped and removed\n");

    console.log("==================================================================");
    console.log("  ALL REAL DOCKER RUNTIME & SECURITY TESTS PASSED!                ");
    console.log("==================================================================");
  } finally {
    if (containerName) {
      await stopDockerContainer(containerName).catch(() => {});
    }
    await deleteDockerImage(imageTag).catch(() => {});
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

runRealDockerRuntimeTests().catch((err) => {
  console.error("❌ Real Docker runtime test failed:", err);
  process.exit(1);
});
