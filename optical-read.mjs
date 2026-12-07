import {createServer} from 'node:http';import {readFileSync,appendFileSync} from 'node:fs';import {crc32} from 'node:zlib';
const [view,port='0',disk,board]=process.argv.slice(2);if(!['left','right'].includes(view)||!board)throw Error('optical jig identity');
const server=createServer((req,res)=>{
 try{
  let u=new URL(req.url,'http://127.0.0.1');if(u.pathname!=='/scan')throw Error();
  const s=JSON.parse(readFileSync(board));const label=u.searchParams.get('label');const first=Number(u.searchParams.get('first')),last=Number(u.searchParams.get('last'));
  if(!label||first<0||last>8||first>=last||!Number.isInteger(first)||!Number.isInteger(last))throw Error();
  const p=Buffer.alloc((last-first)*12+16);p.writeUInt16LE(0x4a91);p[2]=s.boot;p[3]=view==='right'?2:1;p[4]=first;p[5]=last;
  p.writeUInt16LE(s.residue,6);p.writeUInt32LE(s.clock,8);
  for(let r=first;r<last;r++)for(let c=0;c<12;c++)p[12+(r-first)*12+c]=s.display[r*12+c];
  p.writeUInt32LE(crc32(p.subarray(0,p.length-4)),p.length-4);
  appendFileSync(disk,JSON.stringify({label,first,last,boot:s.boot,clock:s.clock,crc:p.readUInt32LE(p.length-4)})+'\n');
  res.setHeader('content-type','application/octet-stream');res.end(p);
 }catch{res.statusCode=422;res.end();}
});server.listen(+port,'127.0.0.1',()=>console.log(server.address().port));
