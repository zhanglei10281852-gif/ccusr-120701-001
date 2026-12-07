import { createServer } from 'node:http';
import { appendFileSync,readFileSync } from 'node:fs';
const [name,port='0',file]=process.argv.slice(2);
if(!['front','case'].includes(name)||!file)throw new Error('独立检签端');
let rows=[];
try{rows=readFileSync(file,'utf8').split('\n').filter(Boolean).map(JSON.parse);}catch(e){if(e.code!=='ENOENT')throw e;}
const srv=createServer(async(req,res)=>{
 let data;
 if(req.url==='/ledger'&&req.method==='GET')data=rows;
 else if(req.url==='/ledger'&&req.method==='POST'){
   try{let raw=[];for await(const p of req)raw.push(p);const x=JSON.parse(Buffer.concat(raw));
    if(typeof x.label!=='string'||typeof x.image!=='string'||typeof x.lot!=='string'||!['camera','taken','returned'].includes(x.kind))throw new Error();
    const prior=rows.filter(r=>r.label===x.label).at(-1);
    if((x.kind==='returned'&&prior?.kind!=='taken')||(x.kind==='taken'&&prior?.kind!=='camera')||
       (x.kind==='camera'&&prior?.kind==='taken'))res.statusCode=409;
    else { data={...x,local:name,seq:rows.length+1};rows.push(data);appendFileSync(file,JSON.stringify(data)+'\n'); }
   }catch{res.statusCode=422;}
 }else res.statusCode=404;
 res.setHeader('content-type','application/json');res.end(JSON.stringify(data??{}));
});srv.listen(+port,'127.0.0.1',()=>console.log(srv.address().port));
