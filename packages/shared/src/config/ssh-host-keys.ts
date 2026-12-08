import { createHash, createHmac } from "crypto";
import { isIP } from "net";

export const SSH_HOST_KEY_TYPES = [
  "ssh-ed25519",
  "ecdsa-sha2-nistp256",
  "ecdsa-sha2-nistp384",
  "ecdsa-sha2-nistp521",
  "ssh-rsa",
  "sk-ssh-ed25519@openssh.com",
  "sk-ecdsa-sha2-nistp256@openssh.com",
] as const;

export const SFTP_HOST_KEY_CONFLICT_MESSAGE =
  "Set either host_key or known_hosts_file for an SFTP storage, not both";

/**
 * Paths are passed to ssh unquoted inside restic's sftp.command, which splits on whitespace,
 * quotes and backslashes, so such paths cannot be represented.
 */
export const SSH_OPTION_PATH_PATTERN = /^[^\s'"\\]+$/;

const HOSTNAME_PATTERN =
  /^(?=.{1,253}\.?$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*\.?$/;

/** A DNS host name, IPv4 address or IPv6 address without brackets. */
export function isValidSshHost(host: string): boolean {
  return isIP(host) !== 0 || HOSTNAME_PATTERN.test(host);
}

/**
 * An SSH login name that ssh cannot read as an option and that restic's sftp.command
 * splitter passes through intact: no leading "-", whitespace, control characters, quotes,
 * backslashes or "@".
 */
export const SSH_USER_PATTERN = /^[^-\s\x00-\x1f\x7f'"\\@][^\s\x00-\x1f\x7f'"\\@]*$/;

export type SshHostKeyType = (typeof SSH_HOST_KEY_TYPES)[number];

export interface SshHostKey {
  type: SshHostKeyType;
  /** Base64 key blob exactly as it appears in an OpenSSH public key line. */
  key: string;
  /** OpenSSH SHA256 fingerprint, e.g. `SHA256:XqON...`, as printed by `ssh-keygen -lf`. */
  fingerprint: string;
  /** Host field of a known_hosts-style line (`[host]:23 ssh-ed25519 ...`), if the line had one. */
  hostField?: string;
}

export type HostKeyParseResult =
  | { ok: true; keys: SshHostKey[] }
  | { ok: false; error: string };

const HOST_KEY_TYPE_SET: ReadonlySet<string> = new Set(SSH_HOST_KEY_TYPES);
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const FINGERPRINT_PATTERN = /^(?:(?:SHA256|SHA1|MD5):\S+|(?:[0-9a-f]{2}:){15}[0-9a-f]{2})$/i;

function isHostKeyType(value: string | undefined): value is SshHostKeyType {
  return value !== undefined && HOST_KEY_TYPE_SET.has(value);
}

export function sshKeyFingerprint(keyBlob: Buffer): string {
  const digest = createHash("sha256").update(keyBlob).digest("base64").replace(/=+$/, "");
  return `SHA256:${digest}`;
}

function parseHostKeyLine(line: string, label: string): SshHostKey | string {
  const fields = line.split(/\s+/);
  const first = fields[0] ?? "";

  if (FINGERPRINT_PATTERN.test(first)) {
    return (
      `${label} is a fingerprint ("${first}"), but host_key needs the server's full public key. ` +
      `Fetch it with "ssh-keyscan -p <port> -t ed25519 <host>" and compare its fingerprint ` +
      `("ssh-keygen -lf -") against the one your provider publishes.`
    );
  }

  if (first.startsWith("@")) {
    return `${label} uses the known_hosts marker "${first}", which host_key does not support; use known_hosts_file instead`;
  }

  const second = fields[1];
  let type: SshHostKeyType;
  let key: string | undefined;
  let hostField: string | undefined;
  if (isHostKeyType(first)) {
    type = first;
    key = fields[1];
  } else if (isHostKeyType(second)) {
    hostField = first;
    type = second;
    key = fields[2];
  } else {
    return (
      `${label} does not start with a supported key type. ` +
      `Expected "<type> <base64 key>" or "<host> <type> <base64 key>", where type is one of: ${SSH_HOST_KEY_TYPES.join(", ")}`
    );
  }

  if (!key) {
    return `${label} has the key type "${type}" but no key data after it`;
  }

  const blob = Buffer.from(key, "base64");
  if (!BASE64_PATTERN.test(key) || blob.toString("base64") !== key) {
    return `${label} has key data that is not valid base64; copy the whole line from ssh-keyscan`;
  }

  if (blob.length < 4) {
    return `${label} has key data that is too short to be an SSH public key`;
  }

  const nameLength = blob.readUInt32BE(0);
  if (4 + nameLength > blob.length) {
    return `${label} has truncated key data; copy the whole line from ssh-keyscan`;
  }

  const embeddedType = blob.subarray(4, 4 + nameLength).toString("latin1");
  if (embeddedType !== type) {
    return `${label} declares "${type}" but its key data is a "${embeddedType}" key`;
  }

  const parsed: SshHostKey = { type, key, fingerprint: sshKeyFingerprint(blob) };
  if (hostField !== undefined) {
    parsed.hostField = hostField;
  }
  return parsed;
}

/**
 * Parses one or more OpenSSH public key lines. Each line may be a bare public key
 * (`ssh-ed25519 AAAA... comment`) or a line as printed by ssh-keyscan
 * (`[host]:23 ssh-ed25519 AAAA...`). Host fields are kept so that
 * {@link findHostKeyForOtherHost} can check them against the storage. Blank lines and
 * `#` comments are ignored.
 */
export function parseHostKeys(value: string): HostKeyParseResult {
  const lines = value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));

  if (lines.length === 0) {
    return {
      ok: false,
      error: 'host_key is empty; expected an OpenSSH public key line such as "ssh-ed25519 AAAA..."',
    };
  }

  const keys: SshHostKey[] = [];
  for (const [index, line] of lines.entries()) {
    const label = lines.length === 1 ? "host_key" : `host_key line ${index + 1}`;
    const parsed = parseHostKeyLine(line, label);
    if (typeof parsed === "string") {
      return { ok: false, error: parsed };
    }
    keys.push(parsed);
  }

  return { ok: true, keys };
}

/** The host name OpenSSH looks up in known_hosts: `host` on port 22, `[host]:port` otherwise. */
export function knownHostsHostPattern(host: string, port: number): string {
  return port === 22 ? host : `[${host}]:${port}`;
}

export function formatKnownHostsEntries(host: string, port: number, keys: readonly SshHostKey[]): string {
  const pattern = knownHostsHostPattern(host, port);
  return keys.map((key) => `${pattern} ${key.type} ${key.key}\n`).join("");
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .split("")
    .map((char) => {
      if (char === "*") return ".*";
      if (char === "?") return ".";
      return char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    })
    .join("");
  return new RegExp(`^${escaped}$`, "i");
}

function matchesHostPatternList(patternList: string, target: string): boolean {
  let matched = false;
  for (const pattern of patternList.split(",")) {
    if (pattern.startsWith("!")) {
      if (globToRegExp(pattern.slice(1)).test(target)) {
        return false;
      }
    } else if (globToRegExp(pattern).test(target)) {
      matched = true;
    }
  }
  return matched;
}

function matchesHashedHost(hashedField: string, target: string): boolean {
  const [, magic, salt, hash] = hashedField.split("|");
  if (magic !== "1" || !salt || !hash) {
    return false;
  }
  const expected = createHmac("sha1", Buffer.from(salt, "base64")).update(target).digest("base64");
  return expected === hash;
}

/**
 * Reports whether a known_hosts host field (plain, wildcard, negated or hashed) applies to
 * the given host and port. On ports other than 22 OpenSSH looks up `[host]:port` and falls
 * back to the bare host, so either form matches.
 */
export function knownHostsFieldMatches(hostField: string, host: string, port: number): boolean {
  const targets = [knownHostsHostPattern(host, port), host].map((name) => name.toLowerCase());
  return targets.some((target) =>
    hostField.startsWith("|") ? matchesHashedHost(hostField, target) : matchesHostPatternList(hostField, target)
  );
}

/**
 * Returns an error for the first host_key line whose host field names a different host or
 * port, so that a pasted known_hosts file cannot pin other hosts' keys to this storage.
 */
export function findHostKeyForOtherHost(
  keys: readonly SshHostKey[],
  host: string,
  port: number
): string | undefined {
  for (const [index, key] of keys.entries()) {
    if (key.hostField !== undefined && !knownHostsFieldMatches(key.hostField, host, port)) {
      const label = keys.length === 1 ? "host_key" : `host_key line ${index + 1}`;
      return `${label} is for "${key.hostField}", not ${knownHostsHostPattern(host, port)}; remove lines for other hosts`;
    }
  }
  return undefined;
}

/**
 * Reports whether a known_hosts file has a usable entry for the given host and port.
 * On ports other than 22 OpenSSH looks up `[host]:port` and falls back to the bare host,
 * so either form counts. Handles plain, wildcard, negated and hashed host fields, and
 * `@cert-authority` lines. `@revoked` lines never count as an entry.
 */
export function knownHostsHasEntryFor(content: string, host: string, port: number): boolean {
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) {
      continue;
    }

    const fields = line.split(/\s+/);
    let hostField = fields[0];
    if (hostField?.startsWith("@")) {
      if (hostField !== "@cert-authority") {
        continue;
      }
      hostField = fields[1];
    }

    if (!hostField) {
      continue;
    }

    if (knownHostsFieldMatches(hostField, host, port)) {
      return true;
    }
  }

  return false;
}
