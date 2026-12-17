import { CONFIG } from "./config";
import { FaceEngine, cosineSimilarity } from "./face";
import { ArrivalEvent, Repo } from "./repo";
import { downloadSnapshot, SnapshotResult } from "./ring/api";
import { TokenManager } from "./ring/tokens";

export interface EventJob {
  accountId: string;
  deviceId: string;
  kind: "button_press" | "motion_detected";
  subType?: string;
  timestampMs: number;
  componentIds: string[];
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Best match for one face among the customer's enrolled templates, or null when the face should be
 * shown as Unknown. Several enrollments may share a name (extra photos of the same person).
 */
export function matchFace(
  embedding: ArrayLike<number>,
  enrolled: { id: string; name: string; template: ArrayLike<number> }[],
  threshold = CONFIG.RECOGNITION_THRESHOLD,
  margin = CONFIG.RECOGNITION_MARGIN
): { id: string; name: string; score: number } | null {
  const bestByName = new Map<string, { id: string; name: string; score: number }>();
  for (const v of enrolled) {
    const score = cosineSimilarity(v.template, embedding);
    const key = v.name.trim().toLowerCase();
    const cur = bestByName.get(key);
    if (!cur || score > cur.score) bestByName.set(key, { id: v.id, name: v.name, score });
  }
  const ranked = [...bestByName.values()].sort((a, b) => b.score - a.score);
  const best = ranked[0];
  if (!best || best.score < threshold) return null;
  if (ranked[1] && best.score - ranked[1].score < margin) return null; // too close to call
  return best;
}

export function recognitionAllowedForState(state: string | null): boolean {
  return !(state && CONFIG.RECOGNITION_BLOCKED_STATES.includes(state));
}

/**
 * Asynchronous pipeline for motion / doorbell webhooks (the webhook itself is acknowledged first).
 * Everything here is scoped to the partner user that owns the Ring account in the event: the
 * snapshot is matched only against that user's own enrolled templates, never anyone else's.
 */
export class EventProcessor {
  private queue: EventJob[] = [];
  private running = 0;
  private lastByDevice = new Map<string, number>();
  private idleWaiters: (() => void)[] = [];

  constructor(private repo: Repo, private tokens: TokenManager, private faces: FaceEngine, private concurrency = 2) {}

  get pending() {
    return this.queue.length + this.running;
  }

  enqueue(job: EventJob) {
    this.queue.push(job);
    this.pump();
  }

  /** Drop queued work for a device or a whole Ring account (device_removed / app_integration_removed). */
  cancel(filter: { accountId: string; deviceId?: string }) {
    this.queue = this.queue.filter((j) => !(j.accountId === filter.accountId && (!filter.deviceId || j.deviceId === filter.deviceId)));
  }

  /** Test helper: resolves when the queue is empty and nothing is running. */
  idle(): Promise<void> {
    if (!this.pending) return Promise.resolve();
    return new Promise((r) => this.idleWaiters.push(r));
  }

  private pump() {
    while (this.running < this.concurrency && this.queue.length) {
      const job = this.queue.shift()!;
      this.running++;
      this.run(job)
        .catch((err) => console.error("Event processing failed:", (err as Error).message))
        .finally(() => {
          this.running--;
          this.pump();
          if (!this.pending) this.idleWaiters.splice(0).forEach((r) => r());
        });
    }
  }

  private async run(job: EventJob) {
    const link = await this.repo.linkByAccount(job.accountId);
    if (!link || !link.userId || link.data.status !== "active") return; // unlinked: stop processing
    const userId = link.userId;
    const device = await this.repo.device(userId, job.deviceId);
    if (!device) return; // not a device this customer shared with the app

    // A burst of motion events produces one entry per 15 s; a doorbell press is always logged.
    const key = `${userId}|${job.deviceId}`;
    const last = this.lastByDevice.get(key) ?? 0;
    if (job.kind === "motion_detected" && job.timestampMs - last < 15_000) return;
    this.lastByDevice.set(key, job.timestampMs);

    const user = await this.repo.userById(userId);
    if (!user) return;
    // Enrollments belong to the customer's single connected Ring account. As a safeguard, recognition
    // only runs when this event's Ring account is the customer's one and only link, so the same
    // enrolled faces are never matched across different Ring accounts.
    const links = await this.repo.linksForUser(userId);
    const singleRingAccount = links.length === 1 && links[0].id === job.accountId;
    const visitors = user.data.recognitionConsent && singleRingAccount ? await this.repo.visitors(userId) : [];
    const recognitionOn = Boolean(user.data.recognitionConsent) && singleRingAccount && visitors.length > 0 && recognitionAllowedForState(device.data.state);

    const base: ArrivalEvent = {
      accountId: job.accountId,
      deviceId: job.deviceId,
      deviceName: device.data.name,
      kind: job.kind,
      subType: job.subType,
      at: new Date(job.timestampMs || Date.now()).toISOString(),
      status: "logged",
      recognized: [],
      unknownFaces: 0,
    };

    if (device.data.e2ee) {
      await this.repo.addEvent(userId, { ...base, status: "encrypted", note: "Video encryption is on for this camera, so snapshots can't be read." });
      return;
    }

    // Show the arrival right away (the dashboard polls for changes), then fill in the snapshot and
    // recognition result once Ring has a frame for this moment.
    const eventId = await this.repo.addEvent(userId, { ...base, status: "processing", note: "Getting the snapshot from Ring..." });
    const save = async (e: ArrivalEvent) => {
      if (await this.repo.event(userId, eventId)) await this.repo.updateEvent(userId, eventId, e);
    };

    const componentId = job.componentIds[0] ?? device.data.componentIds[0];
    let snap: SnapshotResult | null = null;
    for (const delay of CONFIG.SNAPSHOT_RETRY_DELAYS_MS.length ? CONFIG.SNAPSHOT_RETRY_DELAYS_MS : [0]) {
      await sleep(delay); // the recording must finish before Ring can serve a frame
      if (!(await this.repo.linkByAccount(job.accountId))) {
        await this.repo.deleteEvent(userId, eventId); // unlinked while waiting
        return;
      }
      try {
        snap = await this.tokens.withToken(job.accountId, (tok) =>
          downloadSnapshot(tok, job.accountId, job.deviceId, job.timestampMs || Date.now(), componentId)
        );
      } catch (err) {
        snap = { ok: false, status: 0, retryable: false };
        console.warn("Snapshot request failed:", (err as Error).message);
      }
      if (snap.ok || !snap.retryable) break;
    }
    if (!snap || !snap.ok) {
      await save({ ...base, status: "unavailable", note: "Ring didn't have a snapshot for this moment." });
      return;
    }
    if (!/^image\//i.test(snap.contentType) && snap.contentType) {
      await save({ ...base, status: "encrypted", note: "This camera's video is encrypted, so the snapshot can't be read." });
      return;
    }

    let result;
    try {
      result = await this.faces.process(snap.bytes, { zones: device.data.privacyZones, embed: recognitionOn });
    } catch (err) {
      console.warn("Image processing unavailable:", (err as Error).message);
      // Without the image step privacy zones can't be masked, so only store the frame when there are none.
      const snapshotId = device.data.privacyZones.length ? undefined : await this.repo.putSnapshot(userId, snap.bytes);
      await save({ ...base, status: "logged", snapshotId });
      return;
    }
    if (!result.decodable) {
      await save({ ...base, status: "encrypted", note: "The snapshot couldn't be read (the camera may use video encryption)." });
      return;
    }
    const snapshotId = result.maskedJpeg ? await this.repo.putSnapshot(userId, result.maskedJpeg) : undefined;

    if (!recognitionOn) {
      await save({ ...base, status: "logged", snapshotId });
      return;
    }

    // Match each face only against THIS user's enrolled templates. A face counts as a person only
    // when its best score clears RECOGNITION_THRESHOLD and beats the best score for any other
    // enrolled name by RECOGNITION_MARGIN. Templates computed from this snapshot (including those of
    // people who are not enrolled) live only in memory for this comparison: they are never written to
    // storage or logs, and are zeroed and dropped as soon as the comparison ends.
    const recognized = new Map<string, { visitorId: string; name: string; score: number }>();
    let unknown = 0;
    for (const face of result.faces) {
      if (!face.embedding) continue;
      const m = matchFace(face.embedding, visitors.map((v) => ({ id: v.id, name: v.data.name, template: v.data.template })));
      if (m) {
        const key = m.name.trim().toLowerCase();
        const prev = recognized.get(key);
        if (!prev || prev.score < m.score) recognized.set(key, { visitorId: m.id, name: m.name, score: Number(m.score.toFixed(3)) });
      } else unknown++;
    }
    for (const face of result.faces) {
      if (face.embedding) face.embedding.fill(0);
      face.embedding = null;
    }
    await save({
      ...base,
      status: recognized.size ? "recognized" : result.faces.length ? "unknown" : "no_face",
      recognized: [...recognized.values()],
      unknownFaces: unknown,
      snapshotId,
    });
  }
}
