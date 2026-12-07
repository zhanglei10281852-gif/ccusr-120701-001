import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshRig } from './helper.mjs';
import { AssignmentBook, PanelSession } from '../src/panel-shop.mjs';
import { runLinearShift, expectSecondGrantDenied } from '../src/scenarios.mjs';
import { synthImage } from '../src/pixels.mjs';
import { LINEAR_RULES } from '../src/planner.mjs';

test('完整展出与局部保底分流，唯一校准电源只批一次', async (t) => {
  const { rig } = await freshRig(t);
  const book = new AssignmentBook(rig);
  const { report } = await runLinearShift(rig, book, { fullSide: 'left' });

  // 工作人员选左板整牌，右板只保承诺区域
  assert.equal(book.evidence(report.full.label).owner, 'front');
  assert.deepEqual(book.evidence(report.kept.label).scope, [4, 8]);
  assert.equal(book.evidence(report.kept.label).owner, 'case');
  assert.equal(book.grants.fullGrantUsed, true);

  // 同一窗口第二次独立启动不能拼成一次完整刷新
  assert.equal(await expectSecondGrantDenied(book, 'right'), true);
});

test('右板反排：物理列序与读者坐标正确互换且读回相符', async (t) => {
  const { rig } = await freshRig(t);
  const s = new PanelSession('right', rig.panelRight, rig.optRight, rig.power);
  const img = synthImage(5, 3);
  await s.tick(1200);
  await s.stageRow(3, img);
  await s.tick(1202);
  await s.pulse('draw', 'R2', { temp: 16 });
  const state = await s.read();
  // 右板物理列 0 承载读者列 11
  assert.equal(state.display[3 * 12 + 0], img[3 * 12 + 11]);
  assert.equal(state.display[3 * 12 + 11], img[3 * 12]);
  // 独立光学读回按板向翻回后与读者图逐点一致
  const frame = await s.opticalScan('PROBE', [3, 4]);
  const reader = AssignmentBook.frameToReader(frame);
  assert.deepEqual(reader, img.slice(36, 48));
});

test('排队中的 DMA 不是已显示图像，掉电即丢', async (t) => {
  const { rig } = await freshRig(t);
  const s = new PanelSession('left', rig.panelLeft, rig.optLeft, rig.power);
  const img = synthImage(8, 1);
  await s.tick(1200);
  await s.stageRow(1, img);
  const staged = await s.read();
  assert.equal(staged.stage.length, 1);
  assert.ok(staged.display.every((v) => v === 0)); // 仅入缓冲，物理屏仍空白
  // 重启：已着色显示保留（此处为空白），DMA 队列清空
  await rig.reboot('panelLeft');
  const cold = await s.read();
  assert.equal(cold.stage.length, 0);
  assert.equal(cold.boot, 2);
});

test('不合格温段不能留下可成签的新图', async (t) => {
  const { rig } = await freshRig(t);
  const s = new PanelSession('right', rig.panelRight, rig.optRight, rig.power);
  const img = synthImage(12, 2);
  await s.tick(1200);
  await s.stageRow(2, img);
  await s.tick(1202);
  // R2 暖档 14–20，10 度越带，严格策略直接拒绝
  await assert.rejects(() => s.pulse('draw', 'R2', { temp: 10 }), /outside qualified band/);
});

test('低能量侧路不能做整牌高档刷新', async (t) => {
  const { rig } = await freshRig(t);
  const book = new AssignmentBook(rig);
  assert.throws(
    () => book.lowLaneCheck('left', [0, 8], { energyMj: 70 }),
    /low energy lane/,
  );
  // 局部承诺区域、能量在侧路上限内才允许
  const v = book.lowLaneCheck('left', [0, 4], { energyMj: 70 });
  assert.equal(v.ok, true);
  assert.ok(LINEAR_RULES.boards.left.lowEnergyPeakMj >= 70);
});
