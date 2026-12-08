/**
 * Constants for lead operations.
 */

/**
 * How many leads one "rescore selected" press may read.
 *
 * Each one is a model call taking seconds, run in series, and the browser is
 * holding the request open the whole time. Twenty-five is about a minute of
 * waiting, which is the most a button press should ever ask for.
 */
export const MAX_RESCORE_BATCH = 25;

/** The most jobs one bulk apply queues. Queueing is quick; the runs are not. */
export const MAX_APPLY_BATCH = 500;

/** The most leads that can be fetched by IDs in one request. */
export const MAX_FETCH_BY_IDS = 200;
