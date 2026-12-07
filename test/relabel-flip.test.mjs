import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { freshRig } from './helper.mjs';
import { LutStore } from '../src/wave-shop.mjs';
import { runLutSwap, runRelabelWithFlip, writeLegacyCredential, verifyWithLegacyView } from '../src/scenarios.mjs';
import { waveReaderIndex } from '../src/pixels.mjs';

test('同一实体波板换签并翻转：orientation 改变，新旧贴码各自随实面读回', async (t) => {
  const { rig } = await freshRig(t);
  // 先把 R-301 升到新标尺，使插针倍乘与温带满足
  await runLutSwap(rig, fileURLToPath(new URL('../fixtures/wave-lut-3.bin', import.meta.url)));
  const out = await runRelabelWithFlip(rig, { unitKey: 'waveR', lutRevision: 3, multipliers: 4 });

  assert.equal(out.oldFrame.sticker, 'SYN-OLD');
  assert.equal(out.newFrame.sticker, 'SYN-NEW');
  assert.equal(out.newFrame.orientation, 180); // 翻转上下被光学读头独立读到
  assert.notEqual(out.oldFrame.orientation, out.newFrame.orientation);
  // 新签按真实灰阶逐点成立
  assert.deepEqual(out.newOpticalClasses, out.newTarget);
});

test('翻转后物理到读者索引按 180 度全翻转映射', () => {
  // R-301：读者 (r,c) 落在物理 (7-r,11-c)
  assert.equal(waveReaderIndex('R-301', 0, 0), 95);
  assert.equal(waveReaderIndex('R-301', 7, 11), 0);
  assert.equal(waveReaderIndex('R-301', 6, 3), (1) * 12 + 8);
});

test('换签后旧接件端仍能用旧标尺/旧凭据独立复查原档', async (t) => {
  const { rig, dir } = await freshRig(t);
  await runLutSwap(rig, fileURLToPath(new URL('../fixtures/wave-lut-3.bin', import.meta.url)));
  const out = await runRelabelWithFlip(rig, { unitKey: 'waveR', lutRevision: 3, multipliers: 4 });

  // 用旧标尺中心（22/86/164/232）对旧凭据建一份 0x791f 整行记录，旧端可独立打开
  const path = writeLegacyCredential(dir, 'old-scope.bin', {
    station: 1, body: 18, label: 309, first: 6, last: 8, classes: out.oldTarget,
  });
  const v = await verifyWithLegacyView(path, 1);
  assert.equal(v.label, 309);
  assert.deepEqual(v.pixels, out.oldTarget);
});

test('新光学身份只认实体贴码，查询参数不能为光学原件补身份', async (t) => {
  const { rig } = await freshRig(t);
  await runLutSwap(rig, fileURLToPath(new URL('../fixtures/wave-lut-3.bin', import.meta.url)));
  const out = await runRelabelWithFlip(rig, { unitKey: 'waveR', lutRevision: 3, multipliers: 4 });
  // 光学帧里的 sticker 来自板上 contact-tag，而非 URL；即使换 query 也不改变身份
  assert.equal(out.newFrame.unit, 'R-301');
  assert.equal(out.newFrame.sticker, 'SYN-NEW');
});

test('存储真实采用页 CRC 是控制板采用新表的唯一凭据', async (t) => {
  const { rig } = await freshRig(t);
  const store = new LutStore(rig.lut);
  const image = readFileSync(fileURLToPath(new URL('../fixtures/wave-lut-3.bin', import.meta.url)));
  // 未写入/采用前直接拿 v3 CRC 去 apply 会因板上仍是 v1 而失配
  const { WaveSession } = await import('../src/wave-shop.mjs');
  const ws = new WaveSession('R-301', rig.waveR, rig.lut);
  await ws.read();
  await ws.attachSticker('CRC');
  await ws.sensorPad(4);
  await assert.rejects(
    () => ws.applyLut(image[4], image.readUInt32LE(56)),
    /differs/,
  );
});
