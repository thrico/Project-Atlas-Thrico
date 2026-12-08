import fs from "fs";
import os from "os";
import path from "path";
import { commandContext, executeCommand } from "../utils/command";

/** The scanners' JSON reports, as Gitleaks, Trivy and Semgrep write them. */
export type ScanReports = { gitleaks?: any[] | null; trivy?: any; semgrep?: any };

/**
 * The Security Gates of Thrico's other repos (Gitleaks, Trivy, Semgrep), with this worker's policy:
 * a secret or a fixable CRITICAL CVE blocks; HIGH CVEs, misconfigs and Semgrep findings are only reported.
 */
export function securityVerdict({ gitleaks, trivy, semgrep }: ScanReports) {
  const blocking: string[] = [];
  const reported: string[] = [];
  for (const f of gitleaks ?? []) blocking.push(`secret ${f.RuleID} in ${f.File}:${f.StartLine}`);
  for (const r of trivy?.Results ?? []) {
    for (const s of r.Secrets ?? []) blocking.push(`secret ${s.RuleID} in ${r.Target}:${s.StartLine}`);
    for (const v of r.Vulnerabilities ?? []) {
      const fix = v.FixedVersion ? `, fixed in ${v.FixedVersion}` : "";
      (v.Severity === "CRITICAL" ? blocking : reported).push(`${v.Severity} ${v.VulnerabilityID} in ${v.PkgName} ${v.InstalledVersion}${fix}`);
    }
    for (const m of r.Misconfigurations ?? []) reported.push(`misconfig ${m.ID} in ${r.Target}`);
  }
  for (const f of semgrep?.results ?? []) {
    const severity = f.extra?.severity;
    if (severity === "ERROR" || severity === "WARNING") reported.push(`semgrep ${severity} ${String(f.check_id).split(".").pop()} in ${f.path}:${f.start?.line}`);
  }
  return { blocking, reported };
}

/**
 * Scans thrico-mobile's checkout before anything is built or published from it (store build and OTA).
 * Run it before keys or .env are written into the folder, or they would be found as secrets.
 * False positives are allowed in thrico-mobile itself: `.gitleaks.toml`, `.trivyignore`, `.semgrepignore`.
 */
export async function securityScan(dir: string): Promise<void> {
  const log = commandContext.log ?? console.log;
  const reports = fs.mkdtempSync(path.join(os.tmpdir(), "atlas-scan-"));
  const report = (name: string) => path.join(reports, name);
  const read = (name: string) => {
    const file = report(name);
    return fs.existsSync(file) && fs.statSync(file).size ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
  };
  try {
    await executeCommand(
      "gitleaks",
      ["dir", ".", "--no-banner", "--redact", "--report-format", "json", "--report-path", report("gitleaks.json"), "--exit-code", "0"],
      dir,
      "gitleaks",
    );
    // --ignore-unfixed: a CRITICAL with no fixed version would otherwise block every build until upstream ships one.
    await executeCommand(
      "trivy",
      ["fs", ".", "--scanners", "vuln,secret,misconfig", "--severity", "CRITICAL,HIGH", "--ignore-unfixed", "--skip-dirs", "node_modules",
        "--format", "json", "--output", report("trivy.json"), "--quiet"],
      dir,
      "trivy",
    );
    // Report-only, so a Semgrep that can't run (not installed, registry down) doesn't stop the build.
    const semgrep = await executeCommand(
      "semgrep",
      ["scan", "--config", "p/owasp-top-ten", "--config", "p/typescript", "--config", "p/javascript", "--config", "p/secrets",
        "--exclude", "node_modules", "--json", "--output", report("semgrep.json"), "--metrics=off", "--quiet", "."],
      dir,
      "semgrep",
    ).then(
      () => read("semgrep.json"),
      (e: Error) => (log(`Semgrep skipped: ${e.message}`), null),
    );

    const { blocking, reported } = securityVerdict({ gitleaks: read("gitleaks.json"), trivy: read("trivy.json"), semgrep });
    for (const line of reported) log(`Reported: ${line}`);
    for (const line of blocking) log(`Blocking: ${line}`);
    log(`Security scan: ${blocking.length} blocking, ${reported.length} reported`);
    if (blocking.length) {
      const more = blocking.length > 3 ? ` and ${blocking.length - 3} more` : "";
      throw new Error(`Security scan blocked the build: ${blocking.slice(0, 3).join("; ")}${more}`);
    }
  } finally {
    fs.rmSync(reports, { recursive: true, force: true });
  }
}
