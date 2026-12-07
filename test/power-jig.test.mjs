import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshRig } from './helper.mjs';
import { PowerProbe } from '../src/panel-shop.mjs';
import { rpc } from '../src/transport.mjs';

test('校准电源接触证据：同接头 attach/sample/detach，错接头被拒', async (t) => {
  const { rig } = await freshRig(t);
  const p = new PowerProbe(rig.power);
  await p.attach(1200, 'L-301', 'J2-calibrated-supply');
  await p.sample(1210, 'L-301', 'J2-calibrated-supply', 3250, 130);
  const held = await p.read();
  assert.equal(held.holder.chip, 'L-301');
  assert.equal(held.holder.lead, 'J2-calibrated-supply');
  assert.equal(held.observations.length, 1);

  // 不同芯片/接头不能借用当前接触
  const bad = await rpc(rig.power.port, {
    op: 'sample', boot: 1, at: 1220, chip: 'R-301', lead: 'J2-calibrated-supply', mv: 3000, ma: 100,
  });
  assert.match(bad.error, /local contact/);

  // 缺少接触见证也被拒
  const noWitness = await rpc(rig.power.port, {
    op: 'attach', boot: 1, at: 1230, chip: 'R-301', lead: 'other',
  });
  assert.match(noWitness.error, /local contact/);

  await p.detach(1240, 'L-301', 'J2-calibrated-supply');
  const freed = await p.read();
  assert.equal(freed.holder, null);
});

test('电源重开保存实体接头原样记录但本机钟重启', async (t) => {
  const { rig } = await freshRig(t);
  const p = new PowerProbe(rig.power);
  await p.attach(1200, 'L-301', 'J2');
  await p.sample(1210, 'L-301', 'J2', 3200, 120);
  await rig.reboot('power');
  const after = await p.read();
  assert.equal(after.boot, 2);
  assert.equal(after.clock, 0);              // 本机钟重启
  assert.equal(after.observations.length, 1); // 原接头记录保留
});

test('电源时间不能倒流', async (t) => {
  const { rig } = await freshRig(t);
  const p = new PowerProbe(rig.power);
  await p.attach(1200, 'L-301', 'J2');
  const back = await rpc(rig.power.port, {
    op: 'sample', boot: 1, at: 1100, chip: 'L-301', lead: 'J2', mv: 3000, ma: 50,
  });
  assert.match(back.error, /boot\/time/);
});
