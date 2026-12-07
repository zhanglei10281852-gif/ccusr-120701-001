import {readFileSync} from 'node:fs';import {crc32} from 'node:zlib';import assert from 'node:assert/strict';
const f=readFileSync(process.argv[2]);const station=Number(process.argv[3]);let found=[];
for(let i=0;i<f.length;){assert.equal(f.readUInt16LE(i),0x791f);const rows=[f[i+6],f[i+7]];assert.ok(rows[1]>rows[0]);const end=i+12+(rows[1]-rows[0])*3;assert.ok(end<=f.length);assert.equal(crc32(f.subarray(i,end-4)),f.readUInt32LE(end-4));
 if(f[i+2]===station)found.push({body:f[i+3],label:f.readUInt16LE(i+4),rows,pixels:[...f.subarray(i+8,end-4)].flatMap(b=>[6,4,2,0].map(j=>(b>>j)&3))});i=end;}
assert.equal(found.length,1);console.log(JSON.stringify(found[0]));
