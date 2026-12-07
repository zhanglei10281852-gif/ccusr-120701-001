import {createServer} from 'node:http';import {readFileSync,appendFileSync} from 'node:fs';import {crc32} from 'node:zlib';
const [port='0',board,path]=process.argv.slice(2);
const srv=createServer((req,res)=>{
 try{const u=new URL(req.url,'http://127.0.0.1');const s=JSON.parse(readFileSync(board));const first=Number(u.searchParams.get('from')),end=Number(u.searchParams.get('to'));
 if(u.pathname!=='/measure'||!s.sticker||first<0||end>8||end<=first||!Number.isInteger(first)||!Number.isInteger(end))throw Error();
 const name=Buffer.from(s.unit),label=Buffer.from(s.sticker);const a=Buffer.alloc(13+name.length+label.length+(end-first)*12+4);a.writeUInt16BE(0xf891);a[2]=s.boot;a[3]=s.lutRevision;a[4]=first;a[5]=end;a[6]=name.length;a[7]=label.length;a.writeUInt16BE(s.orientation,8);a.writeUIntBE(s.busClock,10,3);name.copy(a,13);label.copy(a,13+name.length);
 for(let r=first;r<end;r++)for(let c=0;c<12;c++){const i=r*12+c;const opticalCodes=s.lutRevision===3?[24,83,169,230]:[22,86,164,232];const value=opticalCodes[s.indices[i]];a[13+name.length+label.length+(r-first)*12+c]=value;}
 a.writeUInt32BE(crc32(a.subarray(0,a.length-4)),a.length-4);appendFileSync(path,JSON.stringify({unit:s.unit,tag:s.sticker,crc:a.readUInt32BE(a.length-4),boot:s.boot,clock:s.busClock})+'\n');res.setHeader('content-type','application/octet-stream');res.end(a);
 }catch{res.statusCode=409;res.end();}
});srv.listen(+port,'127.0.0.1',()=>console.log(srv.address().port));
