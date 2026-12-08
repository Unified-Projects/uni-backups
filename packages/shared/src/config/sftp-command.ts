import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { createHash, randomBytes } from "crypto";
import { posix } from "path";
import type { SftpStorage, StorageConfig } from "./types";
import {
  findHostKeyForOtherHost,
  formatKnownHostsEntries,
  isValidSshHost,
  knownHostsHasEntryFor,
  knownHostsHostPattern,
  parseHostKeys,
  SFTP_HOST_KEY_CONFLICT_MESSAGE,
  SSH_OPTION_PATH_PATTERN,
  SSH_USER_PATTERN,
  type SshHostKey,
} from "./ssh-host-keys";

export type SftpHostKeyVerification =
  | { mode: "host-key"; keys: SshHostKey[] }
  | { mode: "known-hosts-file"; path: string }
  | { mode: "unverified" };

export interface SftpCommandOptions {
  /** Directory under which the generated known_hosts file for a pinned host_key is written. */
  tempDir: string;
}

export interface SftpHostKeyNotice {
  storage: string;
  level: "info" | "warn";
  message: string;
}

function sftpPort(storage: SftpStorage): number {
  return storage.port || 22;
}

export function getSftpHostKeyVerification(storage: SftpStorage): SftpHostKeyVerification {
  if (storage.host_key !== undefined && storage.known_hosts_file !== undefined) {
    throw new Error(SFTP_HOST_KEY_CONFLICT_MESSAGE);
  }

  if (storage.host_key !== undefined) {
    const parsed = parseHostKeys(storage.host_key);
    if (!parsed.ok) {
      throw new Error(parsed.error);
    }
    const otherHost = findHostKeyForOtherHost(parsed.keys, storage.host, sftpPort(storage));
    if (otherHost !== undefined) {
      throw new Error(otherHost);
    }
    return { mode: "host-key", keys: parsed.keys };
  }

  if (storage.known_hosts_file !== undefined) {
    if (!SSH_OPTION_PATH_PATTERN.test(storage.known_hosts_file)) {
      throw new Error(`known_hosts_file "${storage.known_hosts_file}" must not contain spaces or quote characters`);
    }
    return { mode: "known-hosts-file", path: storage.known_hosts_file };
  }

  return { mode: "unverified" };
}

/**
 * Creates the directory if needed and checks that it is a real directory, not a symlink,
 * owned by the current user (where the platform reports uids), before restricting it to 0700.
 */
function ensurePrivateDirectory(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });

  const stats = lstatSync(dir);
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(`Refusing to write known_hosts files to ${dir}: it is not a directory`);
  }

  const uid = process.getuid?.();
  if (uid !== undefined && stats.uid !== uid) {
    throw new Error(`Refusing to write known_hosts files to ${dir}: it is owned by uid ${stats.uid}, not ${uid}`);
  }

  chmodSync(dir, 0o700);
}

/**
 * Writes a known_hosts file holding only the pinned keys for this storage's host and port,
 * readable by the current user alone. The file name is derived from its content, so
 * concurrent callers with the same pin share one file, and it is replaced atomically.
 */
export function writePinnedKnownHostsFile(
  storage: SftpStorage,
  keys: readonly SshHostKey[],
  tempDir: string
): string {
  const content = formatKnownHostsEntries(storage.host, sftpPort(storage), keys);
  const dir = posix.join(tempDir, "ssh");

  if (!SSH_OPTION_PATH_PATTERN.test(dir)) {
    throw new Error(
      `Cannot pass known_hosts files under "${dir}" to ssh; set UNI_BACKUPS_TEMP_DIR to a path without spaces, quotes or backslashes`
    );
  }

  ensurePrivateDirectory(dir);

  const digest = createHash("sha256").update(content).digest("hex").slice(0, 16);
  const filePath = posix.join(dir, `known_hosts-${digest}`);

  if (existsSync(filePath) && readFileSync(filePath, "utf-8") === content) {
    chmodSync(filePath, 0o600);
    return filePath;
  }

  const stagingPath = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}`;
  writeFileSync(stagingPath, content, { mode: 0o600 });
  chmodSync(stagingPath, 0o600);
  renameSync(stagingPath, filePath);
  return filePath;
}

function strictHostKeyOptions(knownHostsFile: string): string[] {
  return [
    "-o StrictHostKeyChecking=yes",
    `-o UserKnownHostsFile=${knownHostsFile}`,
    "-o GlobalKnownHostsFile=/dev/null",
    "-o KnownHostsCommand=none",
    "-o UpdateHostKeys=no",
    "-o VerifyHostKeyDNS=no",
    "-o CheckHostIP=no",
  ];
}

/**
 * Builds the ssh command restic runs through `-o sftp.command=...`.
 *
 * With host_key or known_hosts_file set, ssh only accepts the pinned keys. Without either,
 * ssh accepts any host key, which leaves the connection open to interception.
 */
export function buildSftpCommand(storage: SftpStorage, options: SftpCommandOptions): string {
  if (!isValidSshHost(storage.host)) {
    throw new Error(`SFTP host "${storage.host}" is not a valid host name or IP address`);
  }
  if (!SSH_USER_PATTERN.test(storage.user)) {
    throw new Error(`SFTP user "${storage.user}" cannot be passed to ssh safely`);
  }

  const verification = getSftpHostKeyVerification(storage);
  const parts = ["ssh", `-p ${sftpPort(storage)}`];

  switch (verification.mode) {
    case "host-key":
      parts.push(...strictHostKeyOptions(writePinnedKnownHostsFile(storage, verification.keys, options.tempDir)));
      break;
    case "known-hosts-file":
      parts.push(...strictHostKeyOptions(verification.path));
      break;
    case "unverified":
      parts.push("-o StrictHostKeyChecking=no", "-o UserKnownHostsFile=/dev/null");
      break;
  }

  if (storage.key_file) {
    parts.push(`-i '${storage.key_file}'`);
  }

  parts.push(`${storage.user}@${storage.host}`, "-s sftp");
  return parts.join(" ");
}

/**
 * Checks host key verification for every SFTP storage once at start-up. Throws when a
 * storage's settings are unusable; returns notices for the caller to log otherwise.
 */
export function inspectSftpHostKeyVerification(
  storages: ReadonlyMap<string, StorageConfig>
): SftpHostKeyNotice[] {
  const notices: SftpHostKeyNotice[] = [];

  for (const [name, storage] of storages) {
    if (storage.type !== "sftp") {
      continue;
    }

    const target = knownHostsHostPattern(storage.host, sftpPort(storage));
    let verification: SftpHostKeyVerification;
    try {
      verification = getSftpHostKeyVerification(storage);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`SFTP storage "${name}": ${reason}`);
    }

    switch (verification.mode) {
      case "host-key": {
        const pins = verification.keys.map((key) => `${key.type} ${key.fingerprint}`).join(", ");
        notices.push({
          storage: name,
          level: "info",
          message: `SFTP storage "${name}" pins the host key for ${target}: ${pins}`,
        });
        break;
      }

      case "known-hosts-file": {
        let content: string;
        try {
          content = readFileSync(verification.path, "utf-8");
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          throw new Error(`SFTP storage "${name}": cannot read known_hosts_file ${verification.path}: ${reason}`);
        }

        if (knownHostsHasEntryFor(content, storage.host, sftpPort(storage))) {
          notices.push({
            storage: name,
            level: "info",
            message: `SFTP storage "${name}" verifies ${target} against ${verification.path}`,
          });
        } else {
          notices.push({
            storage: name,
            level: "warn",
            message:
              `SFTP storage "${name}": ${verification.path} has no entry for ${target}, so ssh will refuse to connect. ` +
              `Add the output of "ssh-keyscan -p ${sftpPort(storage)} ${storage.host}" after checking its fingerprint.`,
          });
        }
        break;
      }

      case "unverified":
        notices.push({
          storage: name,
          level: "warn",
          message:
            `SFTP storage "${name}" does not verify the host key of ${target}, so backup traffic is open to interception. ` +
            `Set host_key or known_hosts_file; a future major release will require one.`,
        });
        break;
    }
  }

  return notices;
}
