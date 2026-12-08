import { Hono } from "hono";
import { cors } from "hono/cors";
import { logger } from "hono/logger";
import { getApiToken, getConfig, getCorsConfig, inspectSftpHostKeyVerification } from "@uni-backups/shared/config";
import { getRedisConnection, closeRedisConnections } from "@uni-backups/shared/redis";
import { initScheduler, stopScheduler } from "./services/scheduler";
import { authMiddleware } from "./security/auth";
import { rateLimitMiddleware } from "./security/rate-limit";
import { isTestEnvironment } from "./runtime";

import authRoutes from "./routes/auth";
import storageRoutes from "./routes/storage";
import jobsRoutes from "./routes/jobs";
import reposRoutes from "./routes/repos";
import restoreRoutes from "./routes/restore";
import scheduleRoutes from "./routes/schedule";
import workersRoutes from "./routes/workers";
import clusterRoutes from "./routes/cluster";

const app = new Hono();

app.use("*", logger());

const corsConfig = getCorsConfig();
if (corsConfig.enabled) {
  app.use(
    "*",
    cors({
      origin: corsConfig.origins,
      credentials: true,
    })
  );
}

app.get("/health", async (c) => {
  try {
    const redis = getRedisConnection();
    await redis.ping();

    return c.json({
      status: "healthy",
      timestamp: new Date().toISOString(),
      redis: "connected",
    });
  } catch (error) {
    return c.json(
      {
        status: "degraded",
        timestamp: new Date().toISOString(),
        redis: "disconnected",
        error: error instanceof Error ? error.message : "Unknown error",
      },
      503
    );
  }
});

app.use("/api/*", rateLimitMiddleware());
app.use("/api/*", authMiddleware());

app.route("/api/auth", authRoutes);
app.route("/api/storage", storageRoutes);
app.route("/api/jobs", jobsRoutes);
app.route("/api/repos", reposRoutes);
app.route("/api/restore", restoreRoutes);
app.route("/api/schedule", scheduleRoutes);
app.route("/api/workers", workersRoutes);
app.route("/api/cluster", clusterRoutes);

app.get("/", (c) => {
  return c.json({
    name: "Uni-Backups API",
    version: "0.2.2",
    endpoints: {
      health: "/health",
      storage: "/api/storage",
      jobs: "/api/jobs",
      repos: "/api/repos",
      restore: "/api/restore",
      schedule: "/api/schedule",
      workers: "/api/workers",
      cluster: "/api/cluster",
    },
  });
});

async function init() {
  console.log("[API] Initializing services...");

  if (!getApiToken() && !isTestEnvironment()) {
    throw new Error(
      "UNI_BACKUPS_API_TOKEN or UNI_BACKUPS_API_TOKEN_FILE must be configured before starting the API"
    );
  }

  try {
    for (const notice of inspectSftpHostKeyVerification(getConfig().storage)) {
      if (notice.level === "warn") {
        console.warn(`[API] ${notice.message}`);
      } else {
        console.log(`[API] ${notice.message}`);
      }
    }
  } catch (error) {
    console.error("[API] Failed to load configuration:", error);
    process.exit(1);
  }

  try {
    const redis = getRedisConnection();
    await redis.ping();
    console.log("[API] Redis connection established");
  } catch (error) {
    console.error("[API] Failed to connect to Redis:", error);
    console.warn("[API] Starting without Redis - some features will be unavailable");
  }

  try {
    await initScheduler();
    console.log("[API] Scheduler initialized");
  } catch (error) {
    console.error("[API] Failed to initialize scheduler:", error);
  }
}

async function shutdown(signal: string) {
  console.log(`[API] Received ${signal}, shutting down gracefully...`);

  try {
    await stopScheduler();
    await closeRedisConnections();
    console.log("[API] Shutdown complete");
  } catch (error) {
    console.error("[API] Error during shutdown:", error);
  }

  process.exit(0);
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

const PORT = 3001;

init().then(() => {
  console.log(`[API] Uni-Backups API starting on port ${PORT}...`);
});

export default {
  port: PORT,
  fetch: app.fetch,
};
