/** A caught value's message for a log line: thrown values are not always `Error`s. */
export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
