import { crc32 } from 'node:zlib';
import { rpc, httpGet } from './transport.mjs';
import {
  W, H, N, waveReaderIndex, decodePacked2, encodePacked2, parseStickerFrame,
} from './pixels.mjs';
import { WAVE_RULES, inBand } from './planner.mjs';

// 公共电极波板会话
export class WaveSession {
  constructor(unit, board, lutStore = null) {
    this.unit = unit;
    this.board = board;
    this.lutStore = lutStore;
    this.boot = 1;
    this.clock = 0;
  }

  // 新会话先 read 一次，把 boot 与板上持久 busClock 同步，避免旧时钟被拒
  async read() {
    const s = await rpc(this.board.port, { op: 'read' });
    this.boot = s.boot;
    this.clock = s.busClock;
    return s;
  }

  async attachSticker(label) {
    return this.#send({ op: 'attach-sticker', label, witness: 'contact-tag' });
  }

  // 换上全新物理牌身：清空电荷/贴码/临时帧，保留已采用标尺
  async resetPanel() {
    return this.#send({ op: 'reset-panel', witness: 'fresh-body' });
  }

  async setDirection(orientation) {
    return this.#send({ op: 'direction', orientation, witness: 'anchor-contact' });
  }

  async sensorPad(multipliers) {
    return this.#send({ op: 'sensor-pad', multipliers, witness: 'current-pad' });
  }

  // 挂了独立存储盘时必须带真实读回 CRC，且与盘位置、板身、传感插针倍率同时匹配
  async applyLut(revision, crc = null) {
    const msg = { op: 'apply-lut', revision, witness: 'read-back-crc' };
    if (crc !== null) msg.crc = crc;
    try {
      return await this.#send(msg);
    } catch (e) {
      if (/actual installed LUT|attached LUT/.test(e.message)) { e.code = 'LUT_MISMATCH'; }
      throw e;
    }
  }

  async setCapacity(electrode, capacity) {
    return this.#send({ op: 'temperature-reset', electrode, capacity });
  }

  async setCaps(caps) {
    for (let i = 0; i < 4; i++) await this.setCapacity(i, caps[i]);
  }

  // 物理行驱动；cutAfter 复现半相位掉电：已采用的原生半行留下真实变化
  async pulseRow(row, drive, temp, { cutAfter } = {}) {
    const s = await this.read();
    const rev = s.lutRevision;
    // 仅挂了真实波形存储盘时才有表内温带约束；无盘板用板内回退步进，不按温带拒绝
    if (this.lutStore) {
      const band = WAVE_RULES.bands[rev] ?? WAVE_RULES.bands[2];
      if (!inBand(temp, band)) {
        const e = new Error(`temp ${temp} outside LUT rev${rev} band`);
        e.code = 'BAD_BAND'; throw e;
      }
    }
    const msg = { op: 'pulse-row', row, drive, temp, clock: this.clock };
    if (cutAfter !== undefined) msg.cut_after = cutAfter;
    const r = await this.#send(msg);
    this.clock += 1;
    return r;
  }

  async #send(msg) {
    const r = await rpc(this.board.port, { boot: this.boot, clock: this.clock, ...msg });
    if (r?.error) throw new Error(r.error);
    return r;
  }

  // 按当前实际朝向把物理 indices 翻回读者面
  readerIndices(state) {
    const out = Array(N);
    for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) {
      out[r * W + c] = state.indices[waveReaderIndex(this.unit, r, c)];
    }
    return out;
  }

  readerCharge(state) {
    const out = Array(N);
    for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) {
      out[r * W + c] = state.charge[waveReaderIndex(this.unit, r, c)];
    }
    return out;
  }
}

// 新光学读头客户端：身份来自实体贴码，不接受查询参数补身份
export class StickerOptic {
  constructor(port) { this.port = port; }
  async measure(from, to) {
    const { status, buf } = await httpGet(this.port, `/measure?from=${from}&to=${to}`);
    if (status !== 200) {
      const e = new Error('optical seat cannot read this body yet');
      e.code = 'OPTIC_NOT_READY'; e.status = status; throw e;
    }
    return parseStickerFrame(buf);
  }
}

// 板边独立波形存储客户端：分页写入、断页、采用历史。
// 可传活句柄（rig 重启后 .port 会变）或固定端口号
export class LutStore {
  constructor(target) { this.target = target; this.boot = 1; }
  get port() { return typeof this.target === 'object' && this.target !== null ? this.target.port : this.target; }
  async read() {
    const s = await rpc(this.port, { op: 'read' });
    if (s.boot !== this.boot) this.boot = s.boot;
    return s;
  }
  async page(at, slot, address, hex, cutAfter) {
    const msg = { op: 'page', boot: this.boot, at, slot, address, hex };
    if (cutAfter !== undefined) msg.cut_after = cutAfter;
    const r = await rpc(this.port, msg);
    if (r.error) throw new Error('lut page failed: ' + r.error);
    return r;
  }
  async adopt(at, slot) {
    const r = await rpc(this.port, { op: 'adopt', boot: this.boot, at, slot });
    if (r.error) throw new Error('lut adopt failed: ' + r.error);
    return r;
  }
  // 把一个完整 64 字节标尺分四页写入；tornAt 可在指定页只写部分字节后中断
  async flashImage(at, slot, image64, { tornPage = null, tornBytes = null } = {}) {
    const hex = image64.toString('hex');
    let t = at;
    for (let page = 0; page < 4; page++) {
      const address = page * 16;
      const piece = hex.slice(address * 2, address * 2 + 32);
      if (tornPage === page) {
        await this.page(t, slot, address, piece, tornBytes ?? 8);
        const e = new Error('simulated power loss mid LUT page');
        e.code = 'LUT_TORN'; throw e;
      }
      await this.page(t, slot, address, piece);
      t += 10;
    }
    return t;
  }
  adoptedImage() {
    return this.read().then((s) => ({ state: s, image: Buffer.from(s['slot' + s.adopt], 'hex') }));
  }
}

// 生成旧接件端可复查的 0x791f 局部灰阶凭据（整行、独立光学记录；头8+负载+CRC4，无填充）
export function buildLegacyRange({ station, body, label, first, last, classes }) {
  const payload = encodePacked2(classes);
  const head = Buffer.alloc(8);
  head.writeUInt16LE(0x791f, 0);
  head[2] = station;
  head[3] = body;
  head.writeUInt16LE(label, 4);
  head[6] = first;
  head[7] = last;
  const frame = Buffer.concat([head, payload, Buffer.alloc(4)]);
  frame.writeUInt32LE(crc32(frame.subarray(0, 8 + payload.length)), 8 + payload.length);
  return frame;
}

// 从新光学强度字节反解两位灰阶：按当前标尺的真实中心就近归类
export function classesFromOptical(pixels, centers = WAVE_RULES.opticalCenters.new) {
  return pixels.map((v) => {
    let best = 0, bestD = Infinity;
    centers.forEach((c, i) => { const d = Math.abs(v - c); if (d < bestD) { bestD = d; best = i; } });
    return best;
  });
}

export { decodePacked2 };
