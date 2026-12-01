/**
 * An entry with an input hook that holds one push to one conversation until the test releases it: the slow step between
 * the take of a sweep and the commit of its input, as the input hooks of a real entry can make it. The host loads this
 * module apart from the tests, so the entry and the tests share their state through `globalThis`.
 */
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { EntryDelivery, EntryOptions, InputHookCall } from "../../src/host/entries.ts";

/** What the entry shares with the tests. */
export type HoldShared = {
	/** The conversation whose next input the hook holds, once it is set. */
	holdFor?: string | undefined;
	/** True while the hook holds an input. */
	holding: boolean;
	/** Releases the held input. */
	release: PromiseWithResolvers<void>;
	/** Queues a delivery in a commit of its own with the `deliver` handle of the entry, and gives whether it queued it. */
	deliver?: (delivery: EntryDelivery) => Promise<boolean>;
};

declare global {
	/** The state of the entry, which the tests and the host share in this process. */
	var harnessHold: HoldShared | undefined;
}

/** The module of the entry, for `setEntry`. */
export const HOLD_MODULE = fileURLToPath(import.meta.url);

/** The state that the entry shares with the tests. */
export function holdShared(): HoldShared {
	globalThis.harnessHold ??= { holding: false, release: Promise.withResolvers() };

	return globalThis.harnessHold;
}

/** Holds the next input of `conversation` in the hook, with a new release. */
export function holdNext(conversation: string): void {
	const shared = holdShared();
	shared.release = Promise.withResolvers();
	shared.holdFor = conversation;
}

export default function holdEntry({ deliver, place }: Pick<EntryOptions, "deliver" | "place">) {
	const shared = holdShared();
	shared.deliver = async (delivery) => {
		let queued = false;

		await place.store.commit(async (tx) => {
			queued = await deliver(tx, delivery);
		}, BACKGROUND_CONTEXT);

		return queued;
	};

	const run = async ({ conversation }: InputHookCall): Promise<void> => {
		if (shared.holdFor !== conversation) return;

		shared.holdFor = undefined;
		shared.holding = true;
		await shared.release.promise;
		shared.holding = false;
	};

	return { extensions: [], input: { kind: "fixture-hold", run }, close: async () => {} };
}
