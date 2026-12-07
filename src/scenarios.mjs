import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { spawn } from 'node:child_process';
import {
  W, synthImage,
} from './pixels.mjs';
import { PanelSession, PowerProbe, AssignmentBook } from './panel-shop.mjs';
import { WaveSession, StickerOptic, LutStore, buildLegacyRange, classesFromOptical } from './wave-shop.mjs';
import { LINEAR_RULES, WAVE_RULES, classOfCharge, judgePartial } from './planner.mjs';

// ---------- 线性板班次：保底图、唯一校准窗口分配、整牌/局部两条出路 ----------
export async function runLinearShift(rig, book, { fullSide = 'left', clock0 = 1200 } = {}) {
  const localSide = { left: 'front', right: 'case' };
  const otherSide = fullSide === 'left' ? 'right' : 'left';
  const sessions = {
    left: new PanelSession('left', rig.panelLeft, rig.optLeft, rig.power),
    right: new PanelSession('right', rig.panelRight, rig.optRight, rig.power),
  };
  const power = new PowerProbe(rig.power);
  const report = { fullSide, otherSide, steps: [] };

  // 两张程序化保底图（不使用题面预置展签）
  const base = {
    left: synthImage(11, 1),
    right: synthImage(22, 2),
  };
  const baseScope = { left: [0, 4], right: [4, 8] };

  // 低能量侧路建立各自承诺区域
  for (const side of ['left', 'right']) {
    const s = sessions[side];
    await s.tick(clock0);
    book.lowLaneCheck(side, baseScope[side], { energyMj: 70 });
    for (let row = baseScope[side][0]; row < baseScope[side][1]; row++) {
      await s.stageRow(row, base[side]);
      await s.tick(s.clock + 2);
    }
    await s.pulse('draw', side === 'right' ? 'R2' : 'L2', { temp: side === 'right' ? 16 : 20 });
    report.steps.push({ side, kind: 'low-lane base commit', scope: baseScope[side] });
  }

  // 唯一校准电源：接触证据 + 授权（另一块再申请会被拒）
  const cfg = LINEAR_RULES.boards[fullSide];
  await power.attach(clock0 + 5, cfg.chip, 'J2-calibrated-supply');
  await power.sample(clock0 + 6, cfg.chip, 'J2-calibrated-supply', 3250, 130);
  const grant = book.requestFullGrant(fullSide, {
    window: [clock0, clock0 + cfg.fullMs + 40],
    temp: cfg.actualTemp[0] + 1,
    energyMj: cfg.fullEnergyMj[0] + 12,
  });
  report.grant = grant;

  const fullImage = synthImage(fullSide === 'left' ? 31 : 41, 9);
  const fullLabel = fullSide === 'left' ? 'SYN-A-FULL' : 'SYN-B-FULL';
  await sessions[fullSide].fullEraseAndDraw(fullImage, fullSide === 'right' ? 'R2' : 'L2', grant);
  await power.sample(clock0 + 120, cfg.chip, 'J2-calibrated-supply', 3210, 128);
  await power.detach(clock0 + 130, cfg.chip, 'J2-calibrated-supply');

  const fullFrame = await sessions[fullSide].opticalScan(fullLabel, [0, 8]);
  const fullView = sessions[fullSide].frameReaderView(fullFrame);
  await book.camera(localSide[fullSide], fullLabel, 'photo-' + fullLabel, [0, 8], fullFrame, { at: clock0 + 200 });
  await book.take(localSide[fullSide], fullLabel, 'photo-' + fullLabel, [0, 8], fullView, fullFrame, { at: clock0 + 210 });
  report.full = { label: fullLabel, desk: localSide[fullSide], crc: fullFrame.crc };

  // 另一块：低能量侧路只保原承诺区域，按已有范围领用
  const kept = baseScope[otherSide];
  const keepFrame = await sessions[otherSide].opticalScan('SYN-KEEP-' + otherSide, kept);
  const keepView = sessions[otherSide].frameReaderView(keepFrame);
  await book.camera(localSide[otherSide], 'SYN-KEEP-' + otherSide, 'photo-keep', kept, keepFrame);
  await book.take(localSide[otherSide], 'SYN-KEEP-' + otherSide, 'photo-keep', kept, keepView, keepFrame);
  report.kept = { side: otherSide, label: 'SYN-KEEP-' + otherSide, desk: localSide[otherSide], scope: kept };

  return { report, sessions, power, base, fullImage, fullLabel };
}

// 第二次申请整牌授权必须失败：窗口不能把两次独立启动拼成一次
export async function expectSecondGrantDenied(book, side) {
  const cfg = LINEAR_RULES.boards[side];
  try {
    book.requestFullGrant(side, {
      // 窗口、温带、能量本身全部合格，唯一拒绝理由应是该板已花掉校准电源
      window: [1250, 1250 + cfg.fullMs],
      temp: cfg.actualTemp[0],
      energyMj: cfg.fullEnergyMj[0] + 5,
    });
    return false;
  } catch (e) {
    return e.code === 'GRANT_DENIED' && /already spent/.test(e.message);
  }}

// ---------- 半相位掉电与冷启动恢复 ----------
export async function runCutPulseRecovery(rig, side = 'right') {
  const panel = side === 'right' ? rig.panelRight : rig.panelLeft;
  const optic = side === 'right' ? rig.optRight : rig.optLeft;
  const s = new PanelSession(side, panel, optic, rig.power);
  const nextImage = synthImage(77, 4);
  await s.tick(3720);
  await s.stageRow(4, nextImage);
  await s.tick(3722);
  await s.stageRow(5, nextImage);
  await s.tick(3743);

  // 右板反排：17 个原生像素按物理列序采用后掉电
  const cut = await s.pulse('trim', 'R2', { cutAfter: 17, temp: 16 });
  const beforeBoot = s.boot;

  // 冷启动：盘上已着色像素、残像、历史保留；DMA 队列与本机钟丢失
  await rig.reboot(side === 'right' ? 'panelRight' : 'panelLeft');
  const cold = await s.read();
  const survived = cold.history.at(-1).native_cells;

  // 独立光学读回核对真正着色的像素（读者方向）
  const frame = await s.opticalScan('SYN-CUT', [4, 6]);
  const viewNow = s.readerView(cold.display);
  const frameView = s.frameReaderView(frame);
  return { s, nextImage, cut, cold, survived, beforeBoot, frame, frameView, viewNow, expectedCells: 17 };
}

// 继续修复只补仍有证的缺位；超额度的整块重刷会被拒
export async function repairAfterRecovery(s, nextImage, { residue = 12, temp = 16 } = {}) {
  // 仅在残像额度与温带内继续 trim 剩余行
  const state = await s.read();
  judgePartial(s.side, { residue, maxError: 5, temp, waveId: 'R2' });
  for (let row = 4; row < 6; row++) {
    await s.stageRow(row, nextImage);
    await s.tick(s.clock + 2);
  }
  const after = await s.pulse('trim', 'R2', { temp });
  return { after };
}

// ---------- 还牌、旧照片错序、新签再领 ----------
export async function runReturnAndRelabel(book, { ownerDesk = 'front', label, actualView, scope, side = 'right' }) {
  // 原占用端实还
  await book.returned(ownerDesk, label, 'photo-' + label, { at: 4100 });

  // 另一端拿一幅错序旧照片想换局部签件：旧照与当前实板相关性不足，身份关必须拒绝。
  // 帧范围必须与实际 scope 对齐，否则会先在范围关被拦，无法验证影像身份关。
  const other = ownerDesk === 'front' ? 'case' : 'front';
  const stalePixels = actualView.map((v) => (v + 113) % 256); // 同范围但每点明显不同
  const staleFrame = { side, first: scope[0], pixels: stalePixels, crc: crc32(Buffer.from(stalePixels)) };
  let staleRejected = null;
  try {
    await book.take(other, label, 'old-copy', scope, actualView, staleFrame);
  } catch (e) {
    staleRejected = e.code;
  }

  // 合成新标牌画面，在合格温带用局部更新先改合适区域
  const fresh = synthImage(55, 7);
  return { staleRejected, fresh, other };
}

// ---------- 公共电极波板：贴码、电容、温带、半相位掉电、实读领取 ----------
export async function runWaveBadge(rig, { unitKey = 'waveR', label = 'SYN-W1', lutRevision = 3, multipliers = 4, maxClass } = {}) {
  const isR = unitKey === 'waveR';
  const board = rig[unitKey];
  const opticPort = isR ? rig.stickerR.port : rig.stickerL.port;
  const ws = new WaveSession(isR ? 'R-301' : 'L-301', board, isR ? rig.lut : null);
  const optic = new StickerOptic(opticPort);

  // 新会话先与板上持久 busClock/boot 对齐
  await ws.read();

  // 新物理牌贴码由独立光学读头随面板读回；未贴码前光学座应读不到
  let seatNotReady = false;
  try { await optic.measure(0, 2); } catch (e) { seatNotReady = e.code === 'OPTIC_NOT_READY'; }

  await ws.attachSticker(label);
  await ws.setDirection(0);
  await ws.sensorPad(multipliers);

  if (isR) {
    // 挂了独立波形存储盘：必须用存储真实采用页的 CRC，控制板才会采用
    const store = new LutStore(rig.lut);
    const { image } = await store.adoptedImage();
    if (image[4] !== lutRevision) throw new Error(`store adopted revision ${image[4]} != requested ${lutRevision}`);
    await ws.applyLut(image[4], image.readUInt32LE(56));
  } else {
    await ws.applyLut(Math.min(lutRevision, 2));
  }

  // 温带必须匹配当前采用标尺：rev1 冷档 5–12，rev2/3 暖档 13–24。
  // 无存储盘的 L-301 用板内回退步进（冷±1 精细、暖±3 粗），取冷温让 class1/2 精确可控；
  // 挂真实标尺的 R-301 按表内温带，rev1 用冷温、rev2/3 用暖温。
  const temp = isR ? (lutRevision === 1 ? 9 : 16) : 9;

  // 独立诊断设定当前公共电容（不是凭寄存器目标推定）
  await ws.setCaps([5, 4, 5, 4]);

  // 合成目标的最高灰阶必须是当次供电+采用表真正可承诺的。
  // class3 要求单步（含 lane2 倍乘）就能把电荷从 0 推到 ≥5；rev1 步长不足时 class3 不可承诺，
  // 因为补第二步会把同一电容 lane 内只想要 class2 的正驱像素一起冲到 class3。
  const probe = await ws.read();
  let committableMax = 2;
  if (probe.lutImage) {
    const curve = Buffer.from(probe.lutImage, 'hex');
    const band = 0; // 当前温带对应 band（rev1 冷档/新表暖档首带）
    const lane2Step = Math.abs(curve.readInt8(16 + ((band * 12 + 2 * 4 + 1) % 40))) * ((multipliers & 4) ? 2 : 1);
    if (lane2Step >= 5) committableMax = 3;
  }
  const effectiveMax = maxClass ?? Math.min((multipliers & 4) ? 3 : 2, committableMax);
  const targetRows = synthWaveTarget(2, effectiveMax);
  const drives = targetRows.map((row) => driveForRow(row, multipliers));

  // 第一行半相位掉电：前 7 个原生像素中真实被驱动的留下变化，浮点像素不动
  const cutState = await ws.pulseRow(6, drives[0], temp, { cutAfter: 7 });
  const afterCut = await ws.read();
  const cutChanged = afterCut.actualFrame.at(-1).changed;
  const expectedCutChanged = [...drives[0].slice(0, 7)].filter((v) => v !== '1').length;

  // 重新上电后由独立电源测回电容/电荷，再补齐同一行与下一行。
  // 补齐步数由真实正驱步进决定：从电荷0到 class2(≥2) 需要 ceil(2/step) 次。
  // 无盘板冷温回退步进为 1；挂表板按采用表的暖/冷档正驱步长。
  const curveState = await ws.read();
  const positiveStep = curveState.lutImage
    ? Math.abs(Buffer.from(curveState.lutImage, 'hex').readInt8(17)) // band0 lane0 正驱
    : 1;
  const strokesToTarget = Math.max(1, Math.ceil(2 / positiveStep));
  await ws.setCaps([5, 4, 5, 4]);
  for (let k = 0; k < strokesToTarget; k++) await ws.pulseRow(6, drives[0], temp);
  await ws.setCaps([3, 5, 4, 4]);
  for (let k = 0; k < strokesToTarget; k++) await ws.pulseRow(7, drives[1], temp + 1);

  const final = await ws.read();
  const frame = await optic.measure(6, 8);
  const opticalClasses = classesFromOptical(frame.pixels);
  const targetClasses = [...targetRows[0], ...targetRows[1]];

  return {
    ws, optic, frame, opticalClasses, targetClasses, targetRows, drives,
    seatNotReady, cutChanged, expectedCutChanged, finalState: final, label,
  };
}

// 两位灰阶目标：maxClass 受当前标尺与插针倍乘约束（旧标尺无倍乘，class3 不可承诺）。
// blockClass2Lanes 给出“最小正驱就直接跳到 class3”的 lane，其上不生成无法实现的 class2。
export function synthWaveTarget(seed, maxClass = 2, blockClass2Lanes = []) {
  let x = (seed * 1103515245 + 12345) >>> 0;
  const rnd = () => { x = (Math.imul(x, 1664525) + 1013904223) >>> 0; return x; };
  const rows = [];
  for (let r = 0; r < 2; r++) {
    const row = [];
    for (let c = 0; c < W; c++) {
      const lane = Math.floor(c / 3);
      const canClass3 = maxClass >= 3 && lane === 2;
      let limit = canClass3 ? 3 : Math.min(maxClass, 2);
      if (blockClass2Lanes.includes(lane)) {
        // 该 lane 正驱一步即 class3：目标只允许 0/1/3，不允许达不到的 2
        row.push([0, 1, 3][rnd() % 3]);
        continue;
      }
      row.push(rnd() % (limit + 1));
    }
    rows.push(row);
  }
  return rows;
}

// 从空白电荷(0,class1)出发选驱动：负→class0，浮→class1，正→class2（倍乘 lane 正→class3）
export function driveForRow(targetRow, multipliers) {
  return targetRow.map((cls, c) => {
    const lane = Math.floor(c / 3);
    const factor2 = (multipliers & (1 << lane)) !== 0;
    if (cls === 0) return '0';
    if (cls === 1) return '1';
    if (cls === 2) return '2';
    return factor2 ? '2' : '1'; // class3 仅倍乘 lane 可承诺
  }).join('');
}

// 旧接件端凭据：整行、独立光学记录，旧标尺中心
export function writeLegacyCredential(workdir, name, { station, body, label, first, last, classes }) {
  const frame = buildLegacyRange({ station, body, label, first, last, classes });
  const path = join(workdir, name);
  writeBuf(path, frame);
  return path;
}

// 同一实体波板换签并上下翻转：旧接件端凭据保留可按其读法复查，新领取端按翻转后实面再领。
// 新目标在当前朝向下只改合适区域，旧范围不动。
export async function runRelabelWithFlip(rig, {
  unitKey = 'waveR', oldLabel = 'SYN-OLD', newLabel = 'SYN-NEW',
  multipliers = 4, lutRevision = 3, rows = [6, 8],
} = {}) {
  const isR = unitKey === 'waveR';
  const board = rig[unitKey];
  const ws = new WaveSession(isR ? 'R-301' : 'L-301', board, isR ? rig.lut : null);
  await ws.read();
  const optic = new StickerOptic(isR ? rig.stickerR.port : rig.stickerL.port);

  // 先在旧朝向下完成一张旧签并由旧端领取，留下旧凭据快照
  await ws.attachSticker(oldLabel);
  await ws.setDirection(0);
  await ws.sensorPad(multipliers);
  if (isR) {
    const store = new LutStore(rig.lut);
    const { image } = await store.adoptedImage();
    await ws.applyLut(image[4], image.readUInt32LE(56));
  } else {
    await ws.applyLut(Math.min(lutRevision, 2));
  }
  await ws.setCaps([6, 6, 6, 6]);
  const temp = isR && lutRevision >= 2 ? 16 : 9;
  // 补齐步数由真实正驱步进决定：从电荷0到 class2(≥2) 需 ceil(2/step)；v3 一步 +4 即够
  const probe0 = await ws.read();
  const step0 = probe0.lutImage ? Math.abs(Buffer.from(probe0.lutImage, 'hex').readInt8(17)) : 1;
  const oldStrokes = Math.max(1, Math.ceil(2 / step0));
  // v3 下 lane2 正驱一步即 +8 跳过 class2，标记为阻塞 class2 的 lane
  const blockedLanes = probe0.lutImage && multipliers & 4 ? [2] : [];
  const oldTarget = synthWaveTarget(7, 2, blockedLanes);
  for (let k = 0; k < oldStrokes; k++) {
    await ws.pulseRow(rows[0], driveForRow(oldTarget[0], multipliers), temp);
    await ws.pulseRow(rows[1] - 1, driveForRow(oldTarget[1], multipliers), temp);
  }
  const oldFrame = await optic.measure(rows[0], rows[1]);
  const oldOpticalClasses = classesFromOptical(oldFrame.pixels);

  // 换签：实体板翻转上下，光学读回的 orientation 必须随之改变，贴码换新。
  // 新标牌按全新牌面处理：清掉旧电荷（保留已采用标尺），再在 180 度朝向下写新目标。
  await ws.setDirection(180);
  await ws.resetPanel();
  await ws.attachSticker(newLabel);
  const flipped = await ws.read();

  // 新目标按当前朝向映射到原生行；用新端可连续办理的局部范围
  const newTarget = synthWaveTarget(11, 2, blockedLanes);
  const drives = newTarget.map((row) => driveForRow(row, multipliers));
  await ws.setCaps([6, 6, 6, 6]);
  for (let k = 0; k < oldStrokes; k++) {
    await ws.pulseRow(rows[0], drives[0], temp);
    await ws.pulseRow(rows[1] - 1, drives[1], temp);
  }
  const newFrame = await optic.measure(rows[0], rows[1]);
  const newOpticalClasses = classesFromOptical(newFrame.pixels);

  return {
    ws, oldFrame, oldOpticalClasses, oldTarget: [...oldTarget[0], ...oldTarget[1]],
    newFrame, newOpticalClasses, newTarget: [...newTarget[0], ...newTarget[1]],
    orientationAfter: flipped.orientation, newLabel, oldLabel,
  };
}

import { writeFileSync } from 'node:fs';
function writeBuf(path, buf) { writeFileSync(path, buf); }

export async function verifyWithLegacyView(path, station) {
  const { REPO } = await import('./rig.mjs');
  const child = spawn(process.execPath, ['legacy-view.mjs', path, String(station)], { cwd: REPO });
  const chunks = [];
  child.stdout.on('data', (d) => chunks.push(d));
  const code = await new Promise((resolve) => child.on('exit', resolve));
  if (code !== 0) throw new Error('legacy-view rejected the credential');
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

// ---------- 波形标尺分页写入与换标尺 ----------
export async function runLutSwap(rig, lutImagePath) {
  const store = new LutStore(rig.lut);
  const image = readFileSync(lutImagePath);
  const realCrc = image.readUInt32LE(56);
  const out = { realCrc, steps: [] };

  const before = await store.read();
  out.adoptedBefore = before.adopt;

  // 半页断电：槽 B 留下半套表，采用槽仍是 A
  let torn = null;
  try {
    await store.flashImage(4400, 'B', image, { tornPage: 2, tornBytes: 8 });
  } catch (e) {
    torn = e.code === 'LUT_TORN';
  }
  await rig.reboot('lut');
  const afterTorn = await store.read(); // read() 已把客户端 boot 同步到重启后的设备 boot
  out.torn = torn;
  out.stillAdoptedA = afterTorn.adopt === 'A';
  const tornBuf = Buffer.from(afterTorn.slotB, 'hex');
  out.tornCrcBad = crc32(tornBuf.subarray(0, 56)) !== tornBuf.readUInt32LE(56);

  // 半套表不能采用，也不能驱动新灰阶
  let adoptTornRejected = false;
  try { await store.adopt(4440, 'B'); } catch (e) { adoptTornRejected = /torn|bad/.test(e.message); }
  out.adoptTornRejected = adoptTornRejected;

  // 真正写完四页，独立读到 CRC，再采用新槽（adopt 时刻必须晚于最后一页写入时刻）
  const flashEndAt = await store.flashImage(4500, 'B', image);
  await store.adopt(flashEndAt + 10, 'B');
  const adopted = await store.read();
  out.adoptedAfter = adopted.adopt;
  out.crcMatches = Buffer.from(adopted.slotB, 'hex').readUInt32LE(56) === realCrc;

  // 控制板按本次接线采用：插针倍率必须与标尺字节匹配，偏旧一档即失配
  const ws = new WaveSession('R-301', rig.waveR, rig.lut);
  await ws.read();
  await ws.attachSticker('SYN-LUT-BADGE');
  await ws.setDirection(0);
  let pinMismatch = false;
  await ws.sensorPad(0); // 偏旧一档：lane2 倍乘未接通
  try {
    await ws.applyLut(image[4], realCrc);
  } catch (e) {
    pinMismatch = e.code === 'LUT_MISMATCH';
  }
  out.pinMismatch = pinMismatch;
  await ws.sensorPad(image[15]); // 重新校换，真实 current-pad
  const applied = await ws.applyLut(image[4], realCrc);
  out.appliedRevision = applied.lutRevision;

  // 旧槽仍可打开旧版签件：L-301 不挂新存储，rev1 继续可用
  const wsOld = new WaveSession('L-301', rig.waveL, null);
  await wsOld.read();
  await wsOld.attachSticker('SYN-LEGACY');
  await wsOld.applyLut(1);
  const oldState = await wsOld.read();
  out.legacyRevision = oldState.lutRevision;
  return out;
}

export { AssignmentBook, classOfCharge, WAVE_RULES };
