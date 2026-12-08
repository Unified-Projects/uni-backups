import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  findHostKeyForOtherHost,
  formatKnownHostsEntries,
  knownHostsHasEntryFor,
  knownHostsHostPattern,
  parseHostKeys,
  SSH_HOST_KEY_TYPES,
} from "../ssh-host-keys";
import {
  buildSftpCommand,
  getSftpHostKeyVerification,
  inspectSftpHostKeyVerification,
  writePinnedKnownHostsFile,
} from "../sftp-command";
import { ConfigFileSchema, SftpStorageSchema, StorageConfigSchema, type SftpStorage, type StorageConfig } from "../types";

// Generated with ssh-keygen; fingerprints are as printed by `ssh-keygen -lf`.
const ED25519_KEY = "AAAAC3NzaC1lZDI1NTE5AAAAIDrGmNsZoopunL77Xjju8BBzpppUVTuOib8gvnYmd4im";
const ED25519_FINGERPRINT = "SHA256:isyLPZ8yg1PB8FAjCnewU5FRlHbFPfBg1Xd1VbBbnMg";
const ECDSA_KEY =
  "AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBJRrn6GsIP5GwbL79D7g3lvWBjpQO/pCXRyYdbGi0/37EDHAdeoBa1vVjfXJytnCt7GOOY52v8S/76kRgGjBX5U=";
const ECDSA_FINGERPRINT = "SHA256:x5qyiXfHKc/dST0Mcss1h2ElZdGYT8xjhQ7idrI6ChQ";
// `ssh-keygen -H` output for "[example.com]:23" with ED25519_KEY.
const HASHED_EXAMPLE_PORT_23 = `|1|AT9bHk70nUGeyeynsxwlzkFSLVs=|1YNdgpGxmyGkKnewyRgrAAZWGDw= ssh-ed25519 ${ED25519_KEY}`;

const HOST = "u123456.your-storagebox.de";

function sftpStorage(overrides: Partial<SftpStorage> = {}): SftpStorage {
  return {
    type: "sftp",
    host: HOST,
    port: 23,
    user: "u123456",
    path: "/backups",
    ...overrides,
  };
}

function expectParseError(value: string, pattern: RegExp): void {
  const result = parseHostKeys(value);
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.error).toMatch(pattern);
  }
}

describe("parseHostKeys", () => {
  it("parses a bare public key line and computes its SHA256 fingerprint", () => {
    const result = parseHostKeys(`ssh-ed25519 ${ED25519_KEY} fixture`);
    expect(result).toEqual({
      ok: true,
      keys: [{ type: "ssh-ed25519", key: ED25519_KEY, fingerprint: ED25519_FINGERPRINT }],
    });
  });

  it("accepts ssh-keyscan output, keeping the host field and skipping comments and blank lines", () => {
    const keyscan = [
      `# ${HOST}:23 SSH-2.0-OpenSSH_9.6`,
      `[${HOST}]:23 ssh-ed25519 ${ED25519_KEY}`,
      "",
      `[${HOST}]:23 ecdsa-sha2-nistp256 ${ECDSA_KEY}`,
    ].join("\r\n");

    const result = parseHostKeys(keyscan);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.keys.map((key) => [key.type, key.fingerprint, key.hostField])).toEqual([
        ["ssh-ed25519", ED25519_FINGERPRINT, `[${HOST}]:23`],
        ["ecdsa-sha2-nistp256", ECDSA_FINGERPRINT, `[${HOST}]:23`],
      ]);
    }
  });

  it("lists the supported key types", () => {
    expect(SSH_HOST_KEY_TYPES).toContain("ssh-ed25519");
    expect(SSH_HOST_KEY_TYPES).toContain("ssh-rsa");
  });

  it("rejects an empty value", () => {
    expectParseError("  \n# only a comment\n", /host_key is empty/);
  });

  it("rejects a fingerprint and explains how to obtain the key", () => {
    expectParseError(
      "SHA256:XqONwb1S0zuj5A1CDxpOSuD2hnAArV1A3wKY7Z3sdgM",
      /is a fingerprint .*needs the server's full public key.*ssh-keyscan/
    );
    expectParseError("MD5:16:27:ac:a5:76:28:2d:36:63:1b:56:4d:eb:df:a6:48", /is a fingerprint/);
    expectParseError("16:27:ac:a5:76:28:2d:36:63:1b:56:4d:eb:df:a6:48", /is a fingerprint/);
  });

  it("rejects known_hosts markers", () => {
    expectParseError(`@cert-authority *.example.com ssh-ed25519 ${ED25519_KEY}`, /use known_hosts_file instead/);
  });

  it("rejects unknown key types", () => {
    expectParseError(`ssh-dss ${ED25519_KEY}`, /does not start with a supported key type/);
  });

  it("rejects a key type with no key data", () => {
    expectParseError("ssh-ed25519", /no key data/);
  });

  it("rejects invalid base64", () => {
    expectParseError("ssh-ed25519 not*base64", /not valid base64/);
    expectParseError(`ssh-ed25519 ${ED25519_KEY.slice(0, -1)}`, /not valid base64/);
  });

  it("rejects truncated key data", () => {
    expectParseError("ssh-ed25519 AAAAC3Nz", /truncated key data/);
    expectParseError("ssh-ed25519 AAA=", /too short/);
  });

  it("rejects key data whose embedded type does not match the declared type", () => {
    expectParseError(`ssh-rsa ${ED25519_KEY}`, /declares "ssh-rsa" but its key data is a "ssh-ed25519" key/);
  });

  it("numbers the failing line when several are given", () => {
    expectParseError(`ssh-ed25519 ${ED25519_KEY}\nssh-ed25519 broken`, /^host_key line 2 /);
  });
});

describe("known_hosts helpers", () => {
  it("uses the bare host on port 22 and [host]:port elsewhere", () => {
    expect(knownHostsHostPattern(HOST, 22)).toBe(HOST);
    expect(knownHostsHostPattern(HOST, 23)).toBe(`[${HOST}]:23`);
  });

  it("formats one entry per key", () => {
    const parsed = parseHostKeys(`ssh-ed25519 ${ED25519_KEY}\necdsa-sha2-nistp256 ${ECDSA_KEY}`);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(formatKnownHostsEntries(HOST, 23, parsed.keys)).toBe(
        `[${HOST}]:23 ssh-ed25519 ${ED25519_KEY}\n[${HOST}]:23 ecdsa-sha2-nistp256 ${ECDSA_KEY}\n`
      );
    }
  });

  it("finds [host]:port entries only for that port", () => {
    const content = `[${HOST}]:23 ssh-ed25519 ${ED25519_KEY}\n`;
    expect(knownHostsHasEntryFor(content, HOST, 23)).toBe(true);
    expect(knownHostsHasEntryFor(content, HOST, 22)).toBe(false);
    expect(knownHostsHasEntryFor(`[${HOST}]:2222 ssh-ed25519 ${ED25519_KEY}\n`, HOST, 23)).toBe(false);
  });

  it("accepts a bare host entry on any port, as OpenSSH falls back to it", () => {
    expect(knownHostsHasEntryFor(`${HOST} ssh-ed25519 ${ED25519_KEY}\n`, HOST, 23)).toBe(true);
    expect(knownHostsHasEntryFor(`other.example ssh-ed25519 ${ED25519_KEY}\n`, HOST, 23)).toBe(false);
  });

  it("matches comma-separated, wildcard and case-insensitive patterns", () => {
    expect(knownHostsHasEntryFor(`other.example,[*.YOUR-STORAGEBOX.DE]:23 ssh-ed25519 ${ED25519_KEY}`, HOST, 23)).toBe(
      true
    );
    expect(knownHostsHasEntryFor(`[u12345?.your-storagebox.de]:23 ssh-ed25519 ${ED25519_KEY}`, HOST, 23)).toBe(true);
  });

  it("honours negated patterns", () => {
    const content = `[*.your-storagebox.de]:23,![${HOST}]:23 ssh-ed25519 ${ED25519_KEY}`;
    expect(knownHostsHasEntryFor(content, HOST, 23)).toBe(false);
  });

  it("matches hashed host names", () => {
    expect(knownHostsHasEntryFor(HASHED_EXAMPLE_PORT_23, "example.com", 23)).toBe(true);
    expect(knownHostsHasEntryFor(HASHED_EXAMPLE_PORT_23, "example.com", 22)).toBe(false);
  });

  it("counts @cert-authority lines but not @revoked lines", () => {
    expect(knownHostsHasEntryFor(`@cert-authority [${HOST}]:23 ssh-ed25519 ${ED25519_KEY}`, HOST, 23)).toBe(true);
    expect(knownHostsHasEntryFor(`@revoked [${HOST}]:23 ssh-ed25519 ${ED25519_KEY}`, HOST, 23)).toBe(false);
  });
});

describe("findHostKeyForOtherHost", () => {
  function keysOf(value: string) {
    const parsed = parseHostKeys(value);
    if (!parsed.ok) throw new Error(parsed.error);
    return parsed.keys;
  }

  it("accepts bare keys and lines for the storage's host and port", () => {
    const keys = keysOf(
      [
        `ssh-ed25519 ${ED25519_KEY}`,
        `[${HOST}]:23 ssh-ed25519 ${ED25519_KEY}`,
        `${HOST} ecdsa-sha2-nistp256 ${ECDSA_KEY}`,
        `[*.your-storagebox.de]:23 ssh-ed25519 ${ED25519_KEY}`,
      ].join("\n")
    );
    expect(findHostKeyForOtherHost(keys, HOST, 23)).toBeUndefined();
  });

  it("checks hashed host fields", () => {
    const keys = keysOf(HASHED_EXAMPLE_PORT_23);
    expect(findHostKeyForOtherHost(keys, "example.com", 23)).toBeUndefined();
    expect(findHostKeyForOtherHost(keys, HOST, 23)).toMatch(/^host_key is for "\|1\|/);
  });

  it("rejects a known_hosts file holding other hosts' keys", () => {
    const keys = keysOf(
      [
        `[${HOST}]:23 ssh-ed25519 ${ED25519_KEY}`,
        `github.com ssh-ed25519 ${ED25519_KEY}`,
        `[other.your-storagebox.de]:23 ecdsa-sha2-nistp256 ${ECDSA_KEY}`,
      ].join("\n")
    );
    expect(findHostKeyForOtherHost(keys, HOST, 23)).toBe(
      `host_key line 2 is for "github.com", not [${HOST}]:23; remove lines for other hosts`
    );
  });

  it("rejects a line for the same host on another port", () => {
    const keys = keysOf(`[${HOST}]:2222 ssh-ed25519 ${ED25519_KEY}`);
    expect(findHostKeyForOtherHost(keys, HOST, 23)).toMatch(/is for "\[.*\]:2222", not \[.*\]:23/);
  });
});

describe("SFTP host key schema", () => {
  it("accepts host_key", () => {
    const result = SftpStorageSchema.parse(sftpStorage({ host_key: `ssh-ed25519 ${ED25519_KEY}` }));
    expect(result.host_key).toBe(`ssh-ed25519 ${ED25519_KEY}`);
  });

  it("accepts known_hosts_file", () => {
    const result = SftpStorageSchema.parse(sftpStorage({ known_hosts_file: "/run/secrets/known_hosts" }));
    expect(result.known_hosts_file).toBe("/run/secrets/known_hosts");
  });

  it("leaves both unset by default", () => {
    const result = SftpStorageSchema.parse({ type: "sftp", host: HOST, user: "u123456" });
    expect(result.host_key).toBeUndefined();
    expect(result.known_hosts_file).toBeUndefined();
  });

  it("reports why a host_key is invalid", () => {
    const result = SftpStorageSchema.safeParse(
      sftpStorage({ host_key: "SHA256:XqONwb1S0zuj5A1CDxpOSuD2hnAArV1A3wKY7Z3sdgM" })
    );
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.path).toEqual(["host_key"]);
      expect(result.error.issues[0]?.message).toMatch(/is a fingerprint/);
    }
  });

  it.each(["", "/run/secrets/known hosts", "/run/secrets/'known_hosts'", 'C:\\known_hosts'])(
    "rejects the known_hosts_file path %j",
    (path) => {
      expect(SftpStorageSchema.safeParse(sftpStorage({ known_hosts_file: path })).success).toBe(false);
    }
  );

  it("rejects host_key and known_hosts_file together", () => {
    const result = StorageConfigSchema.safeParse(
      sftpStorage({ host_key: `ssh-ed25519 ${ED25519_KEY}`, known_hosts_file: "/run/secrets/known_hosts" })
    );
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.path).toEqual(["known_hosts_file"]);
      expect(result.error.issues[0]?.message).toBe(
        "Set either host_key or known_hosts_file for an SFTP storage, not both"
      );
    }
  });

  it("reports the storage name in config file errors", () => {
    const result = ConfigFileSchema.safeParse({
      storage: { storagebox: sftpStorage({ host_key: "ssh-ed25519" }) },
      jobs: {},
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.path).toEqual(["storage", "storagebox", "host_key"]);
    }
  });

  it("rejects host_key lines for another host", () => {
    const result = StorageConfigSchema.safeParse(
      sftpStorage({ host_key: `[${HOST}]:23 ssh-ed25519 ${ED25519_KEY}\nevil.example ssh-ed25519 ${ED25519_KEY}` })
    );
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.path).toEqual(["host_key"]);
      expect(result.error.issues[0]?.message).toMatch(/line 2 is for "evil.example"/);
    }
  });

  it("rejects unknown keys such as misspelt options", () => {
    const result = StorageConfigSchema.safeParse({ ...sftpStorage(), known_host_file: "/run/secrets/known_hosts" });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.code).toBe("unrecognized_keys");
      expect(result.error.issues[0]?.message).toContain("known_host_file");
    }
  });

  it.each(["-oProxyCommand=touch /tmp/x", "u123456 -v", "u1'x", "a@b", "tab\tuser", ""])(
    "rejects the user %j",
    (user) => {
      expect(SftpStorageSchema.safeParse(sftpStorage({ user })).success).toBe(false);
    }
  );

  it.each(["u123456-sub1", "backup_user", "svc.backup"])("accepts the user %j", (user) => {
    expect(SftpStorageSchema.parse(sftpStorage({ user })).user).toBe(user);
  });

  it("still parses other storage types through the refined union", () => {
    expect(StorageConfigSchema.parse({ type: "local", path: "/backups" }).type).toBe("local");
  });
});

describe("SFTP command construction", () => {
  let tempDir: string;

  beforeEach(() => {
    // restic splits sftp.command on backslashes, so use forward slashes on every platform.
    tempDir = mkdtempSync(join(tmpdir(), "uni-backups-ssh-")).replace(/\\/g, "/");
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("keeps the unverified behaviour when nothing is pinned", () => {
    const command = buildSftpCommand(sftpStorage({ key_file: "/run/secrets/id_ed25519" }), { tempDir });
    expect(command.split(" ")).toEqual([
      "ssh",
      "-p",
      "23",
      "-o",
      "StrictHostKeyChecking=no",
      "-o",
      "UserKnownHostsFile=/dev/null",
      "-i",
      "'/run/secrets/id_ed25519'",
      `u123456@${HOST}`,
      "-s",
      "sftp",
    ]);
  });

  it("verifies against a mounted known_hosts_file", () => {
    const command = buildSftpCommand(sftpStorage({ known_hosts_file: "/run/secrets/storagebox_known_hosts" }), {
      tempDir,
    });
    expect(command.split(" ")).toEqual([
      "ssh",
      "-p",
      "23",
      "-o",
      "StrictHostKeyChecking=yes",
      "-o",
      "UserKnownHostsFile=/run/secrets/storagebox_known_hosts",
      "-o",
      "GlobalKnownHostsFile=/dev/null",
      "-o",
      "KnownHostsCommand=none",
      "-o",
      "UpdateHostKeys=no",
      "-o",
      "VerifyHostKeyDNS=no",
      "-o",
      "CheckHostIP=no",
      `u123456@${HOST}`,
      "-s",
      "sftp",
    ]);
  });

  it("writes host_key to a private known_hosts file and verifies against it", () => {
    const command = buildSftpCommand(sftpStorage({ host_key: `ssh-ed25519 ${ED25519_KEY} storagebox` }), { tempDir });

    const knownHostsOption = command.split(" ").find((part) => part.startsWith("UserKnownHostsFile="));
    const knownHostsPath = knownHostsOption?.slice("UserKnownHostsFile=".length) ?? "";
    expect(knownHostsPath.startsWith(`${tempDir}/ssh/known_hosts-`)).toBe(true);
    expect(command).toContain("-o StrictHostKeyChecking=yes");
    expect(command).not.toContain("StrictHostKeyChecking=no");
    expect(command).not.toContain("/dev/null -o UserKnownHostsFile");
    expect(readFileSync(knownHostsPath, "utf-8")).toBe(`[${HOST}]:23 ssh-ed25519 ${ED25519_KEY}\n`);

    if (process.platform !== "win32") {
      expect(statSync(knownHostsPath).mode & 0o777).toBe(0o600);
      expect(statSync(`${tempDir}/ssh`).mode & 0o777).toBe(0o700);
    }
  });

  it("puts the strict options before any key option so ssh's first-wins rule keeps them", () => {
    const command = buildSftpCommand(
      sftpStorage({ host_key: `ssh-ed25519 ${ED25519_KEY}`, key_file: "/run/secrets/id_ed25519" }),
      { tempDir }
    );
    expect(command.indexOf("StrictHostKeyChecking=yes")).toBeLessThan(command.indexOf("-i "));
    expect(command.match(/StrictHostKeyChecking/g)).toHaveLength(1);
    expect(command.match(/UserKnownHostsFile/g)).toHaveLength(1);
  });

  it("uses the bare host name for port 22", () => {
    const storage = sftpStorage({ port: 22, host_key: `ssh-ed25519 ${ED25519_KEY}` });
    const path = writePinnedKnownHostsFile(storage, [
      { type: "ssh-ed25519", key: ED25519_KEY, fingerprint: ED25519_FINGERPRINT },
    ], tempDir);
    expect(readFileSync(path, "utf-8")).toBe(`${HOST} ssh-ed25519 ${ED25519_KEY}\n`);
  });

  it("reuses the same file for the same pin and replaces tampered content", () => {
    const storage = sftpStorage({ host_key: `ssh-ed25519 ${ED25519_KEY}` });
    const keys = [{ type: "ssh-ed25519" as const, key: ED25519_KEY, fingerprint: ED25519_FINGERPRINT }];

    const first = writePinnedKnownHostsFile(storage, keys, tempDir);
    writeFileSync(first, `[${HOST}]:23 ssh-ed25519 ${ECDSA_KEY}\n`);
    const second = writePinnedKnownHostsFile(storage, keys, tempDir);

    expect(second).toBe(first);
    expect(readFileSync(second, "utf-8")).toBe(`[${HOST}]:23 ssh-ed25519 ${ED25519_KEY}\n`);
  });

  it("refuses a temp directory that restic cannot pass to ssh without creating it", () => {
    const storage = sftpStorage({ host_key: `ssh-ed25519 ${ED25519_KEY}` });
    const spaced = `${tempDir}/with space`;
    expect(() => buildSftpCommand(storage, { tempDir: spaced })).toThrow(/UNI_BACKUPS_TEMP_DIR/);
    expect(existsSync(spaced)).toBe(false);
  });

  it("refuses a known_hosts directory that is not a directory", () => {
    writeFileSync(`${tempDir}/ssh`, "not a directory");
    const storage = sftpStorage({ host_key: `ssh-ed25519 ${ED25519_KEY}` });
    expect(() => buildSftpCommand(storage, { tempDir })).toThrow();
  });

  it.skipIf(process.platform === "win32")("refuses a known_hosts directory that is a symlink", () => {
    mkdirSync(`${tempDir}/elsewhere`);
    symlinkSync(`${tempDir}/elsewhere`, `${tempDir}/ssh`);
    const storage = sftpStorage({ host_key: `ssh-ed25519 ${ED25519_KEY}` });
    expect(() => buildSftpCommand(storage, { tempDir })).toThrow(/is not a directory/);
  });

  it("refuses host_key lines for another host at build time", () => {
    const storage = sftpStorage({ host_key: `github.com ssh-ed25519 ${ED25519_KEY}` });
    expect(() => buildSftpCommand(storage, { tempDir })).toThrow(/is for "github.com"/);
  });

  it("refuses hosts and users that ssh could read as options", () => {
    expect(() => buildSftpCommand(sftpStorage({ host: "-oProxyCommand=x" }), { tempDir })).toThrow(/not a valid host/);
    expect(() => buildSftpCommand(sftpStorage({ user: "-oProxyCommand=x" }), { tempDir })).toThrow(/cannot be passed/);
  });

  it("refuses an invalid host_key or conflicting settings at build time", () => {
    expect(() => buildSftpCommand(sftpStorage({ host_key: "ssh-ed25519" }), { tempDir })).toThrow(/no key data/);
    expect(() =>
      getSftpHostKeyVerification(
        sftpStorage({ host_key: `ssh-ed25519 ${ED25519_KEY}`, known_hosts_file: "/run/secrets/known_hosts" })
      )
    ).toThrow(/not both/);
    expect(() => getSftpHostKeyVerification(sftpStorage({ known_hosts_file: "/a b" }))).toThrow(/must not contain spaces/);
  });
});

describe("inspectSftpHostKeyVerification", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "uni-backups-inspect-")).replace(/\\/g, "/");
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("warns about unpinned storages and ignores other storage types", () => {
    const notices = inspectSftpHostKeyVerification(
      new Map<string, StorageConfig>([
        ["box", sftpStorage()],
        ["local", { type: "local", path: "/backups" }],
      ])
    );
    expect(notices).toHaveLength(1);
    expect(notices[0]?.level).toBe("warn");
    expect(notices[0]?.storage).toBe("box");
    expect(notices[0]?.message).toContain(`does not verify the host key of [${HOST}]:23`);
    expect(notices[0]?.message).toContain("a future major release will require one");
  });

  it("reports the pinned fingerprints", () => {
    const notices = inspectSftpHostKeyVerification(
      new Map<string, StorageConfig>([["box", sftpStorage({ host_key: `ssh-ed25519 ${ED25519_KEY}` })]])
    );
    expect(notices).toEqual([
      {
        storage: "box",
        level: "info",
        message: `SFTP storage "box" pins the host key for [${HOST}]:23: ssh-ed25519 ${ED25519_FINGERPRINT}`,
      },
    ]);
  });

  it("confirms a known_hosts_file with a matching entry", () => {
    const path = `${tempDir}/known_hosts`;
    writeFileSync(path, `[${HOST}]:23 ssh-ed25519 ${ED25519_KEY}\n`);
    const notices = inspectSftpHostKeyVerification(
      new Map<string, StorageConfig>([["box", sftpStorage({ known_hosts_file: path })]])
    );
    expect(notices[0]?.level).toBe("info");
    expect(notices[0]?.message).toBe(`SFTP storage "box" verifies [${HOST}]:23 against ${path}`);
  });

  it("warns when the known_hosts_file has no entry for the host and port in use", () => {
    const path = `${tempDir}/known_hosts`;
    writeFileSync(path, `[${HOST}]:2222 ssh-ed25519 ${ED25519_KEY}\nother.example ssh-ed25519 ${ED25519_KEY}\n`);
    const notices = inspectSftpHostKeyVerification(
      new Map<string, StorageConfig>([["box", sftpStorage({ known_hosts_file: path })]])
    );
    expect(notices[0]?.level).toBe("warn");
    expect(notices[0]?.message).toContain(`has no entry for [${HOST}]:23`);
    expect(notices[0]?.message).toContain(`ssh-keyscan -p 23 ${HOST}`);
  });

  it("throws with the storage name when the known_hosts_file cannot be read", () => {
    const storages = new Map<string, StorageConfig>([
      ["box", sftpStorage({ known_hosts_file: `${tempDir}/missing` })],
    ]);
    expect(() => inspectSftpHostKeyVerification(storages)).toThrow(
      new RegExp(`^SFTP storage "box": cannot read known_hosts_file ${tempDir}/missing`)
    );
  });

  it("throws with the storage name for an invalid host_key", () => {
    const storages = new Map<string, StorageConfig>([["box", sftpStorage({ host_key: "ssh-ed25519" })]]);
    expect(() => inspectSftpHostKeyVerification(storages)).toThrow(/^SFTP storage "box": host_key has the key type/);
  });
});
