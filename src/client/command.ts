/** Runs an outside command, such as a multiplexer, and gives its output or one line of error. */
import { type ExecFileException, execFile } from "node:child_process";

/**
 * Runs `file` with `args` in `cwd` with the environment `env`, and gives its stdout. When the command fails, it rejects
 * with the stderr of the command, trimmed, or with `quiet(error)` when stderr is empty. By default, `quiet` gives the
 * message of the error of `execFile`.
 */
export function runCommand(
	file: string,
	args: readonly string[],
	cwd: string,
	env: NodeJS.ProcessEnv,
	quiet: (error: ExecFileException) => string = (error) => error.message,
): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(file, args, { cwd, env }, (error, stdout, stderr) => {
			if (error) reject(new Error(stderr.trim() || quiet(error)));
			else resolve(stdout);
		});
	});
}
