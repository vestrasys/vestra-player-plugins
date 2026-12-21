/**
 * The plugins to test, as the workflows' matrices take them. GitHub allows
 * at most 256 jobs per matrix, so the list is split over two: the caller's
 * matrix has one entry per batch, and _plugin.yml's matrix has the plugins
 * of one batch times the three systems. That keeps each matrix within the
 * limit; whether GitHub also limits the total of nested matrices is not
 * verified.
 */
import { appendFile } from "node:fs/promises";

const MATRIX_LIMIT = 256;
/** Plugins per batch: 85 × the three systems in _plugin.yml = 255 jobs. */
export const BATCH = 85;

/** `names` in arrays of at most BATCH; `[]` for no plugin. */
export function batches(names) {
  const list = [];
  for (let i = 0; i < names.length; i += BATCH)
    list.push(names.slice(i, i + BATCH));
  if (list.length > MATRIX_LIMIT)
    throw new Error(
      `${names.length} plugins to test make ${list.length} batches of ${BATCH}, but GitHub allows ${MATRIX_LIMIT} jobs per matrix (scripts/lib/batches.mjs)`,
    );
  return list;
}

/** Prints the batches and, with GITHUB_OUTPUT set, writes `batches=<JSON>` to it. */
export async function writeBatches(names, reason) {
  const json = JSON.stringify(batches(names));
  console.log(`${names.length} plugin(s) to test (${reason}): ${json}`);
  if (process.env.GITHUB_OUTPUT)
    await appendFile(process.env.GITHUB_OUTPUT, `batches=${json}\n`);
}
