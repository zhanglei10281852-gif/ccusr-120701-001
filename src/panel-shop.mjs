import { createHash } from 'node:crypto';
import { rpc, httpGet, httpPost } from './transport.mjs';
import {
  W, N, linearReaderIndex, leftStageBytes, toHex,
  parseOpticalFrame, perPixelError, maxAbsError, correlation,
} from './pixels.mjs';
import { LINEAR_RULES, canGrantFullRefresh, canUseLowLane, judgePartial, fullEraseAcceptable, inBand } from './planner.mjs';

const dmaBusyMs = 2;
const phaseMs = { erase: 700, draw: 280, trim: 130 };

// 一块线性板的会话：维护当前 boot、本机钟，并把读者坐标翻译成物理 dma
export class PanelSession {
  constructor(side, panel, optic, power) {
    this.side = side;
    this.panel = panel;
    this.optic = optic;
    this.power = power;
    this.boot = 1;
    this.clock = 0;
  }

  async read() {
    const s = await rpc(this.panel.port, { op: 'read' });
    if (s.boot !== this.boot) this.boot = s.boot;
    return s;
  }

  async tick(to) {
    if (to < this.clock) throw new Error('local clock cannot move backwards');
    this.clock = to;
    return rpc(this.panel.port, { op: 'tick', boot: this.boot, to });
  }

  // dma 按物理行/列顺序接收；板内在 pulse 时自行把缓冲字节反排到物理列，
  // 因此这里两种板都直接送读者方向的物理行字节，不在客户端再反排
  async stageRow(row, readerImage) {
    const buf = leftStageBytes(row, readerImage);
    const r = await rpc(this.panel.port, { op: 'dma', boot: this.boot, row, bytes: toHex(buf) });
    if (r.error) throw new Error('dma rejected: ' + r.error);
    return r;
  }

  async stageAll(readerImage) {
    for (let row = 0; row < 8; row++) {
      await this.stageRow(row, readerImage);
      await this.tick(this.clock + dmaBusyMs);
    }
  }

  // 真实刷新。strict=false 允许在不合格温段执行（仅用于复现“留下旧图、不能成签”）
  async pulse(phase, wave, { cutAfter, temp, strict = true } = {}) {
    const cfg = LINEAR_RULES.boards[this.side];
    if (strict && temp !== undefined) {
      const band = this.side === 'right' && wave
        ? cfg.wave[wave === 'R1' ? 'old' : 'new'].band
        : cfg.calBand;
      if (!inBand(temp, band)) {
        const err = new Error('temperature outside qualified band');
        err.code = 'BAD_BAND';
        throw err;
      }
    }
    const s = await this.read();
    if (!s.stage.length) throw new Error('no staged DMA: queued image is not a displayed image');
    await this.tick(Math.max(this.clock, s.busyUntil));
    const msg = { op: 'pulse', boot: this.boot, phase, wave };
    if (cutAfter !== undefined) msg.cut_after = cutAfter;
    const r = await rpc(this.panel.port, msg);
    if (r.error) throw new Error('pulse rejected: ' + r.error);
    this.clock += phaseMs[phase];
    // 板本机钟不会随相位自走：把它推到 busyUntil，下一次 dma 才不会误判 BUSY
    await this.tick(this.clock);
    return r;
  }

  // 完整擦除+全绘：调用前由 AssignmentBook 做唯一校准窗口授权
  async fullEraseAndDraw(readerImage, wave, grant) {
    await this.stageAll(readerImage);
    const erased = await this.pulse('erase', wave, { temp: grant.temp });
    await this.stageAll(readerImage);
    const drawn = await this.pulse('draw', wave, { temp: grant.temp });
    if (!fullEraseAcceptable(drawn.residue)) throw new Error('full erase residue not certifiable');
    return { erased, drawn };
  }

  // 低能量侧路局部 trim：只动承诺行，额度由 judgePartial 卡
  async localTrim(rows, readerImage, wave, ctx) {
    const judge = judgePartial(this.side, ctx);
    if (!judge.ok) {
      const e = new Error('partial quota exhausted: ' + judge.reasons.join('; '));
      e.code = 'PARTIAL_DENIED'; e.reasons = judge.reasons; throw e;
    }
    for (let row = rows[0]; row < rows[1]; row++) {
      await this.stageRow(row, readerImage);
      await this.tick(this.clock + dmaBusyMs);
    }
    return this.pulse('trim', wave, { temp: ctx.temp });
  }

  // 独立光学读头：返回解析帧与 CRC；范围必须是整行，半字段只属于上次事务
  async opticalScan(label, rows) {
    const { buf } = await httpGet(this.optic.port,
      `/scan?label=${encodeURIComponent(label)}&first=${rows[0]}&last=${rows[1]}`);
    return parseOpticalFrame(buf);
  }

  // 把物理显示按板向翻回读者坐标
  readerView(display) {
    const out = Array(N);
    for (let r = 0; r < 8; r++) for (let c = 0; c < W; c++) {
      out[r * W + c] = display[linearReaderIndex(this.side, r, c)];
    }
    return out;
  }

  // 光学帧按物理行顺序携带物理字节，同样按板向翻回读者坐标（仅帧内行段）
  frameReaderView(frame) {
    const out = [];
    for (let k = 0; k < frame.pixels.length; k++) {
      const r = frame.first + Math.floor(k / W);
      const pc = k % W;
      const readerCol = this.side === 'right' ? W - 1 - pc : pc;
      out.push(frame.pixels[(r - frame.first) * W + readerCol]);
    }
    return out;
  }

  // 取某读者行段的当前显示（供与帧对齐比较）
  readerScope(display, rows) {
    return this.readerView(display).slice(rows[0] * W, rows[1] * W);
  }
}

// 校准电源接触证据：attach/sample/detach 必须同接头、带接触见证
export class PowerProbe {
  constructor(jig) { this.jig = jig; this.boot = 1; }
  async read() { return rpc(this.jig.port, { op: 'read' }); }
  async attach(at, chip, lead) {
    return rpc(this.jig.port, { op: 'attach', boot: this.boot, at, chip, lead, witness: 'contact-closed' });
  }
  async sample(at, chip, lead, mv, ma) {
    return rpc(this.jig.port, { op: 'sample', boot: this.boot, at, chip, lead, mv, ma });
  }
  async detach(at, chip, lead) {
    return rpc(this.jig.port, { op: 'detach', boot: this.boot, at, chip, lead, witness: 'contact-open' });
  }
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

// 领件台账：把实物照片、板上实际图、两个端的已取件范围关联成可复查记录
export class AssignmentBook {
  constructor(rig) {
    this.rig = rig;
    this.grants = { fullGrantUsed: false };     // 唯一校准窗口授权，全局至多一次
    this.records = new Map();                  // label -> 关联证据
    this.owners = new Map();                   // label -> 当前持件端
  }

  deskPort(local) {
    return local === 'front' ? this.rig.deskFront.port : this.rig.deskCase.port;
  }

  // 一张标签只能在被指定的端领走；跨端重复指认会被影像相关性和占用关系拒绝
  ownerOf(label) {
    return this.owners.get(label);
  }

  async camera(local, label, imageRef, scope, frame, extra = {}) {
    const body = { label, image: imageRef, lot: extra.lot ?? label, kind: 'camera' };
    const res = await httpPost(this.deskPort(local), '/ledger', body);
    if (res.status !== 200) throw new Error(`camera rejected ${res.status}: ${res.text}`);
    const digest = sha256(Buffer.from(frame.pixels));
    const rec = this.records.get(label) ?? { label, events: [] };
    rec.events.push({ kind: 'camera', local, scope, imageRef, opticalCrc: frame.crc, pixelsSha256: digest, at: extra.at });
    this.records.set(label, rec);
    return res.json;
  }

  async take(local, label, imageRef, scope, expectedView, frame, extra = {}) {
    // 光学帧按物理行序携带真实字节；按帧头板向翻回读者方向后再核对
    const readerPixels = AssignmentBook.frameToReader(frame);
    if (expectedView.length !== readerPixels.length) {
      const e = new Error('expected view and optical frame cover different scopes');
      e.code = 'SCOPE_MISMATCH'; e.expected = expectedView.length; e.actual = readerPixels.length; throw e;
    }
    // 不能凭排队中的图领件：只认真实光学帧与板向翻回后的实际像素
    const err = maxAbsError(expectedView, readerPixels);
    if (err >= LINEAR_RULES.pixelErrorMax) {
      const e = new Error('optical readback does not match actual panel image');
      e.code = 'OPTICAL_MISMATCH'; e.maxError = err; throw e;
    }
    if (correlation(expectedView, readerPixels) < LINEAR_RULES.correlationMin) {
      const e = new Error('image correlation too low to identify this label');
      e.code = 'IDENTITY_MISMATCH'; throw e;
    }
    if (this.owners.has(label)) throw new Error('label already taken by ' + this.owners.get(label));
    const res = await httpPost(this.deskPort(local), '/ledger',
      { label, image: imageRef, lot: extra.lot ?? label, kind: 'taken' });
    if (res.status !== 200) throw new Error(`take rejected ${res.status}: ${res.text}`);
    const rec = this.records.get(label) ?? { label, events: [] };
    rec.owner = local;
    rec.scope = scope;
    rec.events.push({ kind: 'taken', local, scope, opticalCrc: frame.crc, at: extra.at });
    this.owners.set(label, local);
    this.records.set(label, rec);
    return res.json;
  }

  async returned(local, label, imageRef, extra = {}) {
    const res = await httpPost(this.deskPort(local), '/ledger',
      { label, image: imageRef, lot: extra.lot ?? label, kind: 'returned' });
    if (res.status !== 200) throw new Error(`return rejected ${res.status}: ${res.text}`);
    const rec = this.records.get(label);
    rec.events.push({ kind: 'returned', local, at: extra.at });
    this.owners.delete(label);
    return res.json;
  }

  async ledger(local) {
    return (await httpGet(this.deskPort(local), '/ledger')).json;
  }

  // 校准电源分配：全窗口至多一次全擦全绘（任一板用掉即结束），窗口/温带/能量同时满足
  requestFullGrant(boardKey, plan) {
    const verdict = canGrantFullRefresh(boardKey, plan, this.grants);
    if (!verdict.ok) {
      const e = new Error('full refresh grant denied: ' + verdict.reasons.join('; '));
      e.code = 'GRANT_DENIED'; e.reasons = verdict.reasons; throw e;
    }
    this.grants.fullGrantUsed = true;
    this.grants.lastGrant = { board: boardKey, ...plan, grantedAt: Date.now() };
    return this.grants.lastGrant;
  }

  lowLaneCheck(boardKey, scopeRows, plan) {
    const v = canUseLowLane(boardKey, scopeRows, plan);
    if (!v.ok) throw new Error('low energy lane may only preserve the committed scope');
    return v;
  }

  // 局部修复前的独立判定：残像、每点误差、温带、波形版本
  judgePartial(boardKey, ctx) {
    const v = judgePartial(boardKey, ctx);
    if (!v.ok) { const e = new Error('partial repair denied: ' + v.reasons.join('; ')); e.code = 'PARTIAL_DENIED'; throw e; }
    return v;
  }

  evidence(label) {
    return this.records.get(label);
  }

  // 物理帧 -> 读者方向：右板列反排，左板直通；仅覆盖帧内行段
  static frameToReader(frame) {
    const out = [];
    for (let k = 0; k < frame.pixels.length; k++) {
      const r = frame.first + Math.floor(k / W);
      const pc = k % W;
      const readerCol = frame.side === 'right' ? W - 1 - pc : pc;
      out.push(frame.pixels[(r - frame.first) * W + readerCol]);
    }
    return out;
  }

  // 逐点误差（供测试与签件记录使用）
  static pixelErrors(a, b) {
    return perPixelError(a, b);
  }
}
