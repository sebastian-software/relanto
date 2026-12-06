import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

// Runs deploy/restore-relanto-data.sh against a fake `podman`. The fake maps
// the named volume to a temp directory, rewrites VOLUME_DIR/BACKUP_DIR and runs
// the helper script locally with `tar`/`mv`/`rm` shims first on its PATH. The
// shims fail on configured call numbers (FAIL_TAR_CALLS, FAIL_MV_CALLS,
// FAIL_RM_CALLS); renames of the state marker are counted separately
// (FAIL_MARKER_CALLS).

const scriptPath = fileURLToPath(
  new URL("../../../deploy/restore-relanto-data.sh", import.meta.url),
);
const volumeName = "relanto-test-volume";
const entryCommand = `podman run --rm -it --volume "${volumeName}:/volume"`;
const sqliteHeader = Buffer.from("SQLite format 3\0", "binary");
const defaultImage = "docker.io/library/alpine:3.22";
const readmePaths = ["../../../README.md.src", "../../frontend/README.md"].map((relativePath) =>
  fileURLToPath(new URL(relativePath, import.meta.url)),
);

function resolveBinary(name) {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    const candidate = path.join(dir, name);
    if (dir !== "" && existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(`${name} not found on PATH`);
}

function sqliteFile(size = 4096) {
  return Buffer.concat([sqliteHeader, randomBytes(size)]);
}

function writeExecutable(filePath, content) {
  writeFileSync(filePath, content);
  chmodSync(filePath, 0o755);
}

const fakePodman = `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_PODMAN_LOG"
if [ "$1 $2" = "volume exists" ]; then
  [ -d "$FAKE_VOLUMES_DIR/$3" ]
  exit $?
fi
if [ "$1 $2" = "container exists" ]; then
  [ -d "$FAKE_STATE_DIR/$3" ]
  exit $?
fi
[ "$1" = run ] || { echo "fake podman: unsupported command $1" >&2; exit 97; }
shift
volume_dir=""
backup_dir=""
name=""
while [ $# -gt 0 ]; do
  case "$1" in
    --rm) shift ;;
    --name) name=$2; shift 2 ;;
    --volume)
      spec=$2
      source=\${spec%%:*}
      rest=\${spec#*:}
      target=\${rest%%:*}
      case "$target" in
        /volume) volume_dir="$FAKE_VOLUMES_DIR/$source" ;;
        /backup) backup_dir="$source" ;;
        *) echo "fake podman: unexpected mount $spec" >&2; exit 97 ;;
      esac
      shift 2
      ;;
    --env) export "$2"; shift 2 ;;
    -*) echo "fake podman: unsupported option $1" >&2; exit 97 ;;
    *) break ;;
  esac
done
shift
[ -d "$volume_dir" ] || { echo "fake podman: no such volume" >&2; exit 125; }
export VOLUME_DIR="$volume_dir" BACKUP_DIR="$backup_dir" PATH="$FAKE_SHIM_DIR:$PATH"
if [ -n "$name" ]; then
  reservation="$FAKE_STATE_DIR/$name"
  if ! mkdir "$reservation"; then
    echo "fake podman: container name $name is in use" >&2
    exit 125
  fi
  trap 'rmdir "$reservation"' EXIT
fi
"$@"
`;

function counterShim(kindExpression, realBinary, onFailure = "") {
  return `#!/bin/sh
${kindExpression}
count_file="$FAKE_STATE_DIR/$kind.count"
n=$(cat "$count_file" 2>/dev/null || echo 0)
n=$((n + 1))
echo "$n" > "$count_file"
case ",$fail_set," in
  *",$n,"*)
    ${onFailure}
    echo "shim: $kind call $n failed" >&2
    exit 1
    ;;
esac
exec ${realBinary} "$@"
`;
}

function writeShims(shimDir) {
  writeExecutable(
    path.join(shimDir, "mv"),
    counterShim(
      `src=""
for arg in "$@"; do
  case "$arg" in
    -*) ;;
    *) src=$arg; break ;;
  esac
done
case "$(basename "$src")" in
  .restore-state-*) kind=marker; fail_set=\${FAIL_MARKER_CALLS:-} ;;
  *) kind=mv; fail_set=\${FAIL_MV_CALLS:-} ;;
esac`,
      resolveBinary("mv"),
    ),
  );
  writeExecutable(
    path.join(shimDir, "rm"),
    counterShim(`kind=rm; fail_set=\${FAIL_RM_CALLS:-}`, resolveBinary("rm")),
  );
  writeExecutable(
    path.join(shimDir, "tar"),
    counterShim(
      `kind=tar; fail_set=\${FAIL_TAR_CALLS:-}`,
      resolveBinary("tar"),
      `dir=""; extract=0; previous=""
    for arg in "$@"; do
      [ "$previous" = "-C" ] && dir=$arg
      case "$arg" in
        -C) ;;
        -*x*) extract=1 ;;
      esac
      previous=$arg
    done
    if [ "$extract" = 1 ] && [ -n "$dir" ]; then printf 'partial' > "$dir/partial-extract"; fi`,
    ),
  );
}

function writeTree(dir, tree) {
  mkdirSync(dir, { recursive: true });
  for (const [name, value] of Object.entries(tree)) {
    const target = path.join(dir, name);
    if (typeof value === "string" || Buffer.isBuffer(value)) {
      writeFileSync(target, value);
    } else if (value.symlink !== undefined) {
      symlinkSync(value.symlink, target);
    } else {
      writeTree(target, value);
    }
  }
}

function readTree(dir) {
  const tree = {};
  for (const name of readdirSync(dir).toSorted()) {
    const target = path.join(dir, name);
    const stats = lstatSync(target);
    if (stats.isSymbolicLink()) {
      tree[name] = { symlink: readlinkSync(target) };
    } else if (stats.isDirectory()) {
      tree[name] = readTree(target);
    } else {
      tree[name] = readFileSync(target).toString("base64");
    }
  }
  return tree;
}

function withoutRestoreEntries(tree) {
  return Object.fromEntries(Object.entries(tree).filter(([name]) => !name.startsWith(".restore-")));
}

function restoreEntries(dir) {
  return readdirSync(dir)
    .filter((name) => name.startsWith(".restore-"))
    .toSorted();
}

const contexts = [];

afterEach(() => {
  for (const context of contexts.splice(0)) {
    rmSync(context.root, { force: true, recursive: true });
  }
});

function createContext({ live = {}, archive, buildArchive } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "relanto-restore-test-"));
  const context = {
    archiveDir: path.join(root, "backups"),
    binDir: path.join(root, "bin"),
    helperTmpDir: path.join(root, "helper-tmp"),
    root,
    shimDir: path.join(root, "shims"),
    sourceDir: path.join(root, "archive-source"),
    stateDir: path.join(root, "state"),
    volumeDir: path.join(root, "volumes", volumeName),
  };
  contexts.push(context);
  for (const dir of [
    context.archiveDir,
    context.binDir,
    context.helperTmpDir,
    context.shimDir,
    context.stateDir,
    context.volumeDir,
  ]) {
    mkdirSync(dir, { recursive: true });
  }
  writeExecutable(path.join(context.binDir, "podman"), fakePodman);
  writeShims(context.shimDir);
  writeTree(context.volumeDir, live);

  context.archivePath = path.join(context.archiveDir, "relanto-backup.tar.gz");
  if (buildArchive === undefined) {
    writeTree(context.sourceDir, archive ?? { "mailer.sqlite": sqliteFile() });
    tar(["-C", context.sourceDir, "-czf", context.archivePath, "."]);
  } else {
    buildArchive(context);
  }
  context.volumeBefore = readTree(context.volumeDir);
  context.archiveDirBefore = readTree(context.archiveDir);
  return context;
}

function tar(args) {
  const result = spawnSync(resolveBinary("tar"), args, { encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`tar ${args.join(" ")} failed: ${result.stderr}`);
  }
  return result.stdout;
}

function runRestore(context, env = {}, args = ["--yes", context.archivePath]) {
  const result = spawnSync("bash", [scriptPath, ...args], {
    encoding: "utf8",
    env: {
      HOME: process.env.HOME,
      LANG: "C",
      PATH: `${context.binDir}${path.delimiter}${process.env.PATH ?? ""}`,
      RELANTO_VOLUME_NAME: volumeName,
      FAKE_PODMAN_LOG: path.join(context.stateDir, "podman.log"),
      FAKE_SHIM_DIR: context.shimDir,
      FAKE_STATE_DIR: context.stateDir,
      FAKE_VOLUMES_DIR: path.dirname(context.volumeDir),
      TMPDIR: context.helperTmpDir,
      ...env,
    },
  });
  return { ...result, output: `${result.stdout}${result.stderr}` };
}

function expectFailure(context, result) {
  expect(result.status).not.toBe(0);
  expect(result.output).toContain(entryCommand);
  expect(readTree(context.archiveDir)).toEqual(context.archiveDirBefore);
}

function expectOriginalsRestored(context, result) {
  expectFailure(context, result);
  expect(readTree(context.volumeDir)).toEqual(context.volumeBefore);
  expect(restoreEntries(context.volumeDir)).toEqual([]);
}

function markerOf(context) {
  const markers = restoreEntries(context.volumeDir).filter((name) =>
    name.startsWith(".restore-state-"),
  );
  expect(markers).toHaveLength(1);
  const match = /^\.restore-state-(.+)-(originals|placing|done)$/u.exec(markers[0]);
  expect(match).not.toBeNull();
  return { state: match[2], ts: match[1] };
}

function procedureHeadings(output) {
  return ["a", "b", "c"].filter((id) => output.includes(`Recovery procedure (${id})`));
}

// The copyable commands of the printed recovery procedures.
function printedCommands(output) {
  return output
    .split("\n")
    .filter((line) => line.startsWith("       "))
    .map((line) => line.trim());
}

// Runs the copyable commands of the printed recovery procedure against the
// test volume, with /volume mapped to its temp directory.
function runPrintedProcedure(context, output) {
  const commands = printedCommands(output).map((command) =>
    command
      .replaceAll("/tmp/restore-list", path.join(context.helperTmpDir, "restore-list"))
      .replaceAll("/volume", context.volumeDir),
  );
  const result = spawnSync("sh", ["-c", commands.join("\n")], { encoding: "utf8" });
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
}

const liveVolume = {
  "mailer.sqlite": sqliteFile(),
  "mailer.sqlite-wal": "old wal",
  "mailer.sqlite-shm": "old shm",
  ".hidden-live": "hidden live data",
  attachments: { "a.txt": "attachment" },
};
const liveEntryCount = Object.keys(liveVolume).length;

const archiveContents = {
  "mailer.sqlite": sqliteFile(),
  ".hidden-archive": "hidden archive data",
  extra: { "b.txt": "extra" },
};

function expectedArchiveTree() {
  const dir = mkdtempSync(path.join(tmpdir(), "relanto-restore-expected-"));
  try {
    writeTree(dir, archiveContents);
    return readTree(dir);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
}

describe("restore-relanto-data.sh", () => {
  it("documents RELANTO_DB_FILENAME and the validate-then-swap behavior in --help", () => {
    const result = spawnSync("bash", [scriptPath, "--help"], { encoding: "utf8" });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("RELANTO_DB_FILENAME");
    expect(result.stdout).toContain(".restore-staging-<ts>");
    expect(result.stdout).not.toContain("deleted before extraction");
  });

  it("refuses a second restore while Podman holds the volume's helper name", () => {
    const context = createContext({ archive: archiveContents, live: liveVolume });
    const helperName = `relanto-restore-${volumeName}`;
    const reservation = path.join(context.stateDir, helperName);
    mkdirSync(reservation);

    const blocked = runRestore(context);
    expect(blocked.status).toBe(125);
    expect(blocked.output).toContain(`podman container inspect "${helperName}"`);
    expect(blocked.output).not.toContain(entryCommand);
    expect(readTree(context.volumeDir)).toEqual(context.volumeBefore);
    expect(restoreEntries(context.volumeDir)).toEqual([]);

    rmSync(reservation, { recursive: true });
    const restored = runRestore(context);
    expect(restored.status).toBe(0);
    expect(readTree(context.volumeDir)).toEqual(expectedArchiveTree());
    expect(existsSync(reservation)).toBe(false);
  });

  describe("valid archives", () => {
    it("fully replaces the volume, including hidden files and stale sidecars", () => {
      const context = createContext({ archive: archiveContents, live: liveVolume });
      const result = runRestore(context);
      expect(result.status, result.output).toBe(0);
      expect(result.output).toContain("swap completed");
      expect(readTree(context.volumeDir)).toEqual(expectedArchiveTree());
      expect(readTree(context.archiveDir)).toEqual(context.archiveDirBefore);
      const podmanCall = readFileSync(path.join(context.stateDir, "podman.log"), "utf8");
      const archiveDir = realpathSync(context.archiveDir);
      expect(podmanCall).toContain(`--volume ${archiveDir}:/backup:ro`);
    });

    it("restores into an empty volume", () => {
      const context = createContext({ archive: archiveContents });
      const result = runRestore(context);
      expect(result.status, result.output).toBe(0);
      expect(readTree(context.volumeDir)).toEqual(expectedArchiveTree());
    });

    it("honors a custom RELANTO_DB_FILENAME", () => {
      const context = createContext({
        archive: { "relanto.db": sqliteFile() },
        live: liveVolume,
      });
      const expected = readTree(context.sourceDir);
      const result = runRestore(context, { RELANTO_DB_FILENAME: "relanto.db" });
      expect(result.status, result.output).toBe(0);
      expect(readTree(context.volumeDir)).toEqual(expected);
    });
  });

  describe("unusable archives leave the volume untouched", () => {
    const cases = [
      {
        name: "a truncated archive",
        buildArchive(context) {
          writeTree(context.sourceDir, { "mailer.sqlite": sqliteFile(256 * 1024) });
          tar(["-C", context.sourceDir, "-czf", context.archivePath, "."]);
          truncateSync(
            context.archivePath,
            Math.floor(readFileSync(context.archivePath).length / 2),
          );
        },
      },
      { name: "an archive without the database", archive: { "other.txt": "no database" } },
      {
        name: "an archive with the database name as a directory",
        archive: { "mailer.sqlite": { "inner.txt": "directory" } },
      },
      {
        name: "an archive with the database name as a symlink",
        archive: { "mailer.sqlite": { symlink: "real.sqlite" }, "real.sqlite": sqliteFile() },
      },
      {
        name: "a database file without the SQLite header",
        archive: { "mailer.sqlite": "not a sqlite database" },
      },
      {
        name: "an archive with a '..' member",
        buildArchive(context) {
          writeTree(context.sourceDir, {
            inner: { "mailer.sqlite": sqliteFile() },
            "outside.txt": "escape",
          });
          tar([
            "-C",
            path.join(context.sourceDir, "inner"),
            "-czPf",
            context.archivePath,
            "./mailer.sqlite",
            "../outside.txt",
          ]);
          expect(tar(["-tzf", context.archivePath])).toMatch(/(^|\/)\.\.(\/|$)/mu);
        },
      },
      {
        name: "an archive with a -wal file of the database",
        archive: { "mailer.sqlite": sqliteFile(), "mailer.sqlite-wal": "stale wal" },
      },
      {
        name: "an archive with a .restore-* entry",
        archive: {
          "mailer.sqlite": sqliteFile(),
          ".restore-previous-20260101-000000": { "mailer.sqlite": sqliteFile() },
        },
      },
    ];

    it.each(cases)("rejects $name", ({ archive, buildArchive }) => {
      const context = createContext({ archive, buildArchive, live: liveVolume });
      const result = runRestore(context);
      expectOriginalsRestored(context, result);
    });

    it("explains a .restore-* entry in the archive", () => {
      const context = createContext({
        archive: { "mailer.sqlite": sqliteFile(), ".restore-state-x-done": "" },
        live: liveVolume,
      });
      const result = runRestore(context);
      expectOriginalsRestored(context, result);
      expect(result.output).toContain("./.restore-state-x-done");
      expect(result.output).toContain("earlier restore was unresolved");
    });

    it("cleans up after a tar failure during extraction", () => {
      const context = createContext({ archive: archiveContents, live: liveVolume });
      const result = runRestore(context, { FAIL_TAR_CALLS: "2" });
      expect(result.output).toContain("shim: tar call 2 failed");
      expectOriginalsRestored(context, result);
    });
  });

  describe("swap failures roll back", () => {
    it("rolls back an mv failure while parking", () => {
      const context = createContext({ archive: archiveContents, live: liveVolume });
      const result = runRestore(context, { FAIL_MV_CALLS: "2" });
      expect(result.output).toContain("shim: mv call 2 failed");
      expectOriginalsRestored(context, result);
    });

    it("rolls back an mv failure while placing", () => {
      const context = createContext({ archive: archiveContents, live: liveVolume });
      const failingCall = liveEntryCount + 2;
      const result = runRestore(context, { FAIL_MV_CALLS: String(failingCall) });
      expect(result.output).toContain(`shim: mv call ${failingCall} failed`);
      expectOriginalsRestored(context, result);
    });

    it("rolls back a failed marker rename to placing", () => {
      const context = createContext({ archive: archiveContents, live: liveVolume });
      const result = runRestore(context, { FAIL_MARKER_CALLS: "1" });
      expect(result.output).toContain("shim: marker call 1 failed");
      expectOriginalsRestored(context, result);
    });

    it("rolls back a failed marker rename to done", () => {
      const context = createContext({ archive: archiveContents, live: liveVolume });
      const result = runRestore(context, { FAIL_MARKER_CALLS: "2" });
      expect(result.output).toContain("shim: marker call 2 failed");
      expectOriginalsRestored(context, result);
    });

    it("keeps the parked originals when the first rollback move fails", () => {
      const context = createContext({ archive: archiveContents, live: liveVolume });
      const result = runRestore(context, {
        FAIL_MV_CALLS: `${liveEntryCount + 1},${liveEntryCount + 2}`,
      });
      expectFailure(context, result);
      const { state, ts } = markerOf(context);
      expect(state).toBe("originals");
      const previous = path.join(context.volumeDir, `.restore-previous-${ts}`);
      const staging = path.join(context.volumeDir, `.restore-staging-${ts}`);
      expect(readTree(previous)).toEqual(context.volumeBefore);
      expect(withoutRestoreEntries(readTree(context.volumeDir))).toEqual({});
      expect(result.output).toContain(previous);
      expect(result.output).toContain(staging);
      expect(procedureHeadings(result.output)).toEqual(["a"]);
      expect(result.output).toContain(`ts='${ts}'`);

      runPrintedProcedure(context, result.output);
      expect(readTree(context.volumeDir)).toEqual(context.volumeBefore);
    });

    it("stops with procedure (b) when the marker rename back to originals fails", () => {
      const context = createContext({ archive: archiveContents, live: liveVolume });
      const result = runRestore(context, {
        FAIL_MARKER_CALLS: "2",
        FAIL_MV_CALLS: String(liveEntryCount + 1),
      });
      expectFailure(context, result);
      const { state, ts } = markerOf(context);
      expect(state).toBe("placing");
      expect(withoutRestoreEntries(readTree(context.volumeDir))).toEqual({});
      const previous = path.join(context.volumeDir, `.restore-previous-${ts}`);
      expect(readTree(previous)).toEqual(context.volumeBefore);
      expect(procedureHeadings(result.output)).toEqual(["b"]);

      runPrintedProcedure(context, result.output);
      expect(readTree(context.volumeDir)).toEqual(context.volumeBefore);
    });

    it("names the leftovers when the cleanup after a rollback fails", () => {
      const context = createContext({ archive: archiveContents, live: liveVolume });
      const result = runRestore(context, { FAIL_MV_CALLS: "2", FAIL_RM_CALLS: "1" });
      expectFailure(context, result);
      expect(withoutRestoreEntries(readTree(context.volumeDir))).toEqual(context.volumeBefore);
      const { state, ts } = markerOf(context);
      expect(state).toBe("originals");
      expect(result.output).toContain("back in place");
      for (const entry of restoreEntries(context.volumeDir)) {
        expect(result.output).toContain(entry);
      }
      expect(result.output).toContain(`.restore-staging-${ts}`);
      expect(procedureHeadings(result.output)).toEqual(["a"]);

      runPrintedProcedure(context, result.output);
      expect(readTree(context.volumeDir)).toEqual(context.volumeBefore);
    });

    it("reports procedure (c) when removing the parked copy after a complete swap fails", () => {
      const context = createContext({ archive: archiveContents, live: liveVolume });
      const result = runRestore(context, { FAIL_RM_CALLS: "1" });
      expectFailure(context, result);
      expect(result.output).toContain("swap completed");
      expect(withoutRestoreEntries(readTree(context.volumeDir))).toEqual(expectedArchiveTree());
      const { state, ts } = markerOf(context);
      expect(state).toBe("done");
      expect(result.output).toContain(path.join(context.volumeDir, `.restore-previous-${ts}`));
      expect(procedureHeadings(result.output)).toEqual(["c"]);

      runPrintedProcedure(context, result.output);
      expect(readTree(context.volumeDir)).toEqual(expectedArchiveTree());
    });
  });

  describe("leftover entries of an earlier run", () => {
    const ts = "20260101-000000";
    const markerCases = [
      { procedure: "a", state: "originals" },
      { procedure: "b", state: "placing" },
      { procedure: "c", state: "done" },
    ];

    it.each(markerCases)(
      "refuses with only procedure ($procedure) for marker $state",
      ({ procedure, state }) => {
        const context = createContext({
          archive: archiveContents,
          live: {
            ...liveVolume,
            [`.restore-previous-${ts}`]: { "old.txt": "parked" },
            [`.restore-staging-${ts}`]: { "new.txt": "staged" },
            [`.restore-state-${ts}-${state}`]: "",
          },
        });
        const result = runRestore(context);
        expectFailure(context, result);
        expect(readTree(context.volumeDir)).toEqual(context.volumeBefore);
        expect(result.output).toContain("Restore refused");
        expect(result.output).toContain(`.restore-staging-${ts}`);
        expect(procedureHeadings(result.output)).toEqual([procedure]);
        expect(result.output).toContain(`ts='${ts}'`);
      },
    );

    it("prints all procedures for a leftover entry without a marker", () => {
      const context = createContext({
        archive: archiveContents,
        live: { ...liveVolume, [`.restore-staging-${ts}`]: { "new.txt": "staged" } },
      });
      const result = runRestore(context);
      expectFailure(context, result);
      expect(readTree(context.volumeDir)).toEqual(context.volumeBefore);
      expect(result.output).toContain("No readable state marker");
      expect(result.output).toContain("(procedure (a))");
      expect(procedureHeadings(result.output)).toEqual(["a", "b", "c"]);
    });

    it("prints the same recovery commands as both READMEs", () => {
      const context = createContext({
        archive: archiveContents,
        live: { ...liveVolume, [`.restore-staging-${ts}`]: { "new.txt": "staged" } },
      });
      const result = runRestore(context);
      expectFailure(context, result);
      expect(result.output).toContain(
        `podman run --rm -it --volume "${volumeName}:/volume" "${defaultImage}" sh`,
      );
      const commands = printedCommands(result.output);
      expect(commands).toContain("ts='<ts>'");
      expect(commands.length).toBeGreaterThanOrEqual(6);
      for (const readmePath of readmePaths) {
        const readme = readFileSync(readmePath, "utf8");
        expect(readme).toContain(
          `podman run --rm -it --volume "relanto-data:/volume" "${defaultImage}" sh`,
        );
        for (const command of commands) {
          expect(readme, readmePath).toContain(command);
        }
      }
    });
  });
});
