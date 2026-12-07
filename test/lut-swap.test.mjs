import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { freshRig } from './helper.mjs';
import { LutStore, WaveSession, StickerOptic } from '../src/wave-shop.mjs';
import { runLutSwap } from '../src/scenarios.mjs';

const lut3 = () => readFileSync(fileURLToPath(new URL('../fixtures/wave-lut-3.bin', import.meta.url)));

test('半页断电保护旧槽：半套表 CRC 失败且不可采用，整屏旧范围继续用旧表', async (t) => {
  const { rig } = await freshRig(t);
  const store = new LutStore(rig.lut);
  const image = lut3();
  const before = await store.read();
  assert.equal(before.adopt, 'A');

  let torn = false;
  try {
    await store.flashImage(4400, 'B', image, { tornPage: 2, tornBytes: 8 });
  } catch (e) { torn = e.code === 'LUT_TORN'; }
  assert.equal(torn, true);

  await rig.reboot('lut');
  const after = await store.read();
  assert.equal(after.adopt, 'A'); // 当前采用槽仍是旧表
  const half = Buffer.from(after.slotB, 'hex');
  assert.notEqual(crc32(half.subarray(0, 56)), half.readUInt32LE(56));
  await assert.rejects(() => store.adopt(4440, 'B'), /torn|bad/);
});

test('完整写入并独立读到 CRC 后才采用新表，旧端仍可打开旧版签件', async (t) => {
  const { rig } = await freshRig(t);
  const out = await runLutSwap(rig, fileURLToPath(new URL('../fixtures/wave-lut-3.bin', import.meta.url)));
  assert.equal(out.torn, true);
  assert.equal(out.stillAdoptedA, true);
  assert.equal(out.adoptedAfter, 'B');
  assert.equal(out.crcMatches, true);
  assert.equal(out.appliedRevision, 3);
  assert.equal(out.legacyRevision, 1); // L-301 旧标尺不受影响
});

test('插针偏旧一档真实失配，重新校换后才能驱动；旧两位灰度证明保留', async (t) => {
  const { rig } = await freshRig(t);
  const out = await runLutSwap(rig, fileURLToPath(new URL('../fixtures/wave-lut-3.bin', import.meta.url)));
  assert.equal(out.pinMismatch, true);
  assert.equal(out.appliedRevision, 3);
  // v3 要求 lane2 倍乘（字节15=4），偏旧一档 pad=0 时 apply 必须被拒
  const image = lut3();
  const ws = new WaveSession('R-301', rig.waveR, rig.lut);
  await ws.read();
  await ws.attachSticker('PIN');
  await ws.sensorPad(0);
  await assert.rejects(
    () => ws.applyLut(image[4], image.readUInt32LE(56)),
    /actual installed LUT|differs/,
  );
});

test('料号相同但连接倍数不同，不能让这轮灰阶按半套表运行', async (t) => {
  const { rig } = await freshRig(t);
  // 直接写一份与 v3 同料号(device 769)但 pad 字节不同的表
  const store = new LutStore(rig.lut);
  const image = Buffer.from(lut3());
  image[15] = 0; // 去掉 lane2 倍乘标记，CRC 需重算
  image.writeUInt32LE(crc32(image.subarray(0, 56)), 56);
  await store.flashImage(4500, 'B', image);
  await store.adopt(4545, 'B');

  const ws = new WaveSession('R-301', rig.waveR, rig.lut);
  await ws.read();
  await ws.attachSticker('PART');
  await ws.sensorPad(4); // 实际接线仍是 lane2 倍乘
  await assert.rejects(
    () => ws.applyLut(image[4], image.readUInt32LE(56)),
    /differs/,
  );
});

test('新表新签由新光学座按新标尺中心确认，旧标尺中心不适用', async (t) => {
  const { rig } = await freshRig(t);
  await runLutSwap(rig, fileURLToPath(new URL('../fixtures/wave-lut-3.bin', import.meta.url)));
  const ws = new WaveSession('R-301', rig.waveR, rig.lut);
  await ws.read();
  await ws.resetPanel();
  await ws.attachSticker('NEWOPT');
  await ws.setDirection(0);
  await ws.sensorPad(4);
  const store = new LutStore(rig.lut);
  const { image } = await store.adoptedImage();
  await ws.applyLut(image[4], image.readUInt32LE(56));
  await ws.setCaps([6, 6, 6, 6]);
  // lane2 倍乘：正驱 class3，其余正驱 class2
  await ws.pulseRow(6, '222111022111', 16);
  const frame = await new StickerOptic(rig.stickerR.port).measure(6, 7);
  assert.equal(frame.lut, 3);
  assert.equal(frame.sticker, 'NEWOPT');
  // 新中心 class3=230；用旧中心 232 也会落到 class3，但 class2 新中心169 与旧164 可区分
  const centersNew = [24, 83, 169, 230];
  const classes = frame.pixels.map((v) => centersNew.reduce((b, c, i, a) =>
    Math.abs(v - c) < Math.abs(v - a[b]) ? i : b, 0));
  assert.deepEqual(classes, [2, 2, 2, 1, 1, 1, 0, 3, 3, 1, 1, 1]);
});
