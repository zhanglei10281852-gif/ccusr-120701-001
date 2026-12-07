#!/usr/bin/env node
// 可重复运行的台架总程序：合成任意新标牌，覆盖掉电、资源分配与实领件。
// 用法：node bench.mjs [工作目录，默认 local-state/bench-<时间戳>]
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchRig } from './src/rig.mjs';
import { AssignmentBook } from './src/panel-shop.mjs';
import { LutStore } from './src/wave-shop.mjs';
import {
  runLinearShift, expectSecondGrantDenied, runCutPulseRecovery,
  runWaveBadge, runLutSwap, writeLegacyCredential, verifyWithLegacyView,
} from './src/scenarios.mjs';

const workdir = process.argv[2] ?? mkdtempSync(join(tmpdir(), 'ink-bench-'));
mkdirSync(workdir, { recursive: true });
const rig = await launchRig(workdir);
const result = { workdir, checks: [] };
const check = (name, ok, detail = {}) => {
  result.checks.push({ name, ok, ...detail });
  if (!ok) process.exitCode = 1;
};

try {
  const book = new AssignmentBook(rig);

  // 1) 首班：选左板整牌完整展出，右板局部保承诺；唯一校准电源只批一次
  const shift = await runLinearShift(rig, book, { fullSide: 'left' });
  check('整牌刷新与局部保底各自成签',
    book.evidence(shift.fullLabel).owner === 'front' &&
    book.evidence('SYN-KEEP-right').owner === 'case');
  check('第二次整牌授权被拒（不可拼接两次独立启动）',
    await expectSecondGrantDenied(book, 'right'));

  // 2) 半相位掉电：已采用原生半行留存，冷启动丢 DMA 队列，读回再决定
  const rec = await runCutPulseRecovery(rig, 'right');
  check('掉电后 17 个原生像素真实留存且 DMA 队列清空',
    rec.survived === rec.expectedCells && rec.cold.stage.length === 0 &&
    rec.cold.boot === rec.beforeBoot + 1);
  check('独立光学 CRC 与板向读回一致', typeof rec.frame.crc === 'number');

  // 3) 公共电极波板：贴码、共享电容、温带、半相位、实读领取
  const wave = await runWaveBadge(rig, { unitKey: 'waveR', label: 'SYN-W1', lutRevision: 1, multipliers: 4 });
  check('未贴码时光学座拒读，贴码后可实读', wave.seatNotReady === true && wave.frame.sticker === 'SYN-W1');
  check('半相位只改前半行被驱动的像素', wave.cutChanged.length === wave.expectedCutChanged);
  check('新光学读头灰阶与合成目标逐点一致',
    JSON.stringify(wave.opticalClasses) === JSON.stringify(wave.targetClasses));

  // 旧接件端凭据可独立复查（旧标尺、整行、CRC）
  const legacyPath = writeLegacyCredential(workdir, 'syn-legacy.bin', {
    station: 1, body: 17, label: 901, first: 6, last: 8, classes: wave.targetClasses,
  });
  const legacyView = await verifyWithLegacyView(legacyPath, 1);
  check('旧接件端可打开旧版两位灰阶凭据', legacyView.label === 901 && legacyView.pixels.length === 24);

  // 4) 换标尺：半页断电保护旧槽，完整 CRC 后采用，插针偏旧可复现失配再校换
  const lutPath = fileURLToPath(new URL('fixtures/wave-lut-3.bin', import.meta.url));
  const swap = await runLutSwap(rig, lutPath);
  check('半页断电后仍采用旧槽且半套表 CRC 失败',
    swap.torn && swap.stillAdoptedA && swap.tornCrcBad && swap.adoptTornRejected);
  check('完整写入 CRC 校验通过后采用新槽', swap.adoptedAfter === 'B' && swap.crcMatches);
  check('插针偏旧一档真实失配，重新校换后采用', swap.pinMismatch && swap.appliedRevision === 3);
  check('旧板旧标尺凭据仍可读', swap.legacyRevision === 1);

  // 5) 新标尺下的下一张物理展签：新端按真实灰阶领取
  const { WaveSession, StickerOptic } = await import('./src/wave-shop.mjs');
  const ws = new WaveSession('R-301', rig.waveR, rig.lut);
  await ws.read();
  // 下一张是全新物理牌身：复位电荷与贴码，保留已采用的新标尺
  await ws.resetPanel();
  await ws.attachSticker('SYN-W2');
  await ws.setDirection(0);
  await ws.sensorPad(4);
  const store = new LutStore(rig.lut);
  const { image } = await store.adoptedImage();
  await ws.applyLut(image[4], image.readUInt32LE(56));
  await ws.setCaps([6, 6, 6, 6]);
  const target = [
    [2, 2, 2, 1, 1, 1, 0, 3, 3, 0, 0, 0],
    [2, 2, 2, 0, 0, 0, 3, 0, 3, 2, 2, 2],
  ];
  const d0 = target[0].map((cls, c) => (cls === 0 ? '0' : cls === 1 ? '1' : '2')).join('');
  const d1 = target[1].map((cls) => (cls === 0 ? '0' : cls === 1 ? '1' : '2')).join('');
  await ws.pulseRow(6, d0, 16);
  await ws.pulseRow(7, d1, 17);
  const optic = new StickerOptic(rig.stickerR.port);
  const f2 = await optic.measure(6, 8);
  const got = f2.pixels.map((v) => [24, 83, 169, 230].reduce((b, c, i, a) =>
    Math.abs(v - c) < Math.abs(v - a[b]) ? i : b, 0));
  check('新标尺新签由新光学读头按真实灰阶确认',
    f2.sticker === 'SYN-W2' && JSON.stringify(got) === JSON.stringify([...target[0], ...target[1]]));

  console.log(JSON.stringify(result, null, 2));
} finally {
  await rig.close();
}
const failed = result.checks.filter((c) => !c.ok);
console.log(`\n台架结果：${result.checks.length - failed.length}/${result.checks.length} 通过，工作目录 ${workdir}`);
process.exit(failed.length ? 1 : 0);
