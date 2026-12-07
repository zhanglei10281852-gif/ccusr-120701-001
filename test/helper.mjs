import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launchRig } from '../src/rig.mjs';

// 每个测试独占一套全新台架与独立盘，互不串状态；结束后统一回收子进程
export async function freshRig(t) {
  const dir = await mkdtemp(join(tmpdir(), 'ink-test-'));
  const rig = await launchRig(dir);
  t.after(() => rig.close());
  return { rig, dir };
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
