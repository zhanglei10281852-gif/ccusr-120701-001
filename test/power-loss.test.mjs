import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshRig } from './helper.mjs';
import { PanelSession, AssignmentBook } from '../src/panel-shop.mjs';
import { runCutPulseRecovery, repairAfterRecovery } from '../src/scenarios.mjs';
import { synthImage, maxAbsError } from '../src/pixels.mjs';

test('半相位掉电：已采用原生半行留存，后半行仍旧，冷启动读回再决定', async (t) => {
  const { rig } = await freshRig(t);
  const rec = await runCutPulseRecovery(rig, 'right');

  // 17 个原生像素的采用事实写进历史且重启后仍在；DMA 队列丢失、boot 加一
  assert.equal(rec.survived, 17);
  assert.equal(rec.cold.stage.length, 0);
  assert.equal(rec.cold.boot, rec.beforeBoot + 1);

  // 独立光学读回（读者方向）与盘上物理显示一致，且未着色的后半行仍为初值 0
  const state = rec.cold;
  const frameView = AssignmentBook.frameToReader(rec.frame);
  const readerView = rec.s.readerView(state.display).slice(48, 72);
  assert.equal(maxAbsError(frameView, readerView), 0);
});

test('右板反排时 cut_after 按物理列序采用，逐点可核对', async (t) => {
  const { rig } = await freshRig(t);
  const s = new PanelSession('right', rig.panelRight, rig.optRight, rig.power);
  // 确定性非零图，避免随机像素恰好为 0
  const img = Array.from({ length: 96 }, (_, i) => 20 + (i % 200));
  await s.tick(3720);
  await s.stageRow(4, img);
  await s.tick(3722);
  await s.stageRow(5, img);
  await s.tick(3743);
  const cut = await s.pulse('trim', 'R2', { cutAfter: 17, temp: 16 });
  assert.equal(cut.history.at(-1).native_cells, 17);
  const state = await s.read();
  // 行4物理列0..11 全部采用
  for (let pc = 0; pc < 12; pc++) assert.notEqual(state.display[4 * 12 + pc], 0);
  // 行5仅 5 个原生单元格采用；右板在 pulse 时反排，实际落到物理列 7..11
  for (let pc = 7; pc < 12; pc++) assert.notEqual(state.display[5 * 12 + pc], 0);
  for (let pc = 0; pc < 7; pc++) assert.equal(state.display[5 * 12 + pc], 0);
});

test('修复只补仍有证的缺位，超局部额度的整板重刷被拒', async (t) => {
  const { rig } = await freshRig(t);
  const rec = await runCutPulseRecovery(rig, 'right');
  // 残像在额度内、温段合格：允许继续 trim
  const { after } = await repairAfterRecovery(rec.s, rec.nextImage, { residue: 12, temp: 16 });
  assert.equal(after.history.at(-1).phase, 'trim');

  // 残像超过 18 的局部额度，策略必须拒绝（不能重复刷整个领件记录）
  const { judgePartial } = await import('../src/planner.mjs');
  const verdict = judgePartial('right', { residue: 19, maxError: 5, temp: 16, waveId: 'R2' });
  assert.equal(verdict.ok, false);
  assert.match(verdict.reasons.join(), /residue/);
});

test('冷启动不能把中心已发图当成可领新内容', async (t) => {
  const { rig } = await freshRig(t);
  const rec = await runCutPulseRecovery(rig, 'right');
  const book = new (await import('../src/panel-shop.mjs')).AssignmentBook(rig);
  // 只对已被独立光学证实的行段 [4,6) 建签；越界范围无帧即失败
  const frame = rec.frame; // 帧范围恰为 [4,6)
  const readerView = AssignmentBook.frameToReader(frame);
  await book.camera('front', 'SYN-PROVEN', 'ph', [4, 6], frame);
  await book.take('front', 'SYN-PROVEN', 'ph', [4, 6], readerView, frame);
  assert.equal(book.ownerOf('SYN-PROVEN'), 'front');
});
