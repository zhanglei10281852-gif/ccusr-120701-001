import {createServer} from 'node:net';import {readFileSync,writeFileSync,renameSync} from 'node:fs';import {crc32} from 'node:zlib';import {fileURLToPath} from 'node:url';
const [unit,port='0',disk]=process.argv.slice(2);let s={unit,boot:1,slotA:readFileSync(fileURLToPath(new URL('fixtures/wave-lut-1.bin',import.meta.url))).toString('hex'),slotB:'ff'.repeat(64),adopt:'A',nvClock:0,writeLog:[],activation:[]};
try{s=JSON.parse(readFileSync(disk));if(s.unit!==unit)throw Error('wrong body');s.boot++;s.nvClock=0;}catch(e){if(e.code!=='ENOENT')throw e;}
function save(){writeFileSync(disk+'.tmp',JSON.stringify(s));renameSync(disk+'.tmp',disk);}
function act(x){if(x.op==='read')return s;if(x.boot!==s.boot||!Number.isInteger(x.at)||x.at<s.nvClock||!['A','B'].includes(x.slot))return {error:'boot slot or clock'};
 const k='slot'+x.slot, b=Buffer.from(s[k],'hex');
 if(x.op==='page'&&x.slot!==s.adopt&&[0,16,32,48].includes(x.address)&&typeof x.hex==='string'&&/^(?:[0-9a-f]{2}){16}$/i.test(x.hex)){
    const n=x.cut_after??16;if(!Number.isInteger(n)||n<0||n>16)return {error:'fault byte'};Buffer.from(x.hex,'hex').copy(b,x.address,0,n);s[k]=b.toString('hex');s.writeLog.push({boot:s.boot,at:x.at,address:x.address,n,slot:x.slot});
 }else if(x.op==='adopt'&&b.subarray(0,4).toString()==='LUT1'&&b[63]===165&&crc32(b.subarray(0,56))===b.readUInt32LE(56)){
    s.adopt=x.slot;s.activation.push({generation:s.boot,at:x.at,slot:x.slot,version:b[4]});
 }else return {error:'bad or torn curve'};s.nvClock=x.at;save();return s;}
const srv=createServer(c=>{c.setEncoding('utf8');let b='';c.on('data',x=>{b+=x;if(!b.includes('\n'))return;try{c.end(JSON.stringify(act(JSON.parse(b.split('\n',1)[0])))+'\n');}catch{c.end('{"error":"frame"}\n');}});});save();srv.listen(+port,'127.0.0.1',()=>console.log(srv.address().port));
