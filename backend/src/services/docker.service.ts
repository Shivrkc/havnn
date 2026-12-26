import path from "path";
import http from "http";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from "child_process";
import readline from "readline";
import prisma from "../lib/prisma";
import { LogStream } from "@prisma/client";
import { allocateLogSequenceRange } from "./logSequence.service";
import {
  DEFAULT_DOCKER_CLEANUP_CONCURRENCY,
  dockerCleanupLimiter,
  runWithConcurrencyLimit,
} from "../utils/concurrency";
import { BuildContext, assertWorkspaceBoundary, cleanupWorkspace } from "./git.service";
import {
  DOCKER_BUILD_TIMEOUT_MS,
  DOCKER_DAEMON_CHECK_TIMEOUT_MS,
  DOCKER_INSPECT_TIMEOUT_MS,
  DOCKER_RMI_TIMEOUT_MS,
  MAX_IMAGE_SIZE_BYTES,
  SCRATCH_ROOT_DIR,
  DEFAULT_INTERNAL_PORT,
  READINESS_TIMEOUT_MS,
  READINESS_INTERVAL_MS,
  CONTAINER_CPU_LIMIT,
  CONTAINER_MEMORY_LIMIT,
  CONTAINER_MEMORY_SWAP_LIMIT,
  CONTAINER_PIDS_LIMIT,
  CONTAINER_STOP_TIMEOUT_SECS,
} from "../constants/build.constants";
import { sanitizeErrorMessage, sanitizeLogOutput } from "../utils/sanitizer";

export interface DockerBuildResult {
  deploymentId: string;
  imageTag: string;
  imageSizeBytes: number;
  durationMs: number;
  exitCode: number;
  startedAt: Date;
  completedAt: Date;
}

/**
 * In-memory concurrency semaphore: enforces max 1 active Docker build at a time for local engine.
 */
class BuildConcurrencyLock {
  private active = false;
  private queue: Array<() => void> = [];

  public async acquire(): Promise<void> {
    if (!this.active) {
      this.active = true;
      return;
    }

    return new Promise((resolve) => {
      this.queue.push(resolve);
    });
  }

  public release(): void {
    if (this.queue.length > 0) {
      const next = this.queue.shift();
      if (next) next();
    } else {
      this.active = false;
    }
  }
}

export const buildLock = new BuildConcurrencyLock();

/**
 * Log Batcher ensuring monotonically increasing, gap-free, unique sequence ordering
 * per deployment across concurrently emitting stdout and stderr streams.
 */
export const BUILD_LOG_FLUSH_INTERVAL_MS = 750;

export class BuildLogBatcher {
  public static readonly FLUSH_BATCH_THRESHOLD = 50;
  private sequence = 0;
  private queue: Array<{
    line: string;
    stream: LogStream;
    timestamp: Date;
    sequence?: number;
  }> = [];

  public getPendingCount(): number {
    return this.queue.length;
  }

  constructor(private deploymentId: string, initialSequence = 0) {
    this.sequence = initialSequence;
  }

  /**
   * Pushes a single line into the queue preserving exact arrival order.
   * Database sequence ranges are atomically allocated per flush batch.
   */
  public pushLine(rawText: string, stream: LogStream, tokenToRedact?: string): void {
    const clean = sanitizeLogOutput(rawText, tokenToRedact);
    if (!clean || clean.trim().length === 0) return;

    this.queue.push({
      line: clean,
      stream,
      timestamp: new Date(),
    });
  }

  private inFlight: Promise<void> | null = null;

  /**
   * Flushes accumulated logs to PostgreSQL in batches of up to 50.
   * Concurrency-guarded: avoids interleaving concurrent flush calls; callers await active DB write.
   * Sequence allocation: atomically reserves contiguous sequence numbers once per queued entry.
   * Failure-safe: if createMany fails, allocated sequence numbers remain stamped on the unshifted items
   * so retries never duplicate or silently re-allocate committed sequence ranges.
   */
  public async flush(): Promise<void> {
    if (this.inFlight) {
      await this.inFlight;
      return;
    }
    if (this.queue.length === 0) return;

    const batch = this.queue.splice(0, BuildLogBatcher.FLUSH_BATCH_THRESHOLD);
    this.inFlight = (async () => {
      try {
        const unallocated = batch.filter((item) => item.sequence === undefined);
        if (unallocated.length > 0) {
          const firstSeq = await allocateLogSequenceRange(this.deploymentId, unallocated.length);
          if (firstSeq === null) {
            throw new Error(
              `Deployment ${this.deploymentId} not found while allocating BuildLog sequence range.`
            );
          }
          for (let i = 0; i < unallocated.length; i++) {
            unallocated[i].sequence = firstSeq + i;
          }
          this.sequence = firstSeq + unallocated.length - 1;
        }

        await prisma.buildLog.createMany({
          data: batch.map((item) => ({
            deploymentId: this.deploymentId,
            line: item.line,
            stream: item.stream,
            sequence: item.sequence!,
            timestamp: item.timestamp,
          })),
        });
      } catch (err) {
        // Put the unpersisted batch back at the front of the queue keeping allocated sequences intact
        this.queue.unshift(...batch);
        throw err;
      } finally {
        this.inFlight = null;
      }
    })();

    await this.inFlight;
  }

  /**
   * Flushes all remaining items in the queue and waits for in-flight writes to settle.
   */
  public async flushAll(): Promise<void> {
    while (this.queue.length > 0 || this.inFlight !== null) {
      await this.flush();
    }
  }

  public getNextSequence(): number {
    return this.sequence + 1;
  }
}

/**
 * Verifies that the Docker daemon is responsive within a short timeout.
 */
export async function verifyDockerDaemon(timeoutMs = DOCKER_DAEMON_CHECK_TIMEOUT_MS): Promise<void> {
  return new Promise((resolve, reject) => {
    let isSettled = false;

    const child = spawn("docker", ["version", "--format", "{{.Server.Os}}"], {
      shell: false,
      windowsHide: true,
      detached: process.platform !== "win32",
    });

    const timer = setTimeout(() => {
      if (!isSettled) {
        isSettled = true;
        if (child.pid) {
          terminateProcessTree(child.pid);
        }
        reject(new Error("Docker daemon check timed out. Please ensure Docker Desktop/daemon is running."));
      }
    }, timeoutMs);

    child.on("error", (err) => {
      if (!isSettled) {
        isSettled = true;
        clearTimeout(timer);
        reject(new Error(`Docker CLI not found or unavailable: ${err.message}`));
      }
    });

    child.on("close", (code) => {
      if (!isSettled) {
        isSettled = true;
        clearTimeout(timer);
        if (code === 0) {
          resolve();
        } else {
          reject(new Error(`Docker daemon is unavailable or returned exit code ${code}.`));
        }
      }
    });
  });
}

/**
 * Cross-platform process-tree termination for Docker CLI.
 */
function terminateProcessTree(pid: number): void {
  if (!pid) return;

  if (process.platform === "win32") {
    try {
      const result = spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
        shell: false,
        windowsHide: true,
        stdio: "ignore",
        timeout: 5000,
      });
      if (result.error) {
        console.warn(`taskkill timed out or errored for PID ${pid}:`, result.error);
      }
    } catch (e) {
      console.error(`Failed to taskkill PID ${pid}:`, e);
    }
  } else {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // process may have already exited
      }
    }
  }
}

/**
 * Inspects the uncompressed image size in bytes using `docker inspect`.
 */
export async function inspectDockerImageSize(
  imageTag: string,
  timeoutMs: number = DOCKER_INSPECT_TIMEOUT_MS
): Promise<number> {
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    let isSettled = false;

    const child = spawn("docker", ["inspect", imageTag, "--format", "{{.Size}}"], {
      shell: false,
      windowsHide: true,
    });

    const timer = setTimeout(() => {
      if (!isSettled) {
        isSettled = true;
        if (child.pid) {
          terminateProcessTree(child.pid);
        }
        reject(new Error(`docker inspect for ${imageTag} timed out after ${Math.round(timeoutMs / 1000)}s.`));
      }
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    child.on("error", (err) => {
      if (!isSettled) {
        isSettled = true;
        clearTimeout(timer);
        reject(new Error(`Failed to spawn docker inspect for ${imageTag}: ${err.message}`));
      }
    });

    child.on("close", (code) => {
      if (!isSettled) {
        isSettled = true;
        clearTimeout(timer);
        if (code === 0) {
          const parsed = parseInt(stdout.trim(), 10);
          if (isNaN(parsed)) {
            reject(new Error(`Unable to parse image size from docker inspect: "${stdout.trim()}"`));
          } else {
            resolve(parsed);
          }
        } else {
          reject(new Error(`Failed to inspect image size for ${imageTag}: ${stderr.trim()}`));
        }
      }
    });
  });
}

export interface DeleteDockerImageResult {
  deleted: boolean;
  notFound?: boolean;
  error?: string;
}

/**
 * Deletes a Docker image from the local daemon.
 * Never throws; returns structured status so callers can report real failures accurately.
 */
export async function deleteDockerImage(
  imageTag: string,
  timeoutMs: number = DOCKER_RMI_TIMEOUT_MS
): Promise<DeleteDockerImageResult> {
  return new Promise((resolve) => {
    let isSettled = false;
    let stderr = "";

    const child = spawn("docker", ["rmi", "--force", imageTag], {
      shell: false,
      windowsHide: true,
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    const timer = setTimeout(() => {
      if (!isSettled) {
        isSettled = true;
        if (child.pid) {
          terminateProcessTree(child.pid);
        }
        const msg = `docker rmi for ${imageTag} timed out after ${Math.round(timeoutMs / 1000)}s.`;
        console.warn(`[SYSTEM] ${msg}`);
        resolve({ deleted: false, error: msg });
      }
    }, timeoutMs);

    child.on("error", (err) => {
      if (!isSettled) {
        isSettled = true;
        clearTimeout(timer);
        const msg = `Failed to spawn docker rmi for ${imageTag}: ${err.message}`;
        console.warn(`[SYSTEM] ${msg}`);
        resolve({ deleted: false, error: msg });
      }
    });

    child.on("close", (code) => {
      if (!isSettled) {
        isSettled = true;
        clearTimeout(timer);
        if (code === 0) {
          resolve({ deleted: true });
        } else if (stderr.includes("No such image") || stderr.includes("not found")) {
          resolve({ deleted: false, notFound: true });
        } else {
          const msg = stderr.trim() || `docker rmi for ${imageTag} exited with code ${code}`;
          console.warn(`[SYSTEM] ${msg}`);
          resolve({ deleted: false, error: msg });
        }
      }
    });
  });
}

/**
 * Executes a Docker build on the validated BuildContext from Phase 1.2.
 * Enforces:
 *  - Concurrency lock (1 active build)
 *  - Daemon responsiveness check
 *  - Strict context boundary (repoDir only, never workspaceDir)
 *  - Scrubbed clean environment (no backend secrets passed to docker)
 *  - Approved CLI command model (--load, --progress plain, --no-cache, --network default)
 *  - Atomic status transitions (INITIALIZING -> BUILDING -> BUILT / FAILED)
 *  - Real-time log capture & monotonic sequence batch persistence
 *  - 10-minute timeout with process-tree termination
 *  - Image size limit (<= 2GB) with automated rmi rejection on overflow
 *  - Workspace cleanup in finally
 */
export interface DockerBuildExecutionOptions {
  timeoutMs?: number;
  verifyDaemonOverride?: () => Promise<void>;
  inspectSizeOverride?: (tag: string) => Promise<number>;
  spawnOverride?: (
    command: string,
    args: readonly string[],
    options: SpawnOptionsWithoutStdio
  ) => ChildProcessWithoutNullStreams;
  abortSignal?: AbortSignal;
}

export async function executeDockerBuild(
  buildContext: BuildContext,
  tokenToRedact?: string,
  options?: DockerBuildExecutionOptions
): Promise<DockerBuildResult> {
  const { deploymentId, workspaceDir, repoDir, dockerfilePath, imageTag } = buildContext;

  // Revalidate boundaries
  assertWorkspaceBoundary(workspaceDir);
  const relativeRepo = path.relative(workspaceDir, repoDir);
  if (relativeRepo !== "repo" && relativeRepo !== "repo/") {
    throw new Error("Security violation: Docker context directory is invalid.");
  }

  // Acquire concurrency lock
  await buildLock.acquire();

  const daemonCheck = options?.verifyDaemonOverride || verifyDockerDaemon;
  const startedAt = new Date();
  const daemonErr = await daemonCheck().then(
    () => null,
    (err) => err
  );

  const logBatcher = new BuildLogBatcher(deploymentId);

  // Periodic flush interval (750ms)
  const flushInterval = setInterval(() => {
    logBatcher.flush().catch((err) => {
      console.error("Error flushing build logs:", err);
    });
  }, BUILD_LOG_FLUSH_INTERVAL_MS);

  try {
    // 1. Handle Docker daemon responsiveness check result
    if (daemonErr) {
      const errorMsg = sanitizeErrorMessage(daemonErr, tokenToRedact);
      logBatcher.pushLine(`[SYSTEM] Docker daemon check failed: ${errorMsg}`, LogStream.SYSTEM);
      await logBatcher.flushAll();

      const dep = await prisma.deployment.update({
        where: { id: deploymentId },
        data: {
          status: "FAILED",
          startedAt,
          completedAt: new Date(),
          durationMs: 0,
          exitCode: 1,
          errorMessage: errorMsg,
        },
        select: { projectId: true, createdAt: true },
      });

      // Update project status if relation exists
      if (dep) {
        await prisma.project.updateMany({
          where: {
            id: dep.projectId,
            status: { not: "deleting" },
            deployments: {
              none: {
                createdAt: { gt: dep.createdAt },
              },
            },
          },
          data: { status: "failed" },
        });
      }

      throw new Error(errorMsg);
    }

    // 2. Transition status: INITIALIZING -> BUILDING
    const depRecord = await prisma.deployment.update({
      where: { id: deploymentId },
      data: {
        status: "BUILDING",
        startedAt,
        errorMessage: null,
      },
      select: { projectId: true, createdAt: true },
    });

    // Overlap project "building" update with child process execution; await before terminal project updates
    const projectBuildingPromise: Promise<{ err?: unknown }> = depRecord
      ? prisma.project
          .updateMany({
            where: {
              id: depRecord.projectId,
              status: { not: "deleting" },
              deployments: {
                none: {
                  createdAt: { gt: depRecord.createdAt },
                },
              },
            },
            data: { status: "building" },
          })
          .then(
            () => ({}),
            (err) => ({ err })
          )
      : Promise.resolve({});

    logBatcher.pushLine(`[SYSTEM] Starting Docker image build for tag ${imageTag}`, LogStream.SYSTEM);
    logBatcher.pushLine(`[SYSTEM] Build context: repo/ (Dockerfile: ${dockerfilePath})`, LogStream.SYSTEM);

    // 3. Prepare clean environment (scrub backend secrets, tokens, DATABASE_URL, JWT_SECRET, ENCRYPTION_KEY)
    const cleanEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      SYSTEMROOT: process.env.SYSTEMROOT,
      SystemDrive: process.env.SystemDrive,
      TEMP: process.env.TEMP,
      TMP: process.env.TMP,
      HOME: process.env.HOME,
      USERPROFILE: process.env.USERPROFILE,
      ProgramFiles: process.env.ProgramFiles,
      ProgramData: process.env.ProgramData,
      LOCALAPPDATA: process.env.LOCALAPPDATA,
      APPDATA: process.env.APPDATA,
      DOCKER_CONFIG: process.env.DOCKER_CONFIG,
    };

    // 4. Construct approved Docker build CLI arguments with verifiable HAVN ownership labels
    const dockerArgs = buildDockerBuildArgs({
      repoDir,
      dockerfilePath,
      imageTag,
      deploymentId,
      projectId: depRecord?.projectId,
    });

    // 5. Spawn Docker process
    let isSettled = false;
    let childPid: number | undefined;
    const timeoutMs = options?.timeoutMs ?? DOCKER_BUILD_TIMEOUT_MS;
    const spawnFn = options?.spawnOverride || spawn;

    const buildPromise = new Promise<{ exitCode: number }>((resolve, reject) => {
      if (options?.abortSignal?.aborted) {
        isSettled = true;
        logBatcher.pushLine("[SYSTEM] Build cancelled by user before execution.", LogStream.SYSTEM);
        reject(new Error("Deployment cancelled by user."));
        return;
      }

      const child = spawnFn("docker", dockerArgs, {
        cwd: repoDir,
        env: cleanEnv,
        shell: false,
        windowsHide: true,
        detached: process.platform !== "win32",
      });

      childPid = child.pid;

      const handleStreamLine = (line: string, stream: LogStream) => {
        logBatcher.pushLine(line, stream, tokenToRedact);
        if (logBatcher.getPendingCount() >= BuildLogBatcher.FLUSH_BATCH_THRESHOLD) {
          logBatcher.flush().catch((err) => {
            console.error("Error flushing build logs:", err);
          });
        }
      };

      const stdoutRl = child.stdout ? readline.createInterface({ input: child.stdout }) : null;
      stdoutRl?.on("line", (line) => handleStreamLine(line, LogStream.STDOUT));

      const stderrRl = child.stderr ? readline.createInterface({ input: child.stderr }) : null;
      stderrRl?.on("line", (line) => handleStreamLine(line, LogStream.STDERR));

      let timer: NodeJS.Timeout | undefined;
      let onAbort: (() => void) | undefined;

      const cleanupResources = (destroyStreams: boolean) => {
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (options?.abortSignal && onAbort) {
          options.abortSignal.removeEventListener("abort", onAbort);
        }
        stdoutRl?.close();
        stderrRl?.close();
        if (destroyStreams) {
          child.stdout?.destroy();
          child.stderr?.destroy();
        }
      };

      const terminateChild = () => {
        if (childPid) {
          terminateProcessTree(childPid);
        } else {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore if mock or already exited
          }
        }
      };

      if (options?.abortSignal) {
        onAbort = () => {
          if (!isSettled) {
            isSettled = true;
            cleanupResources(true);
            logBatcher.pushLine("[SYSTEM] Build process cancelled by user. Terminating...", LogStream.SYSTEM);
            terminateChild();
            reject(new Error("Deployment cancelled by user."));
          }
        };
        options.abortSignal.addEventListener("abort", onAbort, { once: true });
      }

      timer = setTimeout(() => {
        if (!isSettled) {
          isSettled = true;
          cleanupResources(true);
          logBatcher.pushLine(
            `[SYSTEM] Build process timed out after ${Math.round(timeoutMs / 1000)} seconds. Terminating...`,
            LogStream.SYSTEM
          );
          terminateChild();
          reject(new Error(`Docker build timed out after ${Math.round(timeoutMs / 1000)} seconds.`));
        }
      }, timeoutMs);

      if (options?.abortSignal?.aborted && onAbort) {
        onAbort();
        return;
      }

      child.on("error", (err) => {
        if (!isSettled) {
          isSettled = true;
          cleanupResources(true);
          reject(new Error(`Failed to spawn Docker build process: ${sanitizeErrorMessage(err, tokenToRedact)}`));
        }
      });

      child.on("close", (code) => {
        if (!isSettled) {
          isSettled = true;
          cleanupResources(false);
          resolve({ exitCode: code ?? -1 });
        }
      });
    });

    let exitCode: number;
    try {
      const res = await buildPromise;
      exitCode = res.exitCode;
      const projBuildRes = await projectBuildingPromise;
      if (projBuildRes.err) throw projBuildRes.err;
    } catch (procErr: any) {
      const completedAt = new Date();
      const durationMs = completedAt.getTime() - startedAt.getTime();
      const sanitizedErr = sanitizeErrorMessage(procErr, tokenToRedact);

      await Promise.all([
        logBatcher.flushAll().catch((flushErr) => {
          console.warn("Log flush skipped/failed during build abort:", flushErr?.message || flushErr);
        }),
        projectBuildingPromise,
      ]);

      const isCancelled = options?.abortSignal?.aborted || sanitizedErr.includes("cancelled by user");

      await Promise.all([
        prisma.deployment.updateMany({
          where: { id: deploymentId, status: { not: "CANCELLED" } },
          data: {
            status: isCancelled ? "CANCELLED" : "FAILED",
            completedAt,
            durationMs,
            exitCode: isCancelled ? 130 : 1,
            errorMessage: sanitizedErr,
          },
        }),
        depRecord
          ? prisma.project.updateMany({
              where: {
                id: depRecord.projectId,
                status: { not: "deleting" },
                deployments: {
                  none: {
                    createdAt: { gt: depRecord.createdAt },
                  },
                },
              },
              data: { status: isCancelled ? "cancelled" : "failed" },
            })
          : Promise.resolve(),
      ]);

      if (isCancelled) {
        const otherRefs = await prisma.deployment
          .count({ where: { imageTag, id: { not: deploymentId } } })
          .catch(() => 0);
        if (otherRefs === 0) {
          await deleteDockerImage(imageTag).catch(() => {});
        }
      }

      throw new Error(sanitizedErr);
    }

    const completedAt = new Date();
    const durationMs = completedAt.getTime() - startedAt.getTime();

    // 6. Handle failure exit code
    if (exitCode !== 0) {
      logBatcher.pushLine(`[SYSTEM] Docker build exited with failure code ${exitCode}`, LogStream.SYSTEM);
      await logBatcher.flushAll();

      const errorMessage = `Docker build failed with exit code ${exitCode}.`;
      await prisma.deployment.update({
        where: { id: deploymentId },
        data: {
          status: "FAILED",
          completedAt,
          durationMs,
          exitCode,
          errorMessage,
        },
      });

      if (depRecord) {
        await prisma.project.updateMany({
          where: {
            id: depRecord.projectId,
            status: { not: "deleting" },
            deployments: {
              none: {
                createdAt: { gt: depRecord.createdAt },
              },
            },
          },
          data: { status: "failed" },
        });
      }

      throw new Error(errorMessage);
    }

    // 7. Inspect image and enforce image size limits
    logBatcher.pushLine("[SYSTEM] Build compilation succeeded. Inspecting generated container image...", LogStream.SYSTEM);
    let imageSizeBytes: number;

    const inspectFn = options?.inspectSizeOverride || inspectDockerImageSize;
    try {
      imageSizeBytes = await inspectFn(imageTag);
    } catch (inspectErr) {
      const errClean = sanitizeErrorMessage(inspectErr, tokenToRedact);
      logBatcher.pushLine(`[SYSTEM] Failed to verify image in local Docker daemon: ${errClean}`, LogStream.SYSTEM);
      await logBatcher.flushAll();

      await prisma.deployment.update({
        where: { id: deploymentId },
        data: {
          status: "FAILED",
          completedAt,
          durationMs,
          exitCode: 1,
          errorMessage: `Image verification failed: ${errClean}`,
        },
      });

      if (depRecord) {
        await prisma.project.updateMany({
          where: {
            id: depRecord.projectId,
            status: { not: "deleting" },
            deployments: {
              none: {
                createdAt: { gt: depRecord.createdAt },
              },
            },
          },
          data: { status: "failed" },
        });
      }

      throw new Error(`Image verification failed: ${errClean}`);
    }

    if (imageSizeBytes > MAX_IMAGE_SIZE_BYTES) {
      const sizeMB = Math.round(imageSizeBytes / (1024 * 1024));
      const limitMB = Math.round(MAX_IMAGE_SIZE_BYTES / (1024 * 1024));
      const sizeError = `Docker image size limit exceeded: generated image is ${sizeMB}MB (maximum permitted limit is ${limitMB}MB).`;

      logBatcher.pushLine(`[SYSTEM] ${sizeError} Deleting oversized image...`, LogStream.SYSTEM);
      await deleteDockerImage(imageTag);
      logBatcher.pushLine("[SYSTEM] Oversized image removed from Docker daemon.", LogStream.SYSTEM);
      await logBatcher.flushAll();

      await prisma.deployment.update({
        where: { id: deploymentId },
        data: {
          status: "FAILED",
          completedAt,
          durationMs,
          exitCode: 1,
          errorMessage: sizeError,
        },
      });

      if (depRecord) {
        await prisma.project.updateMany({
          where: {
            id: depRecord.projectId,
            status: { not: "deleting" },
            deployments: {
              none: {
                createdAt: { gt: depRecord.createdAt },
              },
            },
          },
          data: { status: "failed" },
        });
      }

      throw new Error(sizeError);
    }

    // Check cancellation race before marking BUILT
    const currentStatus = await prisma.deployment.findUnique({
      where: { id: deploymentId },
      select: { status: true },
    });

    if (currentStatus?.status === "CANCELLED" || options?.abortSignal?.aborted) {
      await deleteDockerImage(imageTag);
      throw new Error("Deployment cancelled by user.");
    }

    // 8. Mark BUILT (Terminal Success)
    logBatcher.pushLine(
      `[SYSTEM] Image ${imageTag} built and verified successfully (${Math.round(imageSizeBytes / 1024)} KB).`,
      LogStream.SYSTEM
    );
    await logBatcher.flushAll();

    const builtUpdate = await prisma.deployment.updateMany({
      where: {
        id: deploymentId,
        status: { not: "CANCELLED" },
        project: { status: { not: "deleting" } },
      },
      data: {
        status: "BUILT",
        completedAt,
        durationMs,
        exitCode: 0,
        errorMessage: null,
      },
    });

    if (builtUpdate.count === 0) {
      const otherRefs = await prisma.deployment
        .count({ where: { imageTag, id: { not: deploymentId } } })
        .catch(() => 0);
      if (otherRefs === 0) {
        await deleteDockerImage(imageTag).catch(() => {});
      }
      throw new Error("Deployment cancelled by user.");
    }

    if (depRecord) {
      await prisma.project.updateMany({
        where: {
          id: depRecord.projectId,
          deployments: {
            none: {
              createdAt: { gt: depRecord.createdAt },
            },
          },
        },
        data: { status: "ready" },
      });
    }

    return {
      deploymentId,
      imageTag,
      imageSizeBytes,
      durationMs,
      exitCode: 0,
      startedAt,
      completedAt,
    };
  } finally {
    clearInterval(flushInterval);
    try {
      await logBatcher.flushAll();
    } catch (flushErr) {
      console.error("Error in final logBatcher.flushAll:", flushErr);
    }
    buildLock.release();

    // Always clean up the workspace directory on completion/failure
    await cleanupWorkspace(workspaceDir);
  }
}

/**
 * Inspects exposed ports in an image's Docker configuration metadata.
 * Returns the lowest valid TCP port between 1 and 65535, or DEFAULT_INTERNAL_PORT (3000) fallback.
 */
export async function inspectImageExposedPort(
  imageTag: string,
  timeoutMs: number = DOCKER_INSPECT_TIMEOUT_MS
): Promise<number> {
  return new Promise((resolve) => {
    let stdout = "";
    let isSettled = false;

    const child = spawn("docker", ["inspect", imageTag, "--format", "{{json .Config.ExposedPorts}}"], {
      shell: false,
      windowsHide: true,
    });

    const timer = setTimeout(() => {
      if (!isSettled) {
        isSettled = true;
        if (child.pid) terminateProcessTree(child.pid);
        resolve(DEFAULT_INTERNAL_PORT);
      }
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });

    child.on("error", () => {
      if (!isSettled) {
        isSettled = true;
        clearTimeout(timer);
        resolve(DEFAULT_INTERNAL_PORT);
      }
    });

    child.on("close", (code) => {
      if (!isSettled) {
        isSettled = true;
        clearTimeout(timer);
        if (code === 0 && stdout.trim() && stdout.trim() !== "null") {
          try {
            const portsObj = JSON.parse(stdout.trim());
            if (portsObj && typeof portsObj === "object") {
              const parsedPorts: number[] = [];
              for (const key of Object.keys(portsObj)) {
                const portPart = key.split("/")[0];
                const num = parseInt(portPart, 10);
                if (Number.isInteger(num) && num >= 1 && num <= 65535) {
                  parsedPorts.push(num);
                }
              }
              if (parsedPorts.length > 0) {
                parsedPorts.sort((a, b) => a - b);
                return resolve(parsedPorts[0]);
              }
            }
          } catch {
            // fallback
          }
        }
        resolve(DEFAULT_INTERNAL_PORT);
      }
    });
  });
}

export interface DockerBuildArgsOptions {
  repoDir: string;
  dockerfilePath: string;
  imageTag: string;
  deploymentId: string;
  projectId?: string | null;
  buildNetwork?: string;
  builder?: string;
}

/**
 * Constructs Buildx arguments with strict context boundaries.
 * Production must select an explicitly configured builder; never silently fall back
 * to Docker's daemon-embedded default builder.
 */
export function buildDockerBuildArgs(options: DockerBuildArgsOptions): string[] {
  const buildNetwork =
    options.buildNetwork?.trim() ||
    process.env.DOCKER_BUILD_NETWORK?.trim() ||
    "default";
  const builder = options.builder?.trim() || process.env.HAVN_DOCKER_BUILDER?.trim();

  if (process.env.NODE_ENV === "production" && !builder) {
    throw new Error(
      "SECURITY_GUARD: HAVN_DOCKER_BUILDER must name an explicitly provisioned Buildx builder in production."
    );
  }

  return [
    "buildx",
    "build",
    ...(builder ? ["--builder", builder] : []),
    "--file", path.resolve(options.repoDir, options.dockerfilePath),
    "--tag", options.imageTag,
    "--label", "managed-by=havn",
    "--label", `deployment-id=${options.deploymentId}`,
    ...(options.projectId ? ["--label", `project-id=${options.projectId}`] : []),
    "--load",
    "--progress", "plain",
    "--no-cache",
    "--network", buildNetwork,
    options.repoDir, // STRICT CONTEXT: workspaceDir/repo ONLY
  ];
}

export interface StartContainerOptions {
  deploymentId: string;
  projectId: string;
  imageTag: string;
  internalPort?: number;
  envVars?: Record<string, string>;
  abortSignal?: AbortSignal;
  readOnlyRootFs?: boolean;
  containerUser?: string;
  network?: string;
}

/**
 * Constructs least-privilege Docker run CLI arguments for application containers.
 */
export function buildApplicationContainerArgs(options: StartContainerOptions): string[] {
  const { deploymentId, projectId, imageTag } = options;
  const rawPort = options.internalPort || DEFAULT_INTERNAL_PORT;
  const internalPort =
    Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535
      ? rawPort
      : DEFAULT_INTERNAL_PORT;

  const containerName = `cloudforge-app-${deploymentId}`;
  const readOnlyRootFs =
    options.readOnlyRootFs ?? (process.env.DOCKER_READ_ONLY_ROOTFS !== "false");
  const containerUser =
    options.containerUser?.trim() || process.env.DOCKER_CONTAINER_USER?.trim();
  const containerNetwork =
    options.network?.trim() || process.env.DOCKER_CONTAINER_NETWORK?.trim();

  const args: string[] = [
    "run",
    "-d",
    "--name", containerName,
    "--label", "managed-by=havn",
    "--label", `project-id=${projectId}`,
    "--label", `deployment-id=${deploymentId}`,
    "-p", `127.0.0.1::${internalPort}`,
    "--cap-drop=ALL",
    "--security-opt", "no-new-privileges:true",
    ...(readOnlyRootFs ? ["--read-only"] : []),
    "--tmpfs", "/tmp:rw,noexec,nosuid,size=64m",
    "--tmpfs", "/var/tmp:rw,noexec,nosuid,size=32m",
    "--tmpfs", "/run:rw,noexec,nosuid,size=16m",
    ...(containerUser ? ["--user", containerUser] : []),
    ...(containerNetwork ? ["--network", containerNetwork] : []),
    "--memory", CONTAINER_MEMORY_LIMIT,
    "--memory-swap", CONTAINER_MEMORY_SWAP_LIMIT,
    "--cpus", CONTAINER_CPU_LIMIT,
    "--pids-limit", String(CONTAINER_PIDS_LIMIT),
    "-e", `PORT=${internalPort}`,
    "-e", "HOST=0.0.0.0",
  ];

  if (options.envVars) {
    for (const [key, val] of Object.entries(options.envVars)) {
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
        args.push("-e", `${key}=${val}`);
      }
    }
  }

  args.push(imageTag);
  return args;
}

export interface ContainerStartResult {
  containerId: string;
  containerName: string;
  hostPort: number;
  internalPort: number;
  localUrl: string;
}

/**
 * Spawns an isolated application container with least-privilege security flags,
 * resource quotas, loopback-only dynamic port publishing, and havn labels.
 */
export async function startApplicationContainer(
  options: StartContainerOptions
): Promise<ContainerStartResult> {
  const { deploymentId, internalPort: rawPortOpt } = options;
  const rawPort = rawPortOpt || DEFAULT_INTERNAL_PORT;
  const internalPort =
    Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535
      ? rawPort
      : DEFAULT_INTERNAL_PORT;

  const containerName = `cloudforge-app-${deploymentId}`;

  // If container with same name already exists from previous attempt, clean it first
  await stopDockerContainer(containerName).catch(() => {});

  const args = buildApplicationContainerArgs(options);

  const containerId = await new Promise<string>((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    let isSettled = false;

    const child = spawn("docker", args, {
      shell: false,
      windowsHide: true,
    });

    const timer = setTimeout(() => {
      if (!isSettled) {
        isSettled = true;
        if (child.pid) terminateProcessTree(child.pid);
        reject(new Error("docker run timed out after 30 seconds."));
      }
    }, 30_000);

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    child.on("error", (err) => {
      if (!isSettled) {
        isSettled = true;
        clearTimeout(timer);
        reject(new Error(`Failed to spawn docker run: ${err.message}`));
      }
    });

    child.on("close", (code) => {
      if (!isSettled) {
        isSettled = true;
        clearTimeout(timer);
        if (code === 0 && stdout.trim()) {
          resolve(stdout.trim().split("\n")[0].trim());
        } else {
          reject(new Error(`docker run failed with exit code ${code}: ${stderr.trim()}`));
        }
      }
    });
  });

  // Inspect the dynamic host port allocated by Docker
  const hostPort = await inspectContainerHostPort(containerName, internalPort);
  const localUrl = `http://localhost:${hostPort}`;

  return {
    containerId,
    containerName,
    hostPort,
    internalPort,
    localUrl,
  };
}

/**
 * Inspects the loopback host port mapped to the internal container port.
 */
export async function inspectContainerHostPort(
  containerNameOrId: string,
  internalPort: number,
  timeoutMs = 10_000
): Promise<number> {
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    let isSettled = false;

    const child = spawn("docker", ["port", containerNameOrId, `${internalPort}/tcp`], {
      shell: false,
      windowsHide: true,
    });

    const timer = setTimeout(() => {
      if (!isSettled) {
        isSettled = true;
        if (child.pid) terminateProcessTree(child.pid);
        reject(new Error(`docker port inspect timed out after ${timeoutMs}ms.`));
      }
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    child.on("error", (err) => {
      if (!isSettled) {
        isSettled = true;
        clearTimeout(timer);
        reject(new Error(`Failed to run docker port: ${err.message}`));
      }
    });

    child.on("close", (code) => {
      if (!isSettled) {
        isSettled = true;
        clearTimeout(timer);
        if (code === 0 && stdout.trim()) {
          const match = stdout.trim().match(/:(\d+)$/m);
          if (match && match[1]) {
            const port = parseInt(match[1], 10);
            if (Number.isInteger(port) && port >= 1 && port <= 65535) {
              return resolve(port);
            }
          }
          reject(new Error(`Could not parse mapped host port from docker port output: "${stdout.trim()}"`));
        } else {
          reject(new Error(`docker port failed with code ${code}: ${stderr.trim()}`));
        }
      }
    });
  });
}

/**
 * Periodically probes http://127.0.0.1:${hostPort}/ with strict HTTP policy:
 * - 2xx (200-299): Ready (success)
 * - 3xx (300-399): Ready if redirect location header is provided (app server is routing)
 * - 401, 403, 405: Ready (app server is running and enforcing auth / method restrictions)
 * - 404: Not initially ready; requires 3 consecutive 404 responses or custom app headers to avoid false positives on unmounted SPAs
 * - 5xx (500-599): Not ready (server crash/error)
 * - Connection errors & timeouts: Not ready (retry within bounded window)
 */
export async function probeApplicationReadiness(
  hostPort: number,
  options?: {
    timeoutMs?: number;
    intervalMs?: number;
    abortSignal?: AbortSignal;
  }
): Promise<{ ready: boolean; statusCode?: number; durationMs: number; error?: string }> {
  const timeoutMs = options?.timeoutMs ?? READINESS_TIMEOUT_MS;
  const intervalMs = options?.intervalMs ?? READINESS_INTERVAL_MS;
  const startTime = Date.now();
  let consecutive404Count = 0;

  while (Date.now() - startTime < timeoutMs) {
    if (options?.abortSignal?.aborted) {
      return {
        ready: false,
        durationMs: Date.now() - startTime,
        error: "Readiness probe cancelled by user.",
      };
    }

    try {
      const probeResult = await new Promise<{ statusCode: number; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
        const req = http.get(
          `http://127.0.0.1:${hostPort}/`,
          { timeout: 1500 },
          (res) => {
            resolve({ statusCode: res.statusCode ?? 200, headers: res.headers });
          }
        );
        req.on("error", reject);
        req.on("timeout", () => {
          req.destroy();
          reject(new Error("Probe request timed out."));
        });
      });

      const { statusCode, headers } = probeResult;

      // 1. 2xx Success: Definitive readiness
      if (statusCode >= 200 && statusCode < 300) {
        return {
          ready: true,
          statusCode,
          durationMs: Date.now() - startTime,
        };
      }

      // 2. 3xx Redirect: Ready if redirection target is emitted
      if (statusCode >= 300 && statusCode < 400 && headers.location) {
        return {
          ready: true,
          statusCode,
          durationMs: Date.now() - startTime,
        };
      }

      // 3. 401, 403, 405: App is running and actively enforcing endpoint constraints
      if (statusCode === 401 || statusCode === 403 || statusCode === 405) {
        return {
          ready: true,
          statusCode,
          durationMs: Date.now() - startTime,
        };
      }

      // 4. 404: If custom application framework header exists or 3 consecutive 404s observed, mark ready
      if (statusCode === 404) {
        const hasAppHeader = Boolean(headers["x-powered-by"] || headers["server"] || headers["content-type"]);
        consecutive404Count++;
        if (hasAppHeader || consecutive404Count >= 3) {
          return {
            ready: true,
            statusCode,
            durationMs: Date.now() - startTime,
          };
        }
      } else {
        consecutive404Count = 0;
      }
    } catch {
      consecutive404Count = 0;
      // Server not accepting connections yet
    }

    await new Promise((r) => setTimeout(r, intervalMs));
  }

  return {
    ready: false,
    durationMs: Date.now() - startTime,
    error: `Readiness check timed out after ${Math.round(timeoutMs / 1000)}s on port ${hostPort}.`,
  };
}

/**
 * Inspects real-time state of a container (running, exitCode, oomKilled, etc.).
 */
export async function inspectContainerState(
  containerNameOrId: string,
  timeoutMs = DOCKER_INSPECT_TIMEOUT_MS
): Promise<{
  exists: boolean;
  running: boolean;
  exitCode?: number;
  oomKilled?: boolean;
  startedAt?: string;
  finishedAt?: string;
  error?: string;
}> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let isSettled = false;

    const child = spawn("docker", ["inspect", containerNameOrId, "--format", "{{json .State}}"], {
      shell: false,
      windowsHide: true,
    });

    const timer = setTimeout(() => {
      if (!isSettled) {
        isSettled = true;
        if (child.pid) terminateProcessTree(child.pid);
        resolve({ exists: false, running: false, error: "inspect timed out" });
      }
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    child.on("error", (err) => {
      if (!isSettled) {
        isSettled = true;
        clearTimeout(timer);
        resolve({ exists: false, running: false, error: `Docker daemon unavailable: ${err.message}` });
      }
    });

    child.on("close", (code) => {
      if (!isSettled) {
        isSettled = true;
        clearTimeout(timer);
        if (code === 0 && stdout.trim()) {
          try {
            const state = JSON.parse(stdout.trim());
            return resolve({
              exists: true,
              running: Boolean(state.Running),
              exitCode: typeof state.ExitCode === "number" ? state.ExitCode : undefined,
              oomKilled: Boolean(state.OOMKilled),
              startedAt: state.StartedAt,
              finishedAt: state.FinishedAt,
              error: state.Error || undefined,
            });
          } catch {
            return resolve({ exists: true, running: false });
          }
        }

        const errLower = stderr.toLowerCase();
        if (
          errLower.includes("failed to connect") ||
          errLower.includes("cannot connect") ||
          errLower.includes("daemon running") ||
          errLower.includes("error during connect") ||
          errLower.includes("pipe")
        ) {
          return resolve({ exists: false, running: false, error: "Docker daemon unavailable" });
        }

        resolve({ exists: false, running: false });
      }
    });
  });
}

/**
 * Gracefully stops then force-removes a container.
 * Rejects with an error if stopping/removing fails so callers never silently assume success.
 */
export async function stopDockerContainer(
  containerNameOrId: string,
  timeoutSecs = CONTAINER_STOP_TIMEOUT_SECS
): Promise<void> {
  return new Promise((resolve, reject) => {
    let stopStderr = "";
    const stopChild = spawn("docker", ["stop", "-t", String(timeoutSecs), containerNameOrId], {
      shell: false,
      windowsHide: true,
    });

    stopChild.stderr.on("data", (chunk: Buffer) => {
      stopStderr += chunk.toString("utf8");
    });

    const finish = () => {
      let rmStderr = "";
      const rmChild = spawn("docker", ["rm", "-f", containerNameOrId], {
        shell: false,
        windowsHide: true,
      });

      rmChild.stderr.on("data", (chunk: Buffer) => {
        rmStderr += chunk.toString("utf8");
      });

      rmChild.on("close", (rmCode) => {
        // Exit code 0, container not found, or removal already in progress is considered clean removal
        if (
          rmCode === 0 ||
          rmStderr.includes("No such container") ||
          rmStderr.includes("not found") ||
          rmStderr.includes("is already in progress")
        ) {
          resolve();
        } else {
          reject(new Error(`Failed to remove container ${containerNameOrId}: ${rmStderr.trim()}`));
        }
      });

      rmChild.on("error", (err) => {
        reject(new Error(`Failed to spawn docker rm for ${containerNameOrId}: ${err.message}`));
      });
    };

    stopChild.on("close", finish);
    stopChild.on("error", (err) => {
      // Even if stop fails to spawn, attempt rm -f
      console.warn(`[docker.service] Warning during docker stop for ${containerNameOrId}: ${err.message}`);
      finish();
    });
  });
}

/**
 * Retrieves the last N runtime stdout/stderr log lines from a container with token redaction.
 */
export async function getContainerRuntimeLogs(
  containerNameOrId: string,
  tailLines = 200,
  timeoutMs = 5000
): Promise<string[]> {
  return new Promise((resolve) => {
    let output = "";
    let isSettled = false;

    const child = spawn("docker", ["logs", "--tail", String(tailLines), containerNameOrId], {
      shell: false,
      windowsHide: true,
    });

    const timer = setTimeout(() => {
      if (!isSettled) {
        isSettled = true;
        if (child.pid) terminateProcessTree(child.pid);
        resolve([]);
      }
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });

    child.on("error", () => {
      if (!isSettled) {
        isSettled = true;
        clearTimeout(timer);
        resolve([]);
      }
    });

    child.on("close", () => {
      if (!isSettled) {
        isSettled = true;
        clearTimeout(timer);
        const lines = output
          .split("\n")
          .map((line) => sanitizeLogOutput(line))
          .filter((line) => line.trim().length > 0);
        resolve(lines);
      }
    });
  });
}

export interface ManagedContainerInfo {
  containerName: string;
  deploymentId: string;
  state: string;
}

/**
 * Lists all HAVN-managed containers currently tracked by the local Docker daemon.
 * Safely returns [] if Docker is unavailable.
 */
export async function listManagedContainers(
  timeoutMs = DOCKER_INSPECT_TIMEOUT_MS
): Promise<ManagedContainerInfo[]> {
  return new Promise((resolve) => {
    let stdout = "";
    let isSettled = false;

    const child = spawn(
      "docker",
      [
        "ps",
        "-a",
        "--filter", "label=managed-by=havn",
        "--format", "{{.Names}}\t{{.Label \"deployment-id\"}}\t{{.State}}",
      ],
      { shell: false, windowsHide: true }
    );

    const timer = setTimeout(() => {
      if (!isSettled) {
        isSettled = true;
        if (child.pid) terminateProcessTree(child.pid);
        resolve([]);
      }
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });

    child.on("error", () => {
      if (!isSettled) {
        isSettled = true;
        clearTimeout(timer);
        resolve([]);
      }
    });

    child.on("close", (code) => {
      if (!isSettled) {
        isSettled = true;
        clearTimeout(timer);
        if (code !== 0) {
          return resolve([]);
        }
        const containers: ManagedContainerInfo[] = stdout
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean)
          .map((line) => {
            const [containerName = "", deploymentId = "", state = ""] = line.split("\t");
            return { containerName, deploymentId, state };
          })
          .filter((item) => item.containerName.length > 0 && item.deploymentId.length > 0);
        resolve(containers);
      }
    });
  });
}

export interface ManagedImageInfo {
  imageTag: string;
  projectId: string;
  deploymentId: string;
}

/**
 * Lists all HAVN-managed Docker images with explicit project-id and deployment-id labels.
 * Safely returns [] if Docker is unavailable.
 */
export async function listManagedImages(
  timeoutMs = DOCKER_INSPECT_TIMEOUT_MS
): Promise<ManagedImageInfo[]> {
  return new Promise((resolve) => {
    let stdout = "";
    let isSettled = false;

    const child = spawn(
      "docker",
      [
        "images",
        "--filter", "label=managed-by=havn",
        "--format", "{{.Repository}}:{{.Tag}}\t{{.Label \"project-id\"}}\t{{.Label \"deployment-id\"}}",
      ],
      { shell: false, windowsHide: true }
    );

    const timer = setTimeout(() => {
      if (!isSettled) {
        isSettled = true;
        if (child.pid) terminateProcessTree(child.pid);
        resolve([]);
      }
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });

    child.on("error", () => {
      if (!isSettled) {
        isSettled = true;
        clearTimeout(timer);
        resolve([]);
      }
    });

    child.on("close", (code) => {
      if (!isSettled) {
        isSettled = true;
        clearTimeout(timer);
        if (code !== 0) {
          return resolve([]);
        }
        const images: ManagedImageInfo[] = stdout
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean)
          .map((line) => {
            const [imageTag = "", projectId = "", deploymentId = ""] = line.split("\t");
            return { imageTag, projectId, deploymentId };
          })
          .filter(
            (item) =>
              item.imageTag.length > 0 &&
              !item.imageTag.includes("<none>") &&
              item.projectId.length > 0 &&
              item.deploymentId.length > 0
          );
        resolve(images);
      }
    });
  });
}

export interface CleanupProjectContainersResult {
  containerIds: string[];
  failed: Array<{ containerId: string; error: string }>;
}

/**
 * Cleans up all HAVN-managed containers for a given project using bounded concurrency.
 */
export async function cleanupProjectContainers(
  projectId: string,
  options?: {
    listFn?: (projectId: string) => Promise<string[]>;
    stopFn?: (containerId: string) => Promise<void>;
    concurrency?: number;
  }
): Promise<CleanupProjectContainersResult> {
  const listProjectContainers =
    options?.listFn ||
    ((targetProjectId: string) =>
      new Promise<string[]>((resolve) => {
        let stdout = "";
        let isSettled = false;

        const child = spawn(
          "docker",
          [
            "ps",
            "-a",
            "--filter", "label=managed-by=havn",
            "--filter", `label=project-id=${targetProjectId}`,
            "--format", "{{.ID}}",
          ],
          { shell: false, windowsHide: true }
        );

        child.stdout.on("data", (chunk: Buffer) => {
          stdout += chunk.toString("utf8");
        });

        child.on("error", () => {
          if (!isSettled) {
            isSettled = true;
            resolve([]);
          }
        });

        child.on("close", () => {
          if (!isSettled) {
            isSettled = true;
            resolve(
              stdout
                .split("\n")
                .map((s) => s.trim())
                .filter(Boolean)
            );
          }
        });
      }));

  const containerIds = await listProjectContainers(projectId);
  const stopFn = options?.stopFn || stopDockerContainer;
  const concurrency = options?.concurrency ?? DEFAULT_DOCKER_CLEANUP_CONCURRENCY;

  const settled = await runWithConcurrencyLimit(
    containerIds,
    concurrency,
    (cid) => stopFn(cid),
    dockerCleanupLimiter
  );
  const failed: Array<{ containerId: string; error: string }> = [];

  for (let i = 0; i < settled.length; i++) {
    const res = settled[i];
    if (res.status === "rejected") {
      const error = res.reason instanceof Error ? res.reason.message : String(res.reason);
      failed.push({ containerId: containerIds[i], error });
      console.warn(`[DockerCleanup] Failed to stop/remove container ${containerIds[i]} for project ${projectId}: ${error}`);
    }
  }

  return { containerIds, failed };
}
