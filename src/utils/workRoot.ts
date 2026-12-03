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
    const attach = () =>
      execFileSync("hdiutil", ["attach", "-nobrowse", "-owners", "on", bundlePath], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    let attachOut = attach();
    let mountMatch = /\t(\/Volumes\/[^\t\r\n]+)$/m.exec(attachOut);
    let apfsMount = mountMatch?.[1]?.trim() || `/Volumes/${SPARSEBUNDLE_VOLNAME}`;
    if (fs.existsSync(apfsMount)) {
      const info = execFileSync("diskutil", ["info", apfsMount], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      if (/Owners:\s*Disabled/i.test(info)) {
        execFileSync("hdiutil", ["detach", apfsMount], { stdio: "ignore" });
        attachOut = attach();
        mountMatch = /\t(\/Volumes\/[^\t\r\n]+)$/m.exec(attachOut);
        apfsMount = mountMatch?.[1]?.trim() || apfsMount;
      }
      const buildsDir = path.join(apfsMount, "builds");
      fs.mkdirSync(buildsDir, { recursive: true });
      return buildsDir;
    }
  } catch (e: any) {
    console.warn(`Could not mount APFS build volume (${e.message}); falling back to ${defaultDir}`);
  }
  return defaultDir;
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
