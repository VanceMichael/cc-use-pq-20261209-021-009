import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { broken, configured, examples, order, session, sources } from '../examples/fixtures.js';
import { Input, digest, hash } from '../src/wire/binary.js';
import { encodeTape } from '../src/wire/tape.js';
import { settle } from '../src/desk/booking.js';
import { auditArrival } from '../src/receipt/census.js';
import { issue, open } from '../src/receipt/handover.js';
import { decodeJson, parseCensus, parseOrder, parseTape, parseTrial, parseWave, parseWindow } from '../src/receipt/input.js';

const cli = fileURLToPath(new URL('../src/main.js', import.meta.url));
function invoke(...args: string[]) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 4000 });
}
test('领用与异地重算重用完全相同的样件和旧规则', () => {
  const [a,b] = examples();
  const shift = configured(a,b);
  const body = issue(shift,order);
  const reopened = open(body);
  assert.equal(reopened.fingerprint,digest(body));
  assert.deepEqual(reopened.booking,settle(shift,order));
  assert.deepEqual(reopened.sources,[digest(b),digest(a)]);
  assert.deepEqual(issue(configured(b,a),order),body);
  assert.ok(body.includes(a));
  assert.ok(body.includes(b));
  assert.throws(()=>issue(shift,{...order,finish:140}),/尚未通过/);
  assert.throws(()=>issue(configured(a,broken(b,'CHECK-B')),order),/尚未通过/);
});
test('改变内层结果后重排外层摘要也不能虚报计算结果', () => {
  const expr = issue(configured(...examples()),order);
  const changed = Buffer.from(expr);
  const reader = new Input(changed.subarray(37),37);
  reader.block(reader.count(2048,'声明'));
  changed[reader.offset] ^= 1;
  hash(changed.subarray(37)).copy(changed,5);
  assert.throws(()=>open(changed),/净重和实际重算不一致/);
  const replaced = Buffer.from(expr);
  replaced[replaced.length-1] ^= 1;
  hash(replaced.subarray(37)).copy(replaced,5);
  assert.throws(()=>open(replaced),/已改变的原件/);
  assert.throws(()=>open(expr.subarray(0,-4)),/领用件摘要/);
});
test('清单明确区分重传、无关、错号和丢失', () => {
  const [a,b] = examples();
  const plan = { session, tapes:[
    { desk:'DOOR',serial:1,hash:digest(a),required:true },
    { desk:'BENCH',serial:8,hash:digest(b),required:true },
    { desk:'EXTRA',serial:9,hash:digest(a),required:false },
  ] };
  const res = auditArrival(plan,[{name:'A',bytes:a},{name:'A2',bytes:a},{name:'B',bytes:b}]);
  assert.equal(res.pass,true);
  assert.deepEqual(res.rows.map(x=>x.state),['complete','complete','missing']);
  assert.deepEqual(res.rows[0].samples,['A','A2']);
  assert.equal(res.bytes,a.length*2+b.length);
  const external = encodeTape({...sources[0],session:'OTHER'});
  const bad = auditArrival(plan,[{name:'OTHER',bytes:external},{name:'B',bytes:broken(b,'BUCKETS')},{name:'RAW',bytes:Buffer.from([9])}]);
  assert.equal(bad.pass,false);
  assert.deepEqual(bad.rows.map(x=>x.state),['missing','damaged','missing']);
  assert.deepEqual(bad.rows[1].badBlocks,['BUCKETS']);
  assert.equal(bad.unrelated[0].name,'OTHER');
  assert.equal(bad.unreadable[0].name,'RAW');
  const conflict = auditArrival(plan,[{name:'A',bytes:a},{name:'OTHER',bytes:broken(a,'OPEN')}]);
  assert.equal(conflict.rows[0].state,'conflict');
  assert.throws(()=>auditArrival(plan,[{name:'A',bytes:a},{name:'A',bytes:b}]),/送件标识有重复/);
});
test('支持实际参数和嵌套格式检查，而不接受意外字段', () => {
  assert.deepEqual(parseTape(decodeJson(Buffer.from(JSON.stringify(sources[0])))),sources[0]);
  assert.deepEqual(parseOrder(order),order);
  assert.throws(()=>parseOrder({...order,minimum:{amber:-1}}),/最低领取量/);
  assert.throws(()=>parseOrder({...order,minimum:{other:1}}),/未支持/);
  assert.throws(()=>parseTape({...sources[0],segments:[{...sources[0].segments[0],entries:[{kind:'made',id:'A',at:0}]}]}),/未知的记录类型/);
  assert.throws(()=>decodeJson(Buffer.from([0xff])),/UTF-8/);
  assert.throws(()=>decodeJson(Buffer.from('{')),/UTF-8/);
  assert.deepEqual(parseWindow({ from:100,through:180,session,desk:'DOOR' }),{ from:100,through:180,session,desk:'DOOR' });
  assert.throws(()=>parseWindow({ from:100,through:80,session }),/窗口结束/);
  assert.deepEqual(parseTrial({ session,lot:'LOT-17',through:150,ages:[20,100] }),{ session,lot:'LOT-17',through:150,ages:[20,100] });
  assert.throws(()=>parseTrial({ session,lot:'LOT-17',through:150,ages:[] }),/校准条件/);
  assert.throws(()=>parseCensus({ session,tapes:[{desk:'X',serial:1,hash:'junk',required:1}] }),/必收标识/);
  assert.deepEqual(parseWave({ id:'WAVE',session,at:201,carts:[{name:'A',limits:{amber:400}}],
    requests:[{cart:'A',order}] }).carts,[{name:'A',limits:{amber:400}}]);
});
test('正式入口从分件写入走到领取并可在另一进程复算', async context => {
  const dir = await mkdtemp(join(tmpdir(),'sortdesk-'));
  context.after(()=>rm(dir,{force:true,recursive:true}));
  const [a,b,orderPath,first,second,receipt,window,blocked] =
    ['a.json','b.json','order.json','a.bin','b.bin','pass.bin','window.json','bad.bin'].map(x=>join(dir,x));
  await writeFile(a,JSON.stringify(sources[0]));
  await writeFile(b,JSON.stringify(sources[1]));
  await writeFile(orderPath,JSON.stringify(order));
  await writeFile(window,JSON.stringify({session,from:100,through:155}));
  assert.equal(invoke('encode',a,first).status,0);
  assert.equal(invoke('encode',b,second).status,0);
  assert.equal(JSON.parse(invoke('inspect',first).stdout).blocks[0].id,'OPEN');
  const audit = JSON.parse(invoke('audit',window,first,second).stdout);
  assert.deepEqual(audit.sortingIds,['BUCKET-1','BUCKET-2','BUCKET-3']);
  assert.equal(JSON.parse(invoke('settle',orderPath,first,second).stdout).delta,0);
  const submitted = invoke('issue',orderPath,receipt,first,second);
  assert.equal(submitted.status,0,submitted.stderr);
  const replay = invoke('replay',receipt);
  assert.equal(replay.status,0,replay.stderr);
  assert.deepEqual(JSON.parse(replay.stdout),JSON.parse(submitted.stdout));
  const saved = await readFile(receipt);
  await writeFile(blocked,broken(await readFile(second),'BUCKETS'));
  const refused = invoke('issue',orderPath,receipt,first,blocked);
  assert.equal(refused.status,1);
  assert.equal(JSON.parse(refused.stderr).code,'ineligible');
  assert.deepEqual(await readFile(receipt),saved);
  const link = join(dir,'link');
  await symlink(first,link);
  assert.equal(invoke('inspect',link).status,1);
});
test('实际窗口对独立目录损坏有明示的失败，不影响可确认的其他工位', () => {
  const [a,b] = examples();
  const plan = { session, tapes:[
    { desk:'DOOR',serial:1,hash:digest(a),required:true },
    { desk:'BENCH',serial:8,hash:digest(b),required:true },
  ] };
  const short = Buffer.from(a.subarray(0,40));
  const res = auditArrival(plan,[{name:'SHORT',bytes:short},{name:'VALID',bytes:b}]);
  assert.equal(res.pass,false);
  assert.equal(res.rows[0].state,'missing');
  assert.equal(res.rows[1].state,'complete');
  assert.equal(res.unreadable[0].name,'SHORT');
  const differently = encodeTape({ ...sources[0], segments:[sources[0].segments[0]] });
  const next = auditArrival(plan,[{name:'OTHER',bytes:differently},{name:'VALID',bytes:b}]);
  assert.equal(next.rows[0].state,'mismatch');
  assert.equal(next.rows[1].state,'complete');
});

test('收件端不会把只保留分段字节的文件当成领用件', () => {
  const bytes = issue(configured(...examples()),order);
  const road = new Input(bytes);
  road.magic('HAND');
  assert.equal(road.byte(),1);
  const summary = road.block(32);
  assert.ok(hash(bytes.subarray(37)).equals(summary));
  assert.throws(()=>open(examples()[0]),/识别标记/);
  assert.match(invoke().stdout,/离线筹码称重带工作台/);
});

test('查看跨台校准和装车在同一正规入口提供所选时点依据', async context => {
  const dir = await mkdtemp(join(tmpdir(),'wave-proof-'));
  context.after(() => rm(dir,{recursive:true,force:true}));
  const [first,second,wave,check] = ['one','two','wave.json','checks.json'].map(x=>join(dir,x));
  const [a,b] = examples();
  await writeFile(first,a);
  await writeFile(second,b);
  await writeFile(check,JSON.stringify({session,lot:order.lot,through:150,ages:[25,100]}));
  const located = invoke('calibrations',check,first,second);
  assert.equal(located.status,0,located.stderr);
  const evidence = JSON.parse(located.stdout);
  assert.equal(evidence.eligible[0].result[0].value.status,'stale');
  assert.equal(evidence.eligible[0].result[1].value.proof.id,'PLATFORM-1');
  await writeFile(wave,JSON.stringify({
    session,id:'ROUND',at:150,
    carts:[{name:'P',limits:{ amber:80,green:40,clear:90 }}],
    requests:[{cart:'P',order},{cart:'P',order:{...order,request:'RENAMED'}}],
  }));
  const carried = invoke('wave',wave,first,second);
  assert.equal(carried.status,0,carried.stderr);
  const loaded = JSON.parse(carried.stdout);
  assert.deepEqual(loaded.assigned.map((x:{state:string})=>x.state),['loaded','already-loaded']);
  assert.equal(loaded.assigned[1].citedRequest,'CLAIM-1');
  assert.deepEqual(loaded.tapes,[digest(b),digest(a)]);
});
