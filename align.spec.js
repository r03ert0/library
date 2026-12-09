// align.spec.js
// Test of the maths of the room alignment (align_vr.js). Run: node --test align.spec.js
// No browser, no database.

const {test} = require("node:test");
const assert = require("node:assert");

const load = () => import("./align_vr.js");
const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} vs ${b}`);
const makeRig = (x = 0, z = 0, yaw = 0, y = 0) => ({position: {x, y, z}, rotation: {y: yaw}});
// scene position of a rig-local point for a rig
const worldOf = (rig, p) => {
  const c = Math.cos(rig.rotation.y);
  const s = Math.sin(rig.rotation.y);

  return {x: p.x * c + p.z * s + rig.position.x, y: p.y + rig.position.y, z: -p.x * s + p.z * c + rig.position.z};
};

test("identity: A at the origin, B along +X", async () => {
  const {computeRoomTransform} = await load();
  const t = computeRoomTransform({x: 0, y: 0, z: 0}, {x: 2, y: 0, z: 0});
  near(t.x, 0); near(t.z, 0); near(t.yaw, 0);
});

test("translation only", async () => {
  const {computeRoomTransform} = await load();
  const t = computeRoomTransform({x: 1, z: 2}, {x: 4, z: 2});
  near(t.yaw, 0); near(t.x, -1); near(t.z, -2);
});

test("rotations: A goes to the origin and B to +X for any direction, incl. wraparound", async () => {
  const {computeRoomTransform, sceneOf} = await load();
  for (const deg of [-179, -135, -90, -45, 0, 30, 90, 135, 180, 181, 270, 359, 540]) {
    const a = deg * Math.PI / 180;
    const A = {x: 0.7, y: 1, z: -1.3};
    const L = 2.5;
    const B = {x: A.x + L * Math.cos(a), y: 0.8, z: A.z + L * Math.sin(a)};
    const t = computeRoomTransform(A, B);
    assert.ok(t.yaw > -Math.PI - 1e-12 && t.yaw <= Math.PI + 1e-12, "yaw is wrapped to (-pi, pi]");
    const sa = sceneOf(t, A);
    const sb = sceneOf(t, B);
    near(sa.x, 0); near(sa.z, 0);
    near(sb.x, L); near(sb.z, 0);
  }
});

test("A equal to B, or one above the other: refused with a message", async () => {
  const {computeRoomTransform} = await load();
  assert.throws(() => computeRoomTransform({x: 1, y: 1, z: 1}, {x: 1, y: 1, z: 1}), /too close/);
  assert.throws(() => computeRoomTransform({x: 1, y: 0, z: 1}, {x: 1.05, y: 2, z: 1}), /too close/);
  assert.throws(() => computeRoomTransform({x: NaN, z: 0}, {x: 1, z: 0}), /finite/);
  assert.throws(() => computeRoomTransform(null, {x: 1, z: 0}), /finite/);
});

test("the vertical component is ignored", async () => {
  const {computeRoomTransform} = await load();
  const t1 = computeRoomTransform({x: 1, y: 0, z: 2}, {x: 3, y: 0, z: 5});
  const t2 = computeRoomTransform({x: 1, y: 1.4, z: 2}, {x: 3, y: -7, z: 5});
  assert.deepStrictEqual(t1, t2);
});

test("applyToRig sets x, z and yaw and keeps the height", async () => {
  const {applyToRig} = await load();
  const rig = makeRig(5, 5, 1, 0.12);
  applyToRig(rig, {x: 1, z: -2, yaw: 0.5});
  assert.deepStrictEqual([rig.position.x, rig.position.y, rig.position.z, rig.rotation.y], [1, 0.12, -2, 0.5]);
});

test("a rig that was already teleported and turned: landmarks measured in rig-local coordinates still give A at the origin", async () => {
  const {computeRoomTransform, applyToRig, toRigLocal} = await load();
  const rig = makeRig(3.2, -1.1, 2.1, 0.05); // teleported and turned
  // the physical landmarks as the controller reports them in the scene now
  const physA = worldOf(rig, {x: 0.4, y: 1.0, z: -0.6});
  const physB = worldOf(rig, {x: -1.2, y: 0.9, z: -2.0});
  const a = toRigLocal(rig, physA);
  const b = toRigLocal(rig, physB);
  near(a.x, 0.4); near(a.z, -0.6);
  const t = computeRoomTransform(a, b);
  applyToRig(rig, t);
  const wa = worldOf(rig, a);
  const wb = worldOf(rig, b);
  near(wa.x, 0); near(wa.z, 0);
  near(wb.z, 0); assert.ok(wb.x > 0);
  near(wb.x, Math.hypot(b.x - a.x, b.z - a.z));
});

test("re-calibration replaces the old transform (independent of the previous one)", async () => {
  const {computeRoomTransform, applyToRig, toRigLocal} = await load();
  const rig = makeRig();
  const A = {x: 1, y: 1, z: 1};
  const B = {x: 2, y: 1, z: 3};
  applyToRig(rig, computeRoomTransform(A, B));
  const first = {...rig.position, yaw: rig.rotation.y};
  // measure the same physical points again from the aligned rig, in local coordinates
  const a2 = toRigLocal(rig, worldOf(rig, A));
  const b2 = toRigLocal(rig, worldOf(rig, B));
  applyToRig(rig, computeRoomTransform(a2, b2));
  near(rig.position.x, first.x); near(rig.position.z, first.z); near(rig.rotation.y, first.yaw);
});

test("two users measuring the same two physical points from different origins agree on a third point", async () => {
  const {computeRoomTransform, applyToRig, toRigLocal} = await load();
  // physical room, metres; each user's XR origin is the pose (ox, oz, oyaw) in the room
  const physical = (p, o) => {
    // XR coordinates of a room point for a user whose origin sits at o with yaw o.yaw
    const dx = p.x - o.x;
    const dz = p.z - o.z;

    return {x: dx * Math.cos(o.yaw) - dz * Math.sin(o.yaw), y: p.y, z: dx * Math.sin(o.yaw) + dz * Math.cos(o.yaw)};
  };
  const A = {x: 2, y: 0.74, z: 1}; const B = {x: 5, y: 0.74, z: 2.5}; const C = {x: 3.3, y: 1.1, z: -0.8};
  const users = [{x: 0, z: 0, yaw: 0}, {x: -1.4, z: 3.7, yaw: 2.4}, {x: 6, z: -2, yaw: -1.1}];
  const results = users.map((o) => {
    const rig = makeRig();
    const t = computeRoomTransform(physical(A, o), physical(B, o));
    applyToRig(rig, t);
    return worldOf(rig, physical(C, o));
  });
  for (const r of results) {
    near(r.x, results[0].x, 1e-9); near(r.z, results[0].z, 1e-9);
  }
  // and the same as the room frame computed directly: A origin, +X toward B
  const L = Math.hypot(B.x - A.x, B.z - A.z);
  const ux = {x: (B.x - A.x) / L, z: (B.z - A.z) / L};
  const rx = (C.x - A.x) * ux.x + (C.z - A.z) * ux.z;
  const rz = -(C.x - A.x) * ux.z + (C.z - A.z) * ux.x;
  near(results[0].x, rx, 1e-9);
  near(Math.abs(results[0].z), Math.abs(rz), 1e-9);
  // the second user's goggles, seen by the first, land on the same scene point they stand on: nothing to check beyond equality above
  void toRigLocal;
});

test("baselineLength, baselineWarning, heightWarning and baselineLabel", async () => {
  const {baselineLength, baselineWarning, heightWarning, baselineLabel, CLOSE_WARNING, HEIGHT_WARNING} = await load();
  near(baselineLength({x: 1, z: 1}, {x: 4, z: 5}), 5);
  // the vertical component does not count
  near(baselineLength({x: 0, y: 0, z: 0}, {x: 2, y: 9, z: 0}), 2);
  assert.strictEqual(baselineWarning({x: 0, z: 0}, {x: 1.49, z: 0}), CLOSE_WARNING);
  assert.strictEqual(baselineWarning({x: 0, z: 0}, {x: 1.5, z: 0}), "");
  assert.strictEqual(baselineWarning({x: 0, z: 0}, {x: 2.31, z: 0}), "");
  assert.match(CLOSE_WARNING, /2 m or more apart/);
  assert.strictEqual(heightWarning({y: 0.74}, {y: 0.8}), "");
  assert.strictEqual(heightWarning({y: 0}, {y: 1.1}), HEIGHT_WARNING);
  assert.strictEqual(heightWarning({}, {}), "");
  assert.strictEqual(baselineLabel({x: 0, z: 0}, {x: 2.31, z: 0}), "A-B 2.31 m");
  assert.strictEqual(baselineLabel({x: 1, z: 1}, {x: 4, z: 5}), "A-B 5.00 m");
});
