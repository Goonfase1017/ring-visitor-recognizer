import "./env";
import { test } from "node:test";
import assert from "node:assert/strict";
import { startApp } from "./helpers";
import { CONFIG } from "../src/config";
import { enforceSnapshotBudget } from "../src/snapshots";

test("snapshot storage stays under the cap: oldest deleted first, owner-scoped references cleared", async () => {
  const app = await startApp();
  const repo = app.ctx.repo;
  const prev = CONFIG.SNAPSHOT_STORAGE_MAX_MB;
  (CONFIG as any).SNAPSHOT_STORAGE_MAX_MB = 1; // 1 MB cap for the test
  try {
    const big = Buffer.alloc(400 * 1024, 7); // ~400 KB each -> only the newest two fit
    const ids: { user: string; event: string; snap: string }[] = [];
    for (let i = 0; i < 4; i++) {
      const user = i % 2 ? "user-b" : "user-a";
      const snap = await repo.putSnapshot(user, big);
      const event = await repo.addEvent(user, { at: new Date(Date.now() - (10 - i) * 1000).toISOString(), deviceId: "d1", status: "logged", recognized: [], snapshotId: snap } as any);
      ids.push({ user, event, snap });
      await new Promise((r) => setTimeout(r, 5)); // distinct created_at
    }
    const r = await enforceSnapshotBudget(app.ctx as any);
    assert.equal(r.deleted, 2);
    assert.equal(r.cleared, 2);
    const blobs = await app.store.listBlobs();
    assert.deepEqual(blobs.map((b) => b.id).sort(), [ids[2].snap, ids[3].snap].sort());
    for (const [i, x] of ids.entries()) {
      const e = await repo.event(x.user, x.event);
      assert.ok(e, "arrival record kept");
      assert.equal(e!.data.snapshotId, i >= 2 ? x.snap : undefined);
    }
    // running again changes nothing
    assert.deepEqual(await enforceSnapshotBudget(app.ctx as any), { deleted: 0, cleared: 0 });
  } finally {
    (CONFIG as any).SNAPSHOT_STORAGE_MAX_MB = prev;
    await app.close();
  }
});
