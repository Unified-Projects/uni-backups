import { z } from "zod";
import {
  findHostKeyForOtherHost,
  isValidSshHost,
  parseHostKeys,
  SFTP_HOST_KEY_CONFLICT_MESSAGE,
  SSH_OPTION_PATH_PATTERN,
  SSH_USER_PATTERN,
} from "./ssh-host-keys";

export const StorageType = z.enum(["sftp", "s3", "rest", "local", "rclone"]);
export type StorageType = z.infer<typeof StorageType>;

const ResticStorageMixin = z.object({
  restic_password: z.string().optional(),
  restic_password_file: z.string().optional(),
  cache_dir: z.string().optional(),
});

export const SftpStorageSchema = z.object({
  type: z.literal("sftp"),
  host: z
    .string()
    .refine(isValidSshHost, "host must be a DNS host name, an IPv4 address or an IPv6 address without brackets"),
  port: z.number().default(22),
  user: z
    .string()
    .regex(
      SSH_USER_PATTERN,
      "user must not start with \"-\" or contain whitespace, control characters, quotes, backslashes or \"@\""
    ),
  password: z.string().optional(),
  password_file: z.string().optional(),
  key_file: z.string().optional(),
  path: z.string().default("/"),
  // One or more OpenSSH public key lines for the server; written to a private known_hosts file
  host_key: z
    .string()
    .superRefine((value, ctx) => {
      const parsed = parseHostKeys(value);
      if (!parsed.ok) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: parsed.error });
      }
    })
    .optional(),
  // Path to an OpenSSH known_hosts file mounted into the container
  known_hosts_file: z
    .string()
    .min(1)
    .regex(SSH_OPTION_PATH_PATTERN, "known_hosts_file must be a path without spaces, quotes or backslashes")
    .optional(),
}).merge(ResticStorageMixin).strict();

export const S3StorageSchema = z.object({
  type: z.literal("s3"),
  endpoint: z.string().optional(), // Required for non-AWS S3
  bucket: z.string(),
  region: z.string().default("us-east-1"),
  access_key: z.string().optional(),
  access_key_file: z.string().optional(),
  secret_key: z.string().optional(),
  secret_key_file: z.string().optional(),
  path: z.string().default(""), // Prefix within bucket
}).merge(ResticStorageMixin);

export const RestStorageSchema = z.object({
  type: z.literal("rest"),
  url: z.string(),
  user: z.string().optional(),
  password: z.string().optional(),
  password_file: z.string().optional(),
}).merge(ResticStorageMixin);

export const LocalStorageSchema = z.object({
  type: z.literal("local"),
  path: z.string(),
}).merge(ResticStorageMixin);

export const RCloneStorageSchema = z.object({
  type: z.literal("rclone"),
  remote: z.string(),
  path: z.string().default(""),
  config_file: z.string().optional(),
  config: z.record(z.string(), z.string()).optional(),
}).merge(ResticStorageMixin);

export const StorageConfigSchema = z
  .discriminatedUnion("type", [
    SftpStorageSchema,
    S3StorageSchema,
    RestStorageSchema,
    LocalStorageSchema,
    RCloneStorageSchema,
  ])
  .superRefine((storage, ctx) => {
    if (storage.type !== "sftp" || storage.host_key === undefined) {
      return;
    }

    if (storage.known_hosts_file !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["known_hosts_file"],
        message: SFTP_HOST_KEY_CONFLICT_MESSAGE,
      });
    }

    const parsed = parseHostKeys(storage.host_key);
    const otherHost = parsed.ok ? findHostKeyForOtherHost(parsed.keys, storage.host, storage.port) : undefined;
    if (otherHost !== undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["host_key"], message: otherHost });
    }
  });

export type StorageConfig = z.infer<typeof StorageConfigSchema>;
export type SftpStorage = z.infer<typeof SftpStorageSchema>;
export type S3Storage = z.infer<typeof S3StorageSchema>;
export type RestStorage = z.infer<typeof RestStorageSchema>;
export type LocalStorage = z.infer<typeof LocalStorageSchema>;
export type RCloneStorage = z.infer<typeof RCloneStorageSchema>;

export const JobType = z.enum(["volume", "folder", "postgres", "mariadb", "redis"]);
export type JobType = z.infer<typeof JobType>;

export const RetentionSchema = z.object({
  hourly: z.number().optional(),
  daily: z.number().optional(),
  weekly: z.number().optional(),
  monthly: z.number().optional(),
  yearly: z.number().optional(),
  last: z.number().optional(), // Keep last N snapshots
});
export type Retention = z.infer<typeof RetentionSchema>;

export const RepoNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9._-]*$/,
    "Repo name must start with an alphanumeric character and only contain letters, numbers, dots, underscores, or dashes"
  );

const BaseJobSchema = z.object({
  storage: z.string(),
  repo: RepoNameSchema.optional(),
  schedule: z.string().optional(),
  retention: RetentionSchema.optional(),
  tags: z.array(z.string()).optional(),
  exclude: z.array(z.string()).optional(),
  worker_group: z.string().default("default"),
  priority: z.number().optional(),
  timeout: z.number().optional(),
});

export const FolderJobSchema = BaseJobSchema.extend({
  type: z.enum(["volume", "folder"]),
  source: z.string(),
});

export const PostgresJobSchema = BaseJobSchema.extend({
  type: z.literal("postgres"),
  host: z.string().default("localhost"),
  port: z.number().default(5432),
  database: z.string(),
  user: z.string().default("postgres"),
  password: z.string().optional(),
  password_file: z.string().optional(),
  all_databases: z.boolean().default(false), // Use pg_dumpall instead
});

export const MariadbJobSchema = BaseJobSchema.extend({
  type: z.literal("mariadb"),
  host: z.string().default("localhost"),
  port: z.number().default(3306),
  database: z.string(),
  user: z.string().default("root"),
  password: z.string().optional(),
  password_file: z.string().optional(),
  all_databases: z.boolean().default(false),
});

export const RedisJobSchema = BaseJobSchema.extend({
  type: z.literal("redis"),
  host: z.string().default("localhost"),
  port: z.number().default(6379),
  password: z.string().optional(),
  password_file: z.string().optional(),
  rdb_path: z.string().optional(),
});

export const JobConfigSchema = z.discriminatedUnion("type", [
  FolderJobSchema,
  PostgresJobSchema,
  MariadbJobSchema,
  RedisJobSchema,
]);

export type JobConfig = z.infer<typeof JobConfigSchema>;
export type FolderJob = z.infer<typeof FolderJobSchema>;
export type PostgresJob = z.infer<typeof PostgresJobSchema>;
export type MariadbJob = z.infer<typeof MariadbJobSchema>;
export type RedisJob = z.infer<typeof RedisJobSchema>;

export const WorkerGroupSchema = z.object({
  workers: z.array(z.string()),
  primary: z.string().optional(),
  failover_order: z.array(z.string()).optional(),
  quorum_size: z.number().min(1).default(2), // Votes needed for failover
});
export type WorkerGroup = z.infer<typeof WorkerGroupSchema>;

export const RedisConfigSchema = z.object({
  host: z.string().default("localhost"),
  port: z.number().default(6379),
  password: z.string().optional(),
  password_file: z.string().optional(),
  db: z.number().default(0),
});
export type RedisConfig = z.infer<typeof RedisConfigSchema>;

export const ConfigFileSchema = z.object({
  storage: z.record(z.string(), StorageConfigSchema),
  jobs: z.record(z.string(), JobConfigSchema),
  worker_groups: z.record(z.string(), WorkerGroupSchema).optional(),
  redis: RedisConfigSchema.optional(),
  restic: z.object({
    restic_password: z.string().optional(),
    restic_password_file: z.string().optional(),
    cache_dir: z.string().optional(),
  }).optional(),
});

export type ConfigFile = z.infer<typeof ConfigFileSchema>;

export type NamedStorage = StorageConfig & {
  name: string;
};

export type NamedJob = JobConfig & {
  name: string;
};

export interface RuntimeConfig {
  storage: Map<string, StorageConfig>;
  jobs: Map<string, JobConfig>;
  workerGroups: Map<string, WorkerGroup>;
  redis?: RedisConfig;
  resticPassword?: string;
  resticCacheDir?: string;
}
