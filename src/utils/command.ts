import { spawn } from "child_process";

/** Set by the pipeline for the build in progress (one at a time): where output lines go, and the abort signal. */
export const commandContext: { log?: (line: string) => void; signal?: AbortSignal } = {};

export async function executeCommand(
  command: string,
  args: string[],
  cwd: string,
  logPrefix: string,
  envOverride?: NodeJS.ProcessEnv,
): Promise<string> {
  const { log = (line: string) => console.log(`[${logPrefix}]: ${line}`), signal } = commandContext;
  if (signal?.aborted) throw new Error(`[${logPrefix}] Not started: ${signal.reason?.message ?? "build aborted"}`);

  return new Promise((resolve, reject) => {
    const env = { ...process.env, COPYFILE_DISABLE: "1", ...envOverride };
    // Args are not logged: some carry passwords. shortcut: SIGKILL reaches only the direct child, not
    // grandchildren (xcodebuild under fastlane); move to process groups if those are seen lingering.
    const proc = spawn(command, args, { cwd, env, signal, killSignal: "SIGKILL" });
    log(`$ ${logPrefix}`);
    let stdout = ""; // resolved for commands whose output is parsed (eas --json)
    proc.stdout.on("data", (data) => (stdout += data));
    let stderr = "";
    proc.stderr.on("data", (data) => (stderr += data));

    for (const stream of [proc.stdout, proc.stderr]) {
      let rest = "";
      stream.on("data", (data) => {
        const parts = (rest + data.toString()).split(/\r?\n|\r/);
        rest = parts.pop() ?? "";
        for (const line of parts) if (line.trim()) log(line);
      });
      stream.on("end", () => {
        if (rest.trim()) log(rest);
      });
    }

    proc.on("close", (code) => {
      if (code === 0) resolve(stdout);
      else reject(Object.assign(new Error(`[${logPrefix}] Failed with exit code ${code}`), { output: stdout + stderr }));
    });

    proc.on("error", (err) => {
      reject(new Error(`[${logPrefix}] ${signal?.aborted ? signal.reason?.message ?? "Aborted" : `Process error: ${err.message}`}`));
    });
  });
}
