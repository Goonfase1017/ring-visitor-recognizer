import type { AppContext } from "./app";
import { CONFIG } from "./config";

/**
 * Keeps stored snapshots under SNAPSHOT_STORAGE_MAX_MB by deleting the oldest first, and clears the
 * snapshot reference on any arrival whose snapshot no longer exists (so the dashboard shows no broken
 * image). Arrival records themselves are kept until RETENTION_DAYS. Each arrival is only ever updated
 * through its own owner's id.
 */
export async function enforceSnapshotBudget(c: AppContext) {
  const store = c.repo.store;
  const budget = CONFIG.SNAPSHOT_STORAGE_MAX_MB * 1024 * 1024;
  const blobs = await store.listBlobs(); // newest first
  const keep = new Set<string>();
  let total = 0;
  let deleted = 0;
  for (const b of blobs) {
    total += b.size;
    if (total > budget) {
      await store.deleteBlob(b.id);
      deleted++;
    } else keep.add(b.id);
  }
  let cleared = 0;
  for (const e of await store.find<import("./repo").ArrivalEvent>("events", {}, 100_000)) {
    if (!e.userId || !e.data.snapshotId || keep.has(e.data.snapshotId)) continue;
    if (await store.getBlob(e.data.snapshotId, e.userId)) continue; // saved after the listing above
    const { snapshotId: _gone, ...rest } = e.data;
    await c.repo.updateEvent(e.userId, e.id, rest as import("./repo").ArrivalEvent);
    cleared++;
  }
  if (deleted || cleared) console.log(`Snapshot storage: deleted ${deleted} oldest snapshots over the ${CONFIG.SNAPSHOT_STORAGE_MAX_MB} MB cap; cleared ${cleared} missing snapshot references.`);
  return { deleted, cleared };
}
