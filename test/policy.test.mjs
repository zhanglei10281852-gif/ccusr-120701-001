import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  canGrantFullRefresh, judgePartial, inBand, classOfCharge, reachableClasses, decrementCaps, LINEAR_RULES,
} from '../src/planner.mjs';
import {
  correlation, perPixelError, maxAbsError, encodePacked2, decodePacked2,
  linearReaderIndex, waveReaderIndex, parseLegacyRanges,
} from '../src/pixels.mjs';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

test('校准窗口授权：窗口/温带/能量任一不符即拒，全局只批一次', () => {
  const ledger = { fullGrantUsed: false };
  const good = { window: [1200, 2250], temp: 20, energyMj: 430 };
  assert.equal(canGrantFullRefresh('left', good, ledger).ok, true);
  ledger.fullGrantUsed = true;
  const again = canGrantFullRefresh('left', good, ledger);
  assert.equal(again.ok, false);
  assert.match(again.reasons.join(), /already spent/);

  ledger.fullGrantUsed = false;
  assert.equal(canGrantFullRefresh('left', { ...good, temp: 4 }, ledger).ok, false); // 越温
  assert.equal(canGrantFullRefresh('left', { ...good, energyMj: 999 }, ledger).ok, false); // 越能
  assert.equal(canGrantFullRefresh('left', { ...good, window: [900, 2000] }, ledger).ok, false); // 越窗
});

test('局部额度：残像、每点误差、温带同时判定', () => {
  assert.equal(judgePartial('right', { residue: 18, maxError: 7, temp: 16, waveId: 'R2' }).ok, true);
  assert.equal(judgePartial('right', { residue: 19, maxError: 7, temp: 16, waveId: 'R2' }).ok, false);
  assert.equal(judgePartial('right', { residue: 10, maxError: 8, temp: 16, waveId: 'R2' }).ok, false); // 半开
  // R1 冷档 7–13，16 度越带
  assert.equal(judgePartial('right', { residue: 10, maxError: 5, temp: 16, waveId: 'R1' }).ok, false);
  assert.equal(judgePartial('right', { residue: 10, maxError: 5, temp: 10, waveId: 'R1' }).ok, true);
});

test('半开误差与相关性阈值', () => {
  const a = [10, 20, 30, 40];
  assert.deepEqual(perPixelError(a, [10, 27, 30, 45]), [0, 7, 0, 5]);
  assert.equal(maxAbsError(a, [10, 28, 30, 40]), 8);
  assert.equal(correlation(a, a), 1);
  assert.ok(correlation(a, [40, 30, 20, 10]) < LINEAR_RULES.correlationMin);
});

test('坐标映射：右线性板列反排、R-301 波板全翻转', () => {
  assert.equal(linearReaderIndex('left', 2, 3), 27);
  assert.equal(linearReaderIndex('right', 2, 0), 2 * 12 + 11);
  assert.equal(linearReaderIndex('right', 2, 11), 2 * 12 + 0);
  assert.equal(waveReaderIndex('R-301', 0, 0), 7 * 12 + 11);
  assert.equal(waveReaderIndex('L-301', 0, 0), 0);
});

test('两位灰阶打包/解包往返', () => {
  const classes = [0, 1, 2, 3, 0, 1, 2, 3, 0, 1, 2, 3];
  const buf = encodePacked2(classes);
  assert.equal(buf.length, 3);
  assert.deepEqual(decodePacked2(buf), classes);
});

test('legacy 0x791f 帧解析与 CRC 校验', () => {
  const buf = readFileSync(fileURLToPath(new URL('../fixtures/legacy-ranges.bin', import.meta.url)));
  const frames = parseLegacyRanges(buf);
  assert.equal(frames.length, 2);
  assert.equal(frames[0].station, 1);
  assert.deepEqual(frames[0].pixels.length, (4 - 0) * 12);
});

test('电荷分级与共享电容递减', () => {
  assert.equal(classOfCharge(-9), 0);
  assert.equal(classOfCharge(0), 1);
  assert.equal(classOfCharge(2), 2);
  assert.equal(classOfCharge(9), 3);
  const r = reachableClasses(0, 4, 2); // +8 一步到 class3
  assert.equal(r.afterCharge, 8);
  assert.equal(r.classAfter, 3);
  const caps = [1, 1, 1, 1];
  const next = decrementCaps(caps, '000000000000', 12); // 四 lane 都活动
  assert.deepEqual(next, [0, 0, 0, 0]);
  assert.deepEqual(decrementCaps([2, 2, 2, 2], '111111111111', 12), [2, 2, 2, 2]); // 全浮点不耗电
});

test('温带半开包含边界', () => {
  assert.equal(inBand(14, [14, 20]), true);
  assert.equal(inBand(20, [14, 20]), true);
  assert.equal(inBand(13.9, [14, 20]), false);
});
