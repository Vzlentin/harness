/**
 * The watch of the install of a host: the files whose change, such as by an update of a package, closes the host.
 */
import { type Stats, unwatchFile, watchFile } from "node:fs";
import { fileURLToPath } from "node:url";

/** The folder of the harness package that holds this module, from `src/host/` and from `dist/host/`. */
export const HARNESS_INSTALL = fileURLToPath(new URL("../../", import.meta.url));

/** The interval in milliseconds at which the watch polls each file. */
const POLL_MS = 1000;

/**
 * Polls each of `paths` by its path, so that a rename of a parent folder, as npm does, counts, and calls `changed` with
 * the path of each change. A path that does not exist at the start is no change. Returns the function that stops the
 * watch. The watch does not keep the process running.
 */
export function watchInstall(paths: readonly string[], changed: (path: string) => void): () => void {
	const listeners = [...new Set(paths)].map((path) => {
		const listener = (current: Stats, previous: Stats) => {
			if (
				current.mtimeMs !== previous.mtimeMs ||
				current.ctimeMs !== previous.ctimeMs ||
				current.ino !== previous.ino
			) {
				changed(path);
			}
		};

		watchFile(path, { persistent: false, interval: POLL_MS }, listener);

		return { path, listener };
	});

	return () => {
		for (const { path, listener } of listeners) unwatchFile(path, listener);
	};
}
