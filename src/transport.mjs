import { connect } from 'node:net';

// 一行 JSON 的 TCP RPC：所有台架替身（板卡、电源、波形存储）都用这个线协议
export async function rpc(port, msg) {
  const s = connect(port, '127.0.0.1', () => s.end(JSON.stringify(msg) + '\n'));
  s.on('error', () => {}); // 连接级错误转为下面的可捕获拒绝，避免裸 unhandledRejection
  const chunks = [];
  for await (const p of s) chunks.push(p);
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) {
    const e = new Error(`no response from ${port}`);
    e.code = 'RPC_NO_RESPONSE'; e.port = port; throw e;
  }
  return JSON.parse(text);
}

export async function httpGet(port, path) {
  const res = await fetch('http://127.0.0.1:' + port + path);
  const buf = Buffer.from(await res.arrayBuffer());
  return { status: res.status, buf, json: safeJson(buf), text: buf.toString('utf8') };
}

export async function httpPost(port, path, obj) {
  const res = await fetch('http://127.0.0.1:' + port + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(obj),
  });
  const buf = Buffer.from(await res.arrayBuffer());
  return { status: res.status, buf, json: safeJson(buf), text: buf.toString('utf8') };
}

function safeJson(buf) {
  try { return JSON.parse(buf.toString('utf8')); } catch { return undefined; }
}
