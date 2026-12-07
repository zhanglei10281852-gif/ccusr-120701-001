import {crc32} from 'node:zlib';import {createServer} from 'node:net';import {readFileSync,writeFileSync,renameSync} from 'node:fs';
const [unit,port='0',path,lutDisk]=process.argv.slice(2);if(!['L-301','R-301'].includes(unit))throw Error('physical panel code');
let s={unit,boot:1,busClock:0,caps:[3,3,3,3],charge:Array(96).fill(0),indices:Array(96).fill(1),sticker:null,actualFrame:[],lutRevision:1,lutCrc:null,lutImage:null,connectedMultiplier:0,orientation:unit==='R-301'?180:0};
try{s=JSON.parse(readFileSync(path));if(s.unit!==unit)throw Error('different body');s.boot++;s.busClock=0;s.actualFrame=[];}catch(e){if(e.code!=='ENOENT')throw e;}
function save(){writeFileSync(path+'.tmp',JSON.stringify(s));renameSync(path+'.tmp',path);}
function op(x){if(x.op==='read')return s;if(x.boot!==s.boot||!Number.isFinite(x.clock)||x.clock<s.busClock)return {error:'boot or clock'};
  if(x.op==='reset-panel'&&x.witness==='fresh-body'){
    // 换上全新物理牌身：电荷/灰阶/临时帧/贴码归零，当前采用标尺与板向保留
    s.charge=Array(96).fill(0);s.indices=Array(96).fill(1);s.actualFrame=[];s.sticker=null;s.caps=[3,3,3,3];
  }
  else if(x.op==='attach-sticker'&&typeof x.label==='string'&&x.witness==='contact-tag')s.sticker=x.label;
  else if(x.op==='direction'&&[0,180].includes(x.orientation)&&x.witness==='anchor-contact')s.orientation=x.orientation;
  else if(x.op==='sensor-pad'&&Number.isInteger(x.multipliers)&&x.multipliers>=0&&x.multipliers<=15&&x.witness==='current-pad')s.connectedMultiplier=x.multipliers;
  else if(x.op==='apply-lut'&&Number.isInteger(x.revision)&&x.witness==='read-back-crc'){
    if(lutDisk){const nv=JSON.parse(readFileSync(lutDisk));const b=Buffer.from(nv['slot'+nv.adopt],'hex');
      if(nv.unit!==unit||b[4]!==x.revision||b.readUInt32LE(56)!==x.crc||crc32(b.subarray(0,56))!==x.crc||b[15]!==s.connectedMultiplier)
        return {error:'actual installed LUT or pad differs'};
      s.lutCrc=x.crc;s.lutImage=b.toString('hex');
    }else if(x.revision!==1 && x.revision!==2)return {error:'attached LUT device required'};
    s.lutRevision=x.revision;
  }
  else if(x.op==='temperature-reset'&&x.electrode>=0&&x.electrode<4&&Number.isInteger(x.electrode)&&Number.isInteger(x.capacity)&&x.capacity>=0&&x.capacity<=9)s.caps[x.electrode]=x.capacity;
  else if(x.op==='pulse-row'&&Number.isInteger(x.row)&&x.row>=0&&x.row<8&&typeof x.drive==='string'&&/^[012]{12}$/.test(x.drive)&&typeof x.temp==='number'){
    const n=x.cut_after??12;if(!Number.isInteger(n)||n<0||n>12)return {error:'partial pulse length'};
    const curve=s.lutImage?Buffer.from(s.lutImage,'hex'):null;
    const band=curve?[[curve[8],curve[9]],[curve[10],curve[11]],[curve[12],curve[13]]].findIndex(([lo,hi])=>lo<=x.temp&&x.temp<=hi):-1;
    if(curve&&band<0)return {error:'outside real LUT band'};
    let changed=[];for(let c=0;c<n;c++){const i=x.row*12+c,lane=Math.floor(c/3),direction=Number(x.drive[c])-1;
      if(direction===0)continue;if(s.caps[lane]===0)continue;
      const off=16+((band*12+lane*4+(direction>0?1:2))%40);
      const factor=s.connectedMultiplier&(1<<lane)?2:1;
      const delta=curve?curve.readInt8(off)*factor:direction*(x.temp<13?1:3);
      s.charge[i]=Math.max(-9,Math.min(9,s.charge[i]+delta));s.indices[i]=s.charge[i]>=5?3:s.charge[i]>=2?2:s.charge[i]>=0?1:0;
      changed.push(i);}
    for(let i=0;i<4;i++)if([...x.drive.slice(i*3,i*3+3)].some(v=>v!=='1')&&i*3<n)s.caps[i]=Math.max(0,s.caps[i]-1);
    s.actualFrame.push({boot:s.boot,at:x.clock,sticker:s.sticker,revision:s.lutRevision,row:x.row,n,drive:x.drive,changed});
  }else return {error:'bad physical command'};
  s.busClock=x.clock;save();return s;
}
const server=createServer(sock=>{sock.setEncoding('utf8');let b='';sock.on('data',x=>{b+=x;if(!b.includes('\n'))return;try{sock.end(JSON.stringify(op(JSON.parse(b.split('\n',1)[0])))+'\n');}catch{sock.end('{"error":"frame"}\n');}});});save();server.listen(+port,'127.0.0.1',()=>console.log(server.address().port));
