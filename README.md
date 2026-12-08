<p align="center">
  <img src=".github/readme-banner.svg" alt="Uni-Backups" width="800"/>
</p>

<p align="center">
  <a href="https://github.com/unified-projects/uni-backups/actions/workflows/test.yml">
    <img src="https://github.com/unified-projects/uni-backups/actions/workflows/test.yml/badge.svg" alt="Test Suite"/>
  </a>
  <a href="https://github.com/unified-projects/uni-backups/releases/latest">
    <img src="https://img.shields.io/github/v/release/unified-projects/uni-backups?style=flat-square" alt="Release"/>
  </a>
  <img src="https://img.shields.io/github/v/tag/unified-projects/uni-backups?label=version" alt="Version"/>
</p>

---

Backup management with restic. Volumes, databases, scheduled jobs, retention policies, multi-backend storage.

## Run

```bash
cp .env.example .env
cp config/backups.example.yml config/backups.yml
# Edit .env and set UNI_BACKUPS_API_TOKEN before starting
docker compose up -d
```

Available at `http://localhost`.

## Config

**.env**
```bash
UNI_BACKUPS_RESTIC_PASSWORD=your-secure-password
UNI_BACKUPS_API_TOKEN=replace-with-a-long-random-token
```

**config/backups.yml**
```yaml
storage:
  hetzner:
    type: sftp
    host: uXXXXXX.your-storagebox.de
    port: 23
    user: uXXXXXX
    # key_file: /run/secrets/storagebox_id_ed25519  # SSH private key path
    password_file: /run/secrets/storagebox_password
    known_hosts_file: /run/secrets/storagebox_known_hosts  # or host_key: "<ssh-keyscan line>"
    path: /backups

jobs:
  app-data:
    type: volume
    source: /var/lib/docker/volumes/myapp_data/_data
    storage: hetzner
    repo: app-volumes
    schedule: "0 2 * * *"
    retention:
      daily: 7
      weekly: 4
      monthly: 12

  postgres:
    type: postgres
    host: postgres
    database: myapp
    user: postgres
    password_file: /run/secrets/pg_password
    storage: hetzner
    repo: databases
    schedule: "0 */4 * * *"
```

### SFTP host key verification

Set `host_key` or `known_hosts_file` on every SFTP storage so ssh only connects to the server you expect. Without either, host keys are not verified and the API and workers log a warning at start-up; a future major release will require one. For a Hetzner Storage Box, fetch the key and compare its fingerprint with the one Hetzner publishes:

```bash
ssh-keyscan -p 23 -t ed25519 uXXXXXX.your-storagebox.de > secrets/storagebox_known_hosts
ssh-keygen -lf secrets/storagebox_known_hosts
# 256 SHA256:XqONwb1S0zuj5A1CDxpOSuD2hnAArV1A3wKY7Z3sdgM [uXXXXXX.your-storagebox.de]:23 (ED25519)
```

Mount that file and set `known_hosts_file`, or paste the key line into `host_key`. See [Host key verification](docs/DEPLOYMENT.md#host-key-verification) for details.

## Docker Images

- `uni-backups-console` - Web interface
- `uni-backups-controller` - API server
- `uni-backups-worker` - Backup worker

## Test

```bash
pnpm test:docker:up
pnpm test:docker:run
pnpm test:docker:down
```

## License

AGPL-3.0 - See [LICENSE](LICENSE)
