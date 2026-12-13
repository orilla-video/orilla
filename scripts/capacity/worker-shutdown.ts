import { performance } from "node:perf_hooks";

export type ContainerCommand = (
  args: string[],
  timeoutMs?: number,
) => Promise<string>;

export async function stopCapacityWorker(
  command: ContainerCommand,
  worker: string,
) {
  // Match the application stop_grace_period in compose.production.yml.
  const graceSeconds = 45;
  const commandTimeoutMs = (graceSeconds + 10) * 1000;
  const started = performance.now();
  await command(["stop", `--time=${graceSeconds}`, worker], commandTimeoutMs);
  const state = (
    await command([
      "inspect",
      "--format",
      "{{.State.OOMKilled}} {{.State.ExitCode}}",
      worker,
    ])
  ).split(" ");
  const exitCode = Number(state[1]);
  const oomKilled = state[0] === "true";
  return {
    grace_seconds: graceSeconds,
    command_timeout_ms: commandTimeoutMs,
    stop_ms: Math.round(performance.now() - started),
    oom_killed: oomKilled,
    exit_code: exitCode,
    graceful: state[0] === "false" && exitCode === 0,
  };
}
