/** The handle of the entries to the lists of todos of the store. */
import type { EntryTodos } from "./entries.ts";
import { ConversationTodos, loadTodos } from "./todo-lists.ts";
import { readCallerTodos, readTodos, todoListChange } from "./todo.ts";

/** The lists of todos of the store, as the entries get them. */
export const ENTRY_TODOS: EntryTodos = {
	has: async (reader, id, context) => (await reader.snapshot(ConversationTodos, id, context)) !== undefined,
	draft: (tx, id) => tx.doc(ConversationTodos, id),
	read: (reader, id, context) => readTodos(reader, { kind: "conversation", id }, context),
	callers: readCallerTodos,
	changed: todoListChange,
	load: loadTodos,
};
