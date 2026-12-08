# Changelog

All notable changes to Uni-Backups will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.2.4] - 2026-12-08

### Added

- SFTP storage can verify the server's SSH host key with `host_key` (OpenSSH public key lines, or `host_key_file`) or `known_hosts_file` (a mounted known_hosts file). When either is set, ssh runs with `StrictHostKeyChecking=yes` against that key alone, with `KnownHostsCommand=none`, `VerifyHostKeyDNS=no` and `CheckHostIP=no`
- The API and workers log the pinned fingerprints at start-up and exit on a malformed `host_key`, a `host_key` line for another host, an unreadable `known_hosts_file`, or both options set on one storage

### Changed

- SFTP `host` must be a DNS name or IP address, and `user` must not start with `-` or contain whitespace, control characters, quotes, backslashes or `@`
- SFTP storage entries reject unknown keys, so a misspelt option such as `known_host_file` is a configuration error
- The API now exits at start-up when the configuration cannot be loaded, as the workers already did
- SFTP storage without `host_key` or `known_hosts_file` still connects without verifying the host key and logs a warning at start-up. A future major release will require one of the two options

## [0.2.3] - 2026-10-23

### Security

- Next.js 16.4.2 fixes the critical remote code execution advisories in image optimisation, `use cache` and `next/og` (GHSA-673q-mjm6-r5xr, GHSA-2464-fhr4-w9xw, GHSA-vcvr-r3jv-pc5j, GHSA-2xp9-vwfh-vxw4, CVE-2026-75604)
- protobufjs 7.6.6 fixes arbitrary code execution (CVE-2026-41242) and several denial of service issues
- @grpc/grpc-js 1.14.6, hono 4.13.13, vite 7.3.7 and uuid 11.1.1 pick up high and moderate severity fixes
- Images now build on Node 26, whose bundled npm ships tar 7.5.22, and apply Alpine and Debian security updates at build time

### Changed

- All other dependencies updated to their latest release within the current major version
- Docker images pin pnpm 9.15.9 to match `packageManager`

## [0.2.2] - 2026-04-14

### Added

- Token-based API authentication with `/api/auth/session`, signed admin sessions, and a web sign-in gate
- Environment support for `UNI_BACKUPS_API_TOKEN`, `UNI_BACKUPS_API_TOKEN_FILE`, `UNI_BACKUPS_RESTORE_ROOT`, and `UNI_BACKUPS_SESSION_TTL_MS`
- `rclone` remote metadata in storage API responses
- A dedicated web 404 page

### Fixed

- Job create, update, delete, and manual run flows now recover when the scheduler has not been initialized and return better error details
- Path restores are now constrained to the managed restore root, reject symlink traversal, and clean up terminal/download artifacts on a bounded TTL
- Worker failover now respects configured group membership, preferred primaries, and failover order, and stale Redis group memberships are reconciled
- Config saves now preserve job `password_file` references when the underlying secret value has not changed
- Worker Redis dumps now copy RDB files directly instead of reading them fully into memory

### Changed

- Dashboard, Jobs, Workers, and Restore requests now send auth credentials and surface clearer load or validation errors
- Dashboard recent activity now prefers scheduler history and shows explicit run-status badges
- Restore path targets are now relative to the server-managed restore root instead of arbitrary absolute container paths
- Docker Compose, `.env.example`, README, and deployment docs now require `UNI_BACKUPS_API_TOKEN` for API startup
- Repo names now use stricter validation that allows dots while rejecting invalid leading characters

## [0.2.1] - 2026-03-25

### Fixed

- Snapshot file browser now filters out the parent directory entry itself (restic ls includes the directory being listed as an entry)
- Snapshot file browser now skips snapshot metadata lines (`struct_type: "snapshot"`) that are not file/dir entries
- Prune failures are now logged instead of silently ignored; `prune()` return value is checked for success
- Prune retention policies now group by tags (`--group-by tags`) so retention applies per job/tag rather than per unique host/path

## [0.2.0] - 2026-02-27

### Added

- RClone storage backend support with `type: rclone` in storage config
- Inline rclone config via `config` key/value map (injected as `RCLONE_CONFIG_*` env vars at runtime, no rclone.conf required)
- Per-storage restic password fields: `restic_password`, `restic_password_file`, `cache_dir` on all storage types
- New API endpoints: `GET /jobs/config/dirty` and `POST /jobs/config/save`
- "Save to Config" button in Jobs page when in-memory config has unsaved changes (polls dirty flag every 5 seconds)
- "Use source path" shortcut button on Restore page to auto-populate target path from backup source
- Loading spinners on Save, Delete, Run, and Update buttons during pending mutations
- File browser loading overlay with spinner during directory navigation (preserves current listing while fetching)
- `data-testid` attributes on file browser table and breadcrumb for E2E targeting
- `isConfigDirty()` and `saveConfig()` exported from shared config loader
- Integration test suite for rclone storage backend
- E2E `FileBrowserNavigation Isolation` test suite

### Fixed

- Restore download endpoint: properly converts Node.js `ReadableStream` to Web `ReadableStream` via `Readable.toWeb()`
- API no longer returns HTTP 500 when no global restic password is configured; storage-level password is used as fallback
- Archive cleanup delay increased from 1 minute to 5 minutes to accommodate large downloads

### Changed

- `restic.password` renamed to `restic.restic_password` in `backups.yml`
- `restic.password_file` renamed to `restic.restic_password_file` in `backups.yml`
- Repo stats timeout (`REPO_TIMEOUT_MS`) increased from 4 seconds to 150 seconds
- API client fetch timeout increased to 150 seconds via `AbortController`
- Snapshot timestamps now show time of day (`toLocaleString()` instead of `toLocaleDateString()`)
- `rclone` added to Dockerfile installs for API, worker, and test images

## [0.1.2] - 2026-02-26

### Fixed

- Snapshot listing now correctly parses restic JSON array output
- Empty repositories now return empty snapshot list instead of error
- Scheduler now uses unique keys to allow multiple jobs with the same cron pattern
- Fixed job naming consistency (using hyphen instead of colon)
- Job status now correctly shows "completed" in addition to "success"
- Added "pending" status support for scheduled jobs
- File browser now filters out entries with empty names or invalid dates
- Restore page now pre-populates target path from URL parameters

### Added

- E2E test for multiple backup runs accumulating snapshots
- URL pre-population for restore page path parameter

### Changed

- Relaxed chaos test assertion for packet loss scenarios

## [0.1.1] - 2026-02-25

### Fixed

- Jobs now correctly show as "completed" (or "success") instead of always marked as "failed"
- Schedule page now displays job names and error messages in recent runs table
- Workers page now uses configured API URL instead of hardcoded localhost:3001
- Restore page now uses configured API URL instead of hardcoded localhost:3001
- Snapshot browser now displays error messages when file listing fails

## [0.1.0] - 2026-02-17

### Added

- Initial release of Uni-Backups
- Core backup management using restic
- Volume backup support for Docker volumes
- Database backup support (PostgreSQL, MySQL/MariaDB)
- Multi-backend storage support (SFTP, S3-compatible, Azure, GCS, B2, REST)
- Scheduled backup jobs with cron expressions
- Retention policy management (daily, weekly, monthly, yearly)
- Web interface for backup management
- REST API for programmatic access
- Worker service for running backup jobs
- Docker-based development environment
- Turborepo monorepo setup
- Comprehensive test suite (unit, integration, system, e2e, chaos)
- Backup restore functionality
- Backup job history and status tracking

### Docker Images

- `uni-backups-console` - Web interface
- `uni-backups-controller` - API server
- `uni-backups-worker` - Backup worker
