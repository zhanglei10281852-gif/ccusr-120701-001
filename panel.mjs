import { createServer } from 'node:net';
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
const [model,port='0',file]=process.argv.slice(2);
if(!['left','right'].includes(model)||!file)throw new Error('需要模拟板型与本地盘');
let s={boot:1,clock:0,busyUntil:0,stage:[],display:Array(96).fill(0),residue:0,history:[]};
try{s=JSON.parse(readFileSync(file));s.boot++;s.stage=[];s.clock=0;s.busyUntil=0;}catch(e){if(e.code!=='ENOENT')throw e;}
const persist=()=>{writeFileSync(file+'.tmp',JSON.stringify(s));renameSync(file+'.tmp',file);};
function act(x){
  if(x.op==='read')return s;
  if(x.boot!==s.boot)return {error:'old boot'};
  if(x.op==='tick'&&Number.isInteger(x.to)&&x.to>=s.clock){s.clock=x.to;}
  else if(x.op==='dma'&&s.clock>=s.busyUntil&&Number.isInteger(x.row)&&x.row>=0&&x.row<8&&
     typeof x.bytes==='string'&&/^[\da-f]{24}$/i.test(x.bytes)){
    const bytes=Array.from(Buffer.from(x.bytes,'hex'));
    s.stage.push({row:x.row,bytes});s.busyUntil=s.clock+2;
  }else if(x.op==='pulse'&&s.stage.length&&s.clock>=s.busyUntil&&['erase','draw','trim'].includes(x.phase)){
    const hold={erase:700,draw:280,trim:130}[x.phase];
    const cells=s.stage.length*12;const limit=x.cut_after??cells;
    if(!Number.isInteger(limit)||limit<0||limit>cells)return {error:'invalid physical cut'};
    let done=0;for(const q of s.stage)for(let i=0;i<12;i++){
      if(done++>=limit)continue;
      let dst=q.row*12+i;
      if(model==='right')dst=q.row*12+11-i;
      if(x.phase==='erase')s.display[dst]=0;
      if(x.phase==='draw'||x.phase==='trim')s.display[dst]=q.bytes[i];
    }
    s.history.push({at:s.clock,boot:s.boot,phase:x.phase,rows:s.stage.map(q=>q.row),wave:x.wave,native_cells:limit,full_cells:cells});
    s.stage=[];s.residue=x.phase==='erase'&&cells===96&&limit===96?0:s.residue+1;s.busyUntil=s.clock+hold;
  }else return {error:'BUSY or unsupported register'};
  persist();return s;
}
const server=createServer(sock=>{
  sock.setEncoding('utf8');let line='';sock.on('data',c=>{line+=c;if(!line.includes('\n'))return;
    try{sock.end(JSON.stringify(act(JSON.parse(line.split('\n',1)[0])))+'\n');}catch{sock.end('{"error":"malformed"}\n');}
  });
});
persist();server.listen(+port,'127.0.0.1',()=>console.log(server.address().port));
