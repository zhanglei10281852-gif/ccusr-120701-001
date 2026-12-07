import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { connect } from 'node:net';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
async function start(t, script, args){
 const c=spawn(process.execPath,[script,...args],{stdio:['ignore','pipe','inherit']});
 t.after(()=>c.kill());const [v]=await once(c.stdout,'data');return {c,port:Number(v.toString().trim())};
}
async function rpc(port,x){const s=connect(port,'127.0.0.1',()=>s.end(JSON.stringify(x)+'\n'));let a=[];for await(const p of s)a.push(p);return JSON.parse(Buffer.concat(a));}
const post=(port,x)=>fetch('http://127.0.0.1:'+port+'/ledger',{method:'POST',body:JSON.stringify(x)});

test('排队及物理刷新、右板列反排',async t=>{const d=await mkdtemp(join(tmpdir(),'panel-'));const {port}=await start(t,'panel.mjs',['right','0',join(d,'board')]);
 let x=await rpc(port,{op:'dma',boot:1,row:2,bytes:'000102030405060708090a0b'});assert.equal(x.stage.length,1);assert.ok(x.display.every(v=>v===0));
 assert.match((await rpc(port,{op:'pulse',boot:1,phase:'draw',wave:'R2'})).error,/BUSY/);
 await rpc(port,{op:'tick',boot:1,to:2});x=await rpc(port,{op:'pulse',boot:1,phase:'draw',wave:'R2'});assert.equal(x.display[24],11);assert.equal(x.display[35],0);});
test('照片与在场领件事实',async t=>{const d=await mkdtemp(join(tmpdir(),'pickup-'));const {port}=await start(t,'pickup.mjs',['case','0',join(d,'desk')]);
 const p={label:'B-208',image:'sample',lot:'plate-2'};assert.equal((await post(port,{...p,kind:'taken'})).status,409);
 assert.equal((await post(port,{...p,kind:'camera'})).status,200);assert.equal((await post(port,{...p,kind:'taken'})).status,200);
 assert.equal((await post(port,{...p,kind:'camera'})).status,409);assert.equal((await post(port,{...p,kind:'returned'})).status,200);});
