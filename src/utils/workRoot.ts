import fs from "fs";
import path from "path";
import { execFileSync } from "child_process";

const SPARSEBUNDLE_NAME = "thrico-builds.sparsebundle";
const SPARSEBUNDLE_SIZE = "250g";
const SPARSEBUNDLE_VOLNAME = "thrico-builds";

/**
 * Returns the mount point if `targetPath` lives on an ExFAT/FAT volume (macOS only), else null.
 * macOS attaches `com.apple.provenance` to files written by spawned processes and stores xattrs
 * as `._*` AppleDouble sidecar files on ExFAT/FAT, which break patch-package, Metro, and Gradle.
 */
export function exfatMountPoint(targetPath: string): string | null {
  if (process.platform !== "darwin") return null;
  // Walk up until we find an existing path for `df`.
  let probe = path.resolve(targetPath);
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) return null;
    probe = parent;
  }
  try {
    const out = execFileSync("df", ["-P", "-T", "exfat,msdos", probe], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const lines = out.trim().split(/\r?\n/);
    if (lines.length < 2) return null;
    // POSIX `df -P` columns: Filesystem 512-blocks Used Available Capacity Mounted-on
    const match = /\s\d+%\s+(\/.*)$/.exec(lines[1]);
    return match ? match[1].trim() : null;
  } catch {
    return null;
  }
}

/**
 * Resolves the root folder for build/OTA workspaces.
 * - Uses `BUILD_WORK_DIR` when explicitly configured.
 * - On macOS, if the default `builds/` folder sits on an ExFAT/FAT volume, stores builds inside an
 *   APFS sparsebundle on that same volume so extended attributes never emit `._*` AppleDouble files
 *   (which crash Gradle's Kotlin InstrumentationAnalysisTransform, Metro, and patch-package).
 * - Throws when that volume can't be used: a build on ExFAT only fails minutes later, with an unrelated error.
 */
export function resolveBuildsRoot(): string {
  const configured = process.env.BUILD_WORK_DIR?.trim();
  if (configured) return path.resolve(configured);

  const defaultDir = path.join(process.cwd(), "builds");
  const exfatRoot = exfatMountPoint(process.cwd());
  if (!exfatRoot) return defaultDir;

  try {
    const bundlePath = path.join(exfatRoot, SPARSEBUNDLE_NAME);
    if (!fs.existsSync(bundlePath)) {
      console.log(`Creating APFS build volume at ${bundlePath}...`);
      execFileSync(
        "hdiutil",
        ["create", "-size", SPARSEBUNDLE_SIZE, "-type", "SPARSEBUNDLE", "-fs", "APFS", "-volname", SPARSEBUNDLE_VOLNAME, bundlePath],
        { stdio: "inherit" },
      );
    }
    // Already mounted without ownership (e.g. from Finder)? `attach -owners on` then fails with "Resource busy", so eject first.
    const defaultMount = `/Volumes/${SPARSEBUNDLE_VOLNAME}`;
    if (fs.existsSync(defaultMount)) {
      const info = execFileSync("diskutil", ["info", defaultMount], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      if (/Owners:\s*Disabled/i.test(info)) {
        execFileSync("hdiutil", ["detach", defaultMount], { stdio: ["ignore", "ignore", "pipe"] });
      }
    }
    const attachOut = execFileSync("hdiutil", ["attach", "-nobrowse", "-owners", "on", bundlePath], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const apfsMount = /\t(\/Volumes\/[^\t\r\n]+)$/m.exec(attachOut)?.[1]?.trim() || defaultMount;
    if (!fs.existsSync(apfsMount)) throw new Error(`${apfsMount} is not mounted`);
    const buildsDir = path.join(apfsMount, "builds");
    fs.mkdirSync(buildsDir, { recursive: true });
    return buildsDir;
  } catch (e: any) {
    throw new Error(
      `Could not open the APFS build volume ${SPARSEBUNDLE_NAME} on ${exfatRoot} (${e.message.trim()}). ` +
        `Close anything using /Volumes/${SPARSEBUNDLE_VOLNAME}, eject it, then queue the build again.`,
    );
  }
}

/**
 * Removes macOS AppleDouble `._*` sidecar files in `patches/` (always, fast) and recursively
 * across `dir` when `dir` is on an ExFAT/FAT filesystem.
 */
export function cleanAppleDoubleFiles(dir: string) {
  const patchesDir = path.join(dir, "patches");
  if (fs.existsSync(patchesDir)) {
    try {
      for (const f of fs.readdirSync(patchesDir)) {
        if (f.startsWith("._")) fs.rmSync(path.join(patchesDir, f), { force: true });
      }
    } catch {
      // Best-effort cleanup.
    }
  }
  if (exfatMountPoint(dir)) {
    try {
      execFileSync("find", [dir, "-name", "._*", "-type", "f", "-delete"], { stdio: "ignore" });
    } catch {
      // Best-effort: some files may already have been removed or be on broken symlinks.
    }
  }
}
