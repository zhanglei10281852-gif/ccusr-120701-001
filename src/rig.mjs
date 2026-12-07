import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO = dirname(dirname(fileURLToPath(import.meta.url)));
const script = (name) => join(REPO, name);

// 启动一个台架替身进程，端口 0 由内核分配；首行 stdout 即实际端口
export async function launch(scriptName, args, childLog) {
  const child = spawn(process.execPath, [script(scriptName), ...args], {
    cwd: REPO,
    stdio: ['ignore', 'pipe', childLog ? 'pipe' : 'inherit'],
  });
  if (childLog) child.stderr.on('data', (d) => childLog.write(d));
  const [line] = await once(child.stdout, 'data');
  const handle = { port: Number(line.toString().trim()), child, scriptName, args };
  return handle;
}

// 重启：同盘再拉起，boot 加一；DMA 队列/本机钟丢失，盘上已着色内容保留
export async function relaunch(handle) {
  handle.child.kill();
  await once(handle.child, 'exit');
  const next = await launch(handle.scriptName, handle.args);
  handle.port = next.port;
  handle.child = next.child;
  return handle;
}

export async function stop(handle) {
  if (!handle.child.killed) handle.child.kill();
  await once(handle.child, 'exit').catch(() => {});
}

// 整套台架：两块线性板、两个检签端、校准电源、两个旧光学读头、
// 两块公共电极波板（其中 R-301 挂独立波形存储盘）、两个新光学读头、波形存储
export async function launchRig(workdir) {
  mkdirSync(workdir, { recursive: true });
  const state = (name) => join(workdir, name);
  const rig = { workdir, handles: [], logs: [] };
  const up = async (name, args) => {
    const h = await launch(name, args);
    rig.handles.push(h);
    return h;
  };

  rig.panelLeft = await up('panel.mjs', ['left', '0', state('panel-left.json')]);
  rig.panelRight = await up('panel.mjs', ['right', '0', state('panel-right.json')]);
  rig.deskFront = await up('pickup.mjs', ['front', '0', state('desk-front.ndjson')]);
  rig.deskCase = await up('pickup.mjs', ['case', '0', state('desk-case.ndjson')]);
  rig.power = await up('power-jig.mjs', ['0', state('power.json')]);
  rig.optLeft = await up('optical-read.mjs', ['left', '0', state('opt-left.log'), state('panel-left.json')]);
  rig.optRight = await up('optical-read.mjs', ['right', '0', state('opt-right.log'), state('panel-right.json')]);
  rig.lut = await up('temp-lut.mjs', ['R-301', '0', state('lut-r301.json')]);
  rig.waveL = await up('wave-board.mjs', ['L-301', '0', state('wave-L301.json')]);
  rig.waveR = await up('wave-board.mjs', ['R-301', '0', state('wave-R301.json'), state('lut-r301.json')]);
  rig.stickerL = await up('sticker-optic.mjs', ['0', state('wave-L301.json'), state('sticker-L.log')]);
  rig.stickerR = await up('sticker-optic.mjs', ['0', state('wave-R301.json'), state('sticker-R.log')]);

  rig.reboot = async (key) => relaunch(rig[key]);
  rig.close = async () => {
    for (const h of rig.handles) await stop(h);
  };
  return rig;
}
