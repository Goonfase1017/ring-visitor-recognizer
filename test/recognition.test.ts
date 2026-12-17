import { HMAC_KEY } from "./env";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "child_process";
import { readFileSync } from "fs";
import path from "path";
import { Browser, MockRing, hiddenValue, startApp } from "./helpers";
import { computeNonce } from "../src/ring/nonce";
import { signBody } from "../src/ring/signature";
import { PythonFaceEngine } from "../src/face";
import { matchFace } from "../src/processor";

const fixture = (n: string) => readFileSync(path.resolve("test", "fixtures", "faces", `${n}.jpg`));
const dataUrl = (n: string) => "data:image/jpeg;base64," + fixture(n).toString("base64");
const python = process.env.PYTHON_BIN || "python3";
const hasEngine = spawnSync(python, ["-c", "import cv2, numpy, PIL, ai_edge_litert"]).status === 0;

test("matchFace: threshold, margin between different names, several photos per name", () => {
  const e = [
    { id: "a1", name: "Alice", template: [1, 0, 0] },
    { id: "a2", name: "alice ", template: [0.9, 0.1, 0] },
    { id: "b", name: "Bob", template: [0, 1, 0] },
  ];
  assert.equal(matchFace([1, 0, 0], e, 0.5, 0.05)?.name, "Alice");
  assert.equal(matchFace([0, 0, 1], e, 0.5, 0.05), null, "below threshold is Unknown");
  assert.equal(matchFace([1, 1.2, 0], e, 0.5, 0.05), null, "too close between two different people is Unknown");
  assert.equal(matchFace([0.95, 0.05, 0], e, 0.5, 0.05)?.name.trim().toLowerCase(), "alice", "two photos of one person do not cancel each other");
  assert.equal(matchFace([1, 0, 0], [], 0.5, 0.05), null);
});

const ring = new MockRing();
let app: Awaited<ReturnType<typeof startApp>>;
const A = { accountId: "ava1.ring.account.REC", email: "rec@example.com", code: "c-rec", access: "acc-rec", refresh: "ref-rec", devices: [{ id: "ava1.ring.device.REC1", name: "Front Door", state: "CA" }], image: Buffer.alloc(0) as Buffer | string };

before(async () => {
  if (!hasEngine) return;
  await ring.start();
  app = await startApp(new PythonFaceEngine("./model"));
  ring.accounts.push(A);
});
after(async () => {
  if (!hasEngine) return;
  await app.close();
  await ring.stop();
});

async function webhook() {
  const payload = {
    meta: { version: "1.1", time: new Date().toISOString(), request_id: `${Math.random()}`, account_id: A.accountId },
    data: { id: `rec_${Date.now()}_${Math.random()}`, type: "button_press", attributes: { source: A.devices[0].id, source_type: "devices", timestamp: Date.now() } },
  };
  const body = Buffer.from(JSON.stringify(payload));
  const r = await fetch(`${app.base}/ring/webhook`, { method: "POST", headers: { "Content-Type": "application/json", "X-Signature": signBody(body, HMAC_KEY) }, body });
  assert.equal(r.status, 200);
  await new Promise((r) => setTimeout(r, 50));
  await app.ctx.processor.idle();
}

test("real photos: enrolled people are named in doorbell snapshots, others are Unknown, nothing kept for strangers", { skip: !hasEngine && "python face engine not installed", timeout: 180_000 }, async () => {
  const user = new Browser(app.base);
  assert.equal((await fetch(`${app.base}/oauth/token`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: `code=${A.code}&client_id=test-client` })).status, 200);
  const time = String(Date.now());
  const page = await user.get(`/ring/link?nonce=${computeNonce(time, A.accountId, HMAC_KEY)}&time=${time}`);
  const linked = await user.form("/ring/link/signup", { _csrf: hiddenValue(page.text, "_csrf"), nonce: hiddenValue(page.text, "nonce"), time: hiddenValue(page.text, "time"), email: "rec-user@example.com", password: "correct horse battery", agree: "yes" });
  assert.equal(linked.status, 200);

  const me = (await user.api("GET", "/me")).json;
  assert.equal((await user.api("POST", "/consent", { agree: true, version: me.consentVersion })).status, 200);
  // Enrollment needs the per-enrollee written-consent acknowledgement with the current notice version.
  assert.equal((await user.api("POST", "/visitors", { name: "Barack", method: "signed release", attest: true, imageData: dataUrl("obama_a") })).status, 400);
  assert.equal((await user.api("POST", "/visitors", { name: "Barack", method: "in person", attest: true, consentVersion: me.enrollmentConsentVersion, imageData: dataUrl("obama_a") })).status, 400);
  const ob = await user.api("POST", "/visitors", { name: "Barack", method: "signed release", attest: true, consentVersion: me.enrollmentConsentVersion, imageData: dataUrl("obama_a") });
  assert.equal(ob.status, 201, JSON.stringify(ob.json));
  const jb = await user.api("POST", "/visitors", { name: "Joe", method: "email", attest: true, consentVersion: me.enrollmentConsentVersion, imageData: dataUrl("biden_a") });
  assert.equal(jb.status, 201, JSON.stringify(jb.json));
  const listed = (await user.api("GET", "/visitors")).json;
  assert.ok(listed.every((v: any) => v.consentVersion === me.enrollmentConsentVersion && v.consentAt));

  const marker0 = (await user.api("GET", "/events/changes")).json.marker;

  // Different photo of each enrolled person, as a degraded doorbell frame.
  A.image = fixture("obama_door");
  await webhook();
  const marker1 = (await user.api("GET", "/events/changes")).json.marker;
  assert.notEqual(marker1, marker0, "auto-refresh marker changes when an arrival is added");
  let ev = (await user.api("GET", "/events")).json[0];
  assert.equal(ev.status, "recognized", JSON.stringify(ev));
  assert.deepEqual(ev.recognized.map((r: any) => r.name), ["Barack"]);
  assert.ok(ev.snapshotUrl);

  A.image = fixture("biden_door");
  await webhook();
  ev = (await user.api("GET", "/events")).json[0];
  assert.equal(ev.status, "recognized", JSON.stringify(ev));
  assert.deepEqual(ev.recognized.map((r: any) => r.name), ["Joe"]);

  // Someone never enrolled.
  A.image = fixture("harris_door");
  await webhook();
  ev = (await user.api("GET", "/events")).json[0];
  assert.equal(ev.status, "unknown", JSON.stringify(ev));
  assert.equal(ev.unknownFaces, 1);
  assert.equal((await user.api("GET", "/events/changes")).json.marker === marker1, false);

  // Only the two enrolled templates exist; no arrival record carries any template.
  assert.equal(await app.store.count("visitors"), 2);
  const events = await app.store.find<any>("events", {});
  for (const e of events) assert.ok(!JSON.stringify(e.data).match(/\[(-?\d+\.\d+,){20,}/), "no embedding stored with arrivals");

  // Withdrawal by the enrollee (operator path) deletes their template and removes the name from past arrivals.
  const del = await fetch(`${app.base}/ops/delete-enrollee`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer ops-token" }, body: JSON.stringify({ accountEmail: "rec-user@example.com", name: "barack" }) });
  assert.deepEqual(await del.json(), { deleted: 1 });
  assert.deepEqual((await user.api("GET", "/visitors")).json.map((v: any) => v.name), ["Joe"]);
  assert.ok(!(await user.api("GET", "/events")).json.some((e: any) => e.recognized.some((r: any) => r.name === "Barack")));
});
