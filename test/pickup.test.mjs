import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshRig } from './helper.mjs';
import { AssignmentBook, PanelSession } from '../src/panel-shop.mjs';
import { runReturnAndRelabel } from '../src/scenarios.mjs';
import { synthImage } from '../src/pixels.mjs';

test('实领件后另一端不能凭中心已发图冒领；还牌后才可再领', async (t) => {
  const { rig } = await freshRig(t);
  const book = new AssignmentBook(rig);
  const s = new PanelSession('right', rig.panelRight, rig.optRight, rig.power);
  const img = synthImage(21, 4);
  await s.tick(1200);
  for (let r = 4; r < 6; r++) { await s.stageRow(r, img); await s.tick(s.clock + 2); }
  await s.pulse('draw', 'R2', { temp: 16 });
  const frame = await s.opticalScan('SYN-RL', [4, 6]);
  const view = AssignmentBook.frameToReader(frame);
  await book.camera('front', 'SYN-RL', 'ph', [4, 6], frame);
  await book.take('front', 'SYN-RL', 'ph', [4, 6], view, frame);

  // 同一标签在未还前，另一领取端再领会被占用规则拒绝
  await assert.rejects(
    () => book.take('case', 'SYN-RL', 'ph', [4, 6], view, frame),
    /already taken/,
  );

  // 错序旧照片与当前实板不符：身份/光学关拒绝
  const actualView = view;
  const relabel = await runReturnAndRelabel(book, {
    ownerDesk: 'front', label: 'SYN-RL', actualView, scope: [4, 6],
  });
  assert.equal(relabel.staleRejected === 'OPTICAL_MISMATCH' || relabel.staleRejected === 'IDENTITY_MISMATCH', true);

  // 还牌后占用释放
  assert.equal(book.ownerOf('SYN-RL'), undefined);
  // 端台账记录 camera->taken->returned 完整链
  const ledger = await book.ledger('front');
  const kinds = ledger.filter((r) => r.label === 'SYN-RL').map((r) => r.kind);
  assert.deepEqual(kinds, ['camera', 'taken', 'returned']);
});

test('两个独立取件端各自台账隔离，照片印记互不覆盖', async (t) => {
  const { rig } = await freshRig(t);
  const book = new AssignmentBook(rig);
  const s = new PanelSession('left', rig.panelLeft, rig.optLeft, rig.power);
  const img = synthImage(7, 9);
  await s.tick(1200);
  await s.stageRow(0, img);
  await s.tick(1202);
  await s.pulse('draw', 'L2', { temp: 20 });
  const frame = await s.opticalScan('SYN-FRONT', [0, 1]);
  const view = AssignmentBook.frameToReader(frame);
  await book.camera('front', 'SYN-FRONT', 'p1', [0, 1], frame);
  await book.take('front', 'SYN-FRONT', 'p1', [0, 1], view, frame);
  const front = await book.ledger('front');
  const deskCase = await book.ledger('case');
  assert.equal(front.some((r) => r.label === 'SYN-FRONT'), true);
  assert.equal(deskCase.some((r) => r.label === 'SYN-FRONT'), false);
  assert.equal(front[0].local, 'front');
});

test('影像相关性低于阈值不得指认为同一签件', async (t) => {
  const { rig } = await freshRig(t);
  const book = new AssignmentBook(rig);
  const a = synthImage(1, 1);
  const b = synthImage(2, 2); // 不同种子，几乎不相关
  const frame = { side: 'left', first: 0, pixels: b, crc: 1 };
  await assert.rejects(
    () => book.take('front', 'SYN-CORR', 'p', [0, 8], a, frame),
    /readback does not match|correlation/,
  );
});
