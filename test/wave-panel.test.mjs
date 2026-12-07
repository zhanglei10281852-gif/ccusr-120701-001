import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshRig } from './helper.mjs';
import { WaveSession, StickerOptic, LutStore } from '../src/wave-shop.mjs';
import { runWaveBadge, synthWaveTarget, driveForRow, writeLegacyCredential, verifyWithLegacyView } from '../src/scenarios.mjs';
import { classOfCharge } from '../src/planner.mjs';

test('公共电极板：贴码前光学拒读，贴码后按真实灰阶实读', async (t) => {
  const { rig } = await freshRig(t);
  // L-301 无插针倍乘（multipliers=0），合成目标最高只到 class2
  const out = await runWaveBadge(rig, { unitKey: 'waveL', label: 'SYN-GL', lutRevision: 1, multipliers: 0, maxClass: 2 });
  assert.equal(out.seatNotReady, true);
  assert.equal(out.frame.sticker, 'SYN-GL');
  assert.deepEqual(out.opticalClasses, out.targetClasses);
});

test('一行内三列共享电容：耗尽后不能承诺下一行完整着色', async (t) => {
  const { rig } = await freshRig(t);
  const ws = new WaveSession('L-301', rig.waveL, null);
  await ws.read();
  await ws.attachSticker('CAP');
  await ws.applyLut(1);
  // 四个电容都只给 1：第一行四个 lane 都活动后全部耗空
  await ws.setCaps([1, 1, 1, 1]);
  const drive = '000000000000'; // 全负，四个 lane 均活动
  await ws.pulseRow(0, drive, 9);
  const mid = await ws.read();
  assert.deepEqual(mid.caps, [0, 0, 0, 0]);
  // 再刷下一行：lane 已空，像素电荷无法改变（不能凭寄存器目标推定灰阶）
  const before = [...mid.charge.slice(12, 24)];
  await ws.pulseRow(1, drive, 9);
  const after = await ws.read();
  assert.deepEqual(after.charge.slice(12, 24), before);
});

test('半相位掉电：已采用的原生半行真实变化，后半行保持旧电荷', async (t) => {
  const { rig } = await freshRig(t);
  const ws = new WaveSession('L-301', rig.waveL, null);
  await ws.read();
  await ws.attachSticker('CUT');
  await ws.applyLut(1);
  await ws.setCaps([5, 5, 5, 5]);
  const drive = '000000111222'; // 前6列负向活动，后6列浮点
  await ws.pulseRow(2, drive, 9, { cutAfter: 7 });
  const s = await ws.read();
  const frame = s.actualFrame.at(-1);
  // 前7列中前6列被驱动（列6浮点不计 changed），后5列未采用
  assert.equal(frame.n, 7);
  assert.deepEqual(frame.changed, [24, 25, 26, 27, 28, 29]);
  for (let c = 7; c < 12; c++) assert.equal(s.charge[24 + c], 0); // 后半行仍旧
});

test('相同目标灰度、不同初始电荷需要不同方向/次数的波形', async (t) => {
  const { rig } = await freshRig(t);
  const ws = new WaveSession('L-301', rig.waveL, null);
  await ws.read();
  await ws.attachSticker('CHG');
  await ws.applyLut(1);
  await ws.setCaps([9, 9, 9, 9]);
  // L-301 无存储盘，冷温(9)下板内回退步进为 ±1，可逐步精确控制灰阶
  // 像素0从电荷0(class1)出发：负向一步(-1)落到 class0
  await ws.pulseRow(0, '011111111111', 9);
  const a = await ws.read();
  assert.equal(a.charge[0], -1);
  assert.equal(classOfCharge(a.charge[0]), 0);
  // 另一像素先连续正推到 +2（class2），证明同一目标灰度在不同初始电荷下需要不同次数
  await ws.pulseRow(1, '211111111111', 9); // +1 -> class1
  let s = await ws.read();
  assert.equal(s.charge[12], 1);
  assert.equal(classOfCharge(s.charge[12]), 1);
  await ws.pulseRow(1, '211111111111', 9); // 再 +1 -> class2
  s = await ws.read();
  assert.equal(s.charge[12], 2);
  assert.equal(classOfCharge(s.charge[12]), 2);
  // 从 class2 回到 class0 需要两次负向（每次 -1），单次不够
  await ws.pulseRow(1, '011111111111', 9);
  s = await ws.read();
  assert.equal(s.charge[12], 1);
  assert.equal(classOfCharge(s.charge[12]), 1);
  await ws.pulseRow(1, '011111111111', 9);
  s = await ws.read();
  assert.equal(s.charge[12], 0);
  assert.equal(classOfCharge(s.charge[12]), 1); // 电荷0 属 class1，再负向才到 class0
  await ws.pulseRow(1, '011111111111', 9);
  s = await ws.read();
  assert.equal(classOfCharge(s.charge[12]), 0); // 与像素0同一目标，但用了更多步
});

test('旧接件端整行灰阶凭据可被 legacy-view 独立复查', async (t) => {
  const { dir } = await freshRig(t);
  const target = synthWaveTarget(4, 2);
  const classes = [...target[0], ...target[1]];
  const path = writeLegacyCredential(dir, 'cred.bin', {
    station: 1, body: 17, label: 901, first: 6, last: 8, classes,
  });
  const v = await verifyWithLegacyView(path, 1);
  assert.equal(v.label, 901);
  assert.deepEqual(v.pixels, classes);
});

test('朝向翻转：R-301 物理全翻转后读者面与物理索引正确映射', async (t) => {
  const { rig } = await freshRig(t);
  const ws = new WaveSession('R-301', rig.waveR, rig.lut);
  await ws.read();
  await ws.attachSticker('ORI');
  await ws.setDirection(180);
  const s = await ws.read();
  assert.equal(s.orientation, 180);
  const reader = ws.readerIndices(s);
  // 读者 (0,0) 对应物理 (7,11)
  assert.equal(reader[0], s.indices[7 * 12 + 11]);
});
