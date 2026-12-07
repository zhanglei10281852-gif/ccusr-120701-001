// 班次策略：校准电源窗口、温带、波形残像、局部擦除额度、灰阶可到达性
// 阈值来源 fixtures/power-and-wave.json 与 electrode-layout.json，集中一处可复查

export const LINEAR_RULES = {
  pixelErrorMax: 8,           // 每点保守误差，半开判定
  correlationMin: 0.95,       // 影像指认同一签件的最低相关
  partialResidueMax: 18,      // 局部版最多消掉的累计偏差（残像计数上限）
  fullEraseResidueMax: 2,     // 一次完整擦除后允许的残像上界
  calWindow: [1200, 2290],    // 唯一校准电源共享窗口（ms）
  sharedEnergyMj: 480,        // 窗口下限，单次全擦+全绘实际 410–465mJ
  boards: {
    left: {
      chip: 'L-301',
      calBand: [18, 24],      // 校准窗口可证温带
      actualTemp: [19, 22],
      trimBias: [3, 5],      // 每次 trim 的累计偏差增量
      fullEnergyMj: [410, 445],
      fullMs: 1012,
      lowEnergyPeakMj: 80,    // 低能量侧路上限
      baseLowMs: 140,
      fullBy: 2480,
    },
    right: {
      chip: 'R-301',
      calBand: [12, 20],
      actualTemp: [15, 18],
      trimBias: [4, 6],
      fullEnergyMj: [420, 465],
      fullMs: 1040,
      lowEnergyPeakMj: 80,
      baseLowMs: 150,
      fullBy: 2470,
      wave: { old: { id: 'R1', band: [7, 13] }, new: { id: 'R2', band: [14, 20] } },
    },
  },
};

export const WAVE_RULES = {
  bands: { 1: [5, 12], 2: [13, 24], 3: [13, 24] }, // 各标尺修订实际温带
  capMax: 9,
  chargeClasses: [
    { cls: 0, range: [-9, -1] },
    { cls: 1, range: [0, 1] },
    { cls: 2, range: [2, 4] },
    { cls: 3, range: [5, 9] },
  ],
  opticalCenters: {
    new: [24, 83, 169, 230], // LUT3 新光学座
    legacy: [22, 86, 164, 232],
  },
  colsPerElectrode: 3,
  pulseMaxIntervalMs: 40,
};

export function inBand(temp, [lo, hi]) {
  return Number.isFinite(temp) && temp >= lo && temp <= hi;
}

// 一次完整擦除+全绘的资源判定：唯一校准电源全窗口只够一次，不能把两次独立启动拼成一次
export function canGrantFullRefresh(boardKey, plan, ledger) {
  const cfg = LINEAR_RULES.boards[boardKey];
  const grant = { ok: true, reasons: [] };
  if (ledger.fullGrantUsed) {
    grant.ok = false; grant.reasons.push('the single calibration supply is already spent');
  }
  const [start, end] = plan.window;
  if (start < LINEAR_RULES.calWindow[0] || end > LINEAR_RULES.calWindow[1]) {
    grant.ok = false; grant.reasons.push('window outside the single calibration supply window');
  }
  if (end - start < cfg.fullMs) grant.ok = false, grant.reasons.push('window too short for erase+draw');
  if (!inBand(plan.temp, cfg.calBand)) grant.ok = false, grant.reasons.push('temperature outside calibration band');
  const energy = plan.energyMj;
  if (!(energy >= cfg.fullEnergyMj[0] && energy <= cfg.fullEnergyMj[1])) {
    grant.ok = false; grant.reasons.push('energy not within certified erase+draw range');
  }
  return grant;
}

// 低能量侧路：只够保原承诺区域，不能做全牌高档刷新
export function canUseLowLane(boardKey, scopeRows, plan) {
  const cfg = LINEAR_RULES.boards[boardKey];
  const wholePanel = scopeRows[0] === 0 && scopeRows[1] === 8;
  return {
    ok: plan.energyMj <= cfg.lowEnergyPeakMj && !wholePanel,
    wholePanel,
    peakMj: cfg.lowEnergyPeakMj,
  };
}

// 局部擦除额度：残像计数与每点误差同时满足，且当前温带匹配当次要采用的波形
export function judgePartial(boardKey, { residue, maxError, temp, waveId }) {
  const cfg = LINEAR_RULES.boards[boardKey];
  const reasons = [];
  if (residue > LINEAR_RULES.partialResidueMax) reasons.push('cumulative residue beyond partial quota');
  if (maxError >= LINEAR_RULES.pixelErrorMax) reasons.push('a pixel error reaches the half-open reject bound');
  const band = boardKey === 'right' && waveId ? cfg.wave[waveId === 'R1' ? 'old' : 'new'].band : cfg.calBand;
  if (!inBand(temp, band)) reasons.push(`temperature outside ${waveId ?? 'calibration'} band`);
  return { ok: reasons.length === 0, reasons, residueAfter: residue + 1 };
}

// 全擦后残像必须落到可证区间
export function fullEraseAcceptable(residue) {
  return residue <= LINEAR_RULES.fullEraseResidueMax;
}

// 公共电极板：给定初始电荷、方向步数与电容，判断像素在当次供电内能否到目标灰阶
export function reachableClasses(initialCharge, signedStep, multiplier) {
  const step = signedStep * multiplier;
  const after = Math.max(-9, Math.min(9, initialCharge + step));
  const clsOf = (q) => (q >= 5 ? 3 : q >= 2 ? 2 : q >= 0 ? 1 : 0);
  return { afterCharge: after, classBefore: clsOf(initialCharge), classAfter: clsOf(after) };
}

export function classOfCharge(q) {
  return q >= 5 ? 3 : q >= 2 ? 2 : q >= 0 ? 1 : 0;
}

export function decrementCaps(caps, drive, throughCol) {
  const next = [...caps];
  for (let lane = 0; lane < 4; lane++) {
    const active = [...drive.slice(lane * 3, lane * 3 + 3)].some((v) => v !== '1');
    if (active && lane * 3 < throughCol) next[lane] = Math.max(0, next[lane] - 1);
  }
  return next;
}
