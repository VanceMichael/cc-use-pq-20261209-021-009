import assert from 'node:assert/strict';
import { test } from 'node:test';
import { binsSegment, broken, calibrationSegment, configured, examples, inputSegment, order, session, sources, tableSegment, tape } from '../examples/fixtures.js';
import { compareAt, bulkOrders, windowEvidence } from '../src/desk/audit.js';
import { ScaleBook } from '../src/desk/calibration.js';
import { settle } from '../src/desk/booking.js';
import { loadWave, type Wave } from '../src/desk/dispatch.js';
import { compareCalibration } from '../src/desk/recheck.js';
import { Shift } from '../src/desk/intake.js';
import { digest } from '../src/wire/binary.js';
import { encodeTape } from '../src/wire/tape.js';

test('独立秤台的校准、分桶与进场平衡共同得到可领结果', () => {
  const [a, b] = examples();
  const shift = configured(a,b);
  const receipt = settle(shift,order);
  assert.equal(receipt.disposition, 'deliver');
  assert.equal(receipt.intake?.net, 120);
  assert.equal(receipt.intake?.origin.tape, digest(a));
  assert.equal(receipt.intake?.calibration.id, 'PLATFORM-1');
  assert.deepEqual(receipt.amounts, { amber: 60, green: 40, clear: 20 });
  assert.equal(receipt.total, 120);
  assert.equal(receipt.delta, 0);
  assert.deepEqual(receipt.allocations.map(a => a.calibration.id), ['TABLE-1','TABLE-1','TABLE-1']);
  assert.equal(receipt.allocations[1].origin.tape, digest(b));
  assert.equal(receipt.blocking, 0);
});
test('先办理和稍晚办理可以核对真缺件及达到最低要求的时点', () => {
  const shift = configured(...examples());
  const result = compareAt(shift, { ...order, finish: 117 }, 150);
  assert.equal(result.before.disposition, 'hold');
  assert.equal(result.before.delta, 60);
  assert.ok(result.before.issues.some(x => x.category === 'minimum'));
  assert.equal(result.after.disposition, 'deliver');
  assert.equal(result.after.delta, 0);
  assert.deepEqual(result.intervening?.sortingIds, ['BUCKET-2','BUCKET-3']);
  assert.deepEqual(result.changes, [{ material: 'green', before: 0, after: 40 }, { material: 'clear', before: 0, after: 20 }]);
  assert.equal(compareAt(shift,order,order.finish).intervening, null);
  assert.throws(() => compareAt(shift,order,0), /新的结算时点/);
});
test('迟到记录不改写已办理时点，同号冲突和跨班次可分辨', () => {
  const [a,b] = examples();
  const shift = configured(a,b);
  assert.equal(shift.receive(a).repeated, true);
  assert.equal(shift.originals().length, 2);
  assert.throws(() => shift.receive(broken(a,'OPEN')), /已有不同内容/);
  const foreign = encodeTape({ ...sources[1], session: 'ELSE' });
  assert.throws(() => shift.receive(foreign), /另一个班次/);
  assert.throws(() => settle(shift,{ ...order, session: 'TEST' }), /另一班次/);
  const entry = binsSegment.entries[0];
  const next = encodeTape(tape('BENCH',9,{...binsSegment, id:'NEXT',entries:[{ ...entry, id: 'NEXT-AMBER', at:200 }]}));
  shift.receive(next);
  assert.equal(settle(shift,order).total,120);
  assert.equal(settle(shift,{ ...order, finish:203 }).disposition,'hold');
});
test('完好记录与获准时段独立于其他受损通道', () => {
  const [a,b] = examples();
  const shift = configured(a, broken(b,'BUCKETS'));
  const res = settle(shift,order);
  assert.equal(res.intake?.net,120);
  assert.equal(res.total,0);
  assert.ok(res.issues.some(x=>x.category==='damage' && x.source?.block.id==='BUCKETS'));
  const window = windowEvidence(shift,{ desk:'BENCH',from:110,through:140 });
  assert.equal(window.unresolved[0].block.id,'BUCKETS');
  assert.deepEqual(window.sortingIds,[]);
  assert.equal(window.rawTotals.amber,0);
  const later = windowEvidence(shift,{ desk:'BENCH',from:170,through:180 });
  assert.deepEqual(later.unresolved,[]);
});
test('未登记或已过时的校准不再借用另一台秤的情况', () => {
  const shift = configured(...examples());
  const report = compareCalibration(shift,{ lot:order.lot,through:150,ages:[25,100] });
  assert.deepEqual(report.eligible.map(x=>x.result[0].value.status),['stale','ready','stale','stale']);
  assert.ok(report.eligible.every(x=>x.result[1].value.status==='ready'));
  assert.throws(()=>compareCalibration(shift,{ lot:order.lot,through:150,ages:[25,25] }),/重复/);
  const partial = configured(encodeTape(tape('DOOR',1,inputSegment)));
  const without = settle(partial,order);
  assert.equal(without.intake,null);
  assert.match(without.issues[0].detail,/有效校准/);
});
test('有效时段内出现校准坏块及并列异读数需要先确认', () => {
  const [a,b] = examples();
  const usable = configured(a,b);
  const row = usable.survey('sorting').accessible.at(-1)!;
  assert.equal(new ScaleBook(usable).weigh(row,100).status,'ready');
  const source = tableSegment.entries[0];
  const newer = encodeTape(tape('BENCH',9,{ ...tableSegment,id:'CHECK-NEW',entries:[{ ...source, id:'TABLE-2', at:110 }]}));
  const withDamage = configured(a,b,broken(newer,'CHECK-NEW'));
  assert.equal(new ScaleBook(withDamage).weigh(row,100).status,'damaged');
  const alternate = encodeTape(tape('BENCH',10,{
    ...tableSegment, id:'CONFLICT',entries:[{ kind:'check',id:'TABLE-3',at:90,empty:0,read:200,reference:110 }],
  }));
  assert.equal(new ScaleBook(configured(a,b,alternate)).weigh(row,100).status,'ambiguous');
  const result = settle(configured(a,b,alternate),order);
  assert.equal(result.allocations.length,0);
  assert.ok(result.issues.some(x=>/不同校准/.test(x.detail)));
});
test('相同实读数的重复校准, 按来件顺序不同仍得出同一依据', () => {
  const [a,b] = examples();
  const second = encodeTape(tape('BENCH',55,{ ...tableSegment,id:'OTHER' }));
  const firstOrder = settle(configured(a,b,second), order);
  const secondOrder = settle(configured(second,b,a), order);
  assert.deepEqual(firstOrder, secondOrder);
  assert.equal(firstOrder.disposition,'deliver');
  assert.equal(firstOrder.allocations[0].net,60);
});
test('登记原件后输出副本不能改动柜台原物', () => {
  const [a,b] = examples();
  const shift = configured(a,b);
  const copies = shift.originals();
  const initial = copies.map(x=>x.hash);
  copies[0].bytes.fill(0);
  const rows = shift.survey('intake');
  Object.assign(rows.accessible[0].entry, { raw:0 });
  assert.equal(settle(shift,order).intake?.net,120);
  assert.deepEqual(shift.originals().map(x=>digest(x.bytes)),initial);
});
test('显式缺测与正确零值对能否领取有不同影响', () => {
  const a = examples()[0];
  const absent = { ...binsSegment,entries:[...binsSegment.entries,
    { kind:'missing' as const, id:'MISSING-1', parent:order.lot, at:149, material:'clear' as const, reason:'missed' as const }] };
  const zero = { ...binsSegment,entries:[...binsSegment.entries,
    { kind:'out' as const, id:'ZERO-1', parent:order.lot, at:149, material:'clear' as const, raw:0 }] };
  const weigh = (s: typeof binsSegment) => settle(configured(a,encodeTape(tape('BENCH',8,s,tableSegment))),order);
  assert.equal(weigh(absent).disposition,'hold');
  assert.equal(weigh(absent).delta,0);
  assert.equal(weigh(zero).disposition,'deliver');
  assert.equal(weigh(zero).allocations.at(-1)?.net,0);
});
test('班次发车仅按此次顺序扣减，拒绝超装也保留合规后续', () => {
  const shift = configured(...examples());
  const wave: Wave = {
    session, id:'WAVE-10',at:155,
    carts:[{name:'TINY',limits:{amber:59}},{name:'OK',limits:{amber:80,green:50,clear:33}}],
    requests:[{cart:'TINY',order},{cart:'OK',order:{...order,request:'NEXT'}},
      {cart:'OK',order:{...order,request:'REPEAT'}}],
  };
  const loaded = loadWave(shift,wave);
  assert.deepEqual(loaded.assigned.map(x=>x.state),['capacity','loaded','already-loaded']);
  assert.equal(loaded.assigned[2].citedRequest,'NEXT');
  assert.deepEqual(loaded.left[0],{cart:'TINY',capacity:{amber:59,green:0,clear:0}});
  assert.deepEqual(loaded.left[1],{cart:'OK',capacity:{amber:20,green:10,clear:13}});
  assert.deepEqual(loadWave(shift,wave,loaded.tapes),loaded);
  assert.throws(()=>loadWave(shift,wave,[]),/所用称重带/);
  assert.throws(()=>loadWave(shift,{...wave,at:140}),/不允许装车/);
});
test('空班次和重复申领请求返回有界的明确状态', () => {
  const shift = new Shift(session);
  const result = settle(shift,order);
  assert.equal(result.disposition,'hold');
  assert.equal(result.delta,null);
  assert.equal(result.allocations.length,0);
  assert.throws(()=>bulkOrders(shift,[order,order]),/重复领用请求编号/);
  assert.deepEqual(bulkOrders(shift,[order,{ ...order,request:'B' }]).map(x=>x.order.request),[order.request,'B']);
});

test('工位跨两组时，只在真实装车后才占用容量', () => {
  const [a,b] = examples();
  const second = {
    ...inputSegment,
    id: 'SECOND',
    entries: [{ kind: 'in' as const, id: 'LOT-18', at: 110, raw: 1100 }],
  };
  const routed = {
    ...binsSegment,
    id: 'ADD',
    entries: [{ kind: 'out' as const, id: 'ADD-A', at: 130, parent: 'LOT-18', material: 'amber' as const, raw: 200 }],
  };
  const extra = encodeTape(tape('EXTRA', 1, second, routed));
  const result = loadWave(configured(a,b,extra), {
    session, id: 'RUN', at: 150, carts: [{ name: 'C', limits: { amber: 150, green: 40, clear: 20 } }],
    requests: [
      { cart: 'C', order: { ...order, finish: 115 } },
      { cart: 'C', order: { ...order, request: 'LATE' } },
      { cart: 'C', order: { ...order, request: 'EXTRA', lot: 'LOT-18', minimum: { amber: 100 } } },
    ],
  });
  assert.deepEqual(result.assigned.map(row => row.state), ['not-ready', 'loaded', 'capacity']);
  assert.equal(result.assigned[1].booking.total, 120);
  assert.equal(result.assigned[2].booking.total, 100);
  assert.deepEqual(result.assigned[2].overshoot, [{ material: 'amber', required: 100, available: 90 }]);
  assert.deepEqual(result.left[0].capacity, { amber: 90, green: 0, clear: 0 });
});

test('夹在新旧校准之间的读数选取真实时点，之后有资料不倒灌', () => {
  const [a, b] = examples();
  const better = encodeTape(tape('BENCH', 11, {
    ...tableSegment, id: 'LATER-CHECK',
    entries: [
      { kind: 'check', id: 'BETTER', at: 125, empty: 0, read: 100, reference: 100 },
      { kind: 'check', id: 'EVEN-LATER', at: 155, empty: 5, read: 10, reference: 5 },
    ],
  }));
  const shift = configured(a, b, better);
  const ordinary = settle(shift, order);
  assert.equal(ordinary.allocations[0].net, 60);
  assert.equal(ordinary.allocations[1].net, 40);
  assert.equal(ordinary.allocations[2].net, 40);
  assert.equal(ordinary.allocations[2].calibration.id, 'BETTER');
  assert.equal(ordinary.disposition, 'hold');
  assert.equal(ordinary.delta, -20);
  const allowed = settle(shift, { ...order, tolerance: 20 });
  assert.equal(allowed.disposition, 'deliver');
  assert.equal(allowed.total, 140);
  const future = compareCalibration(shift, { lot: order.lot, through: 200, ages: [100] });
  const last = future.eligible.at(-1)?.result[0].value;
  assert.equal(last?.status, 'ready');
  if (last?.status === 'ready') assert.equal(last.proof.id, 'BETTER');
});

test('同班重复分桶不重复计量，早于进场的来件另计', () => {
  const [a,b] = examples();
  const row = binsSegment.entries[0];
  const extra = encodeTape(tape('BENCH',22,{
    ...binsSegment, id:'EXTRA',
    entries:[{...row, id:'EARLY',at:95},{...row,at:121}],
  }));
  const found = settle(configured(a,b,extra),order);
  assert.equal(found.disposition, 'hold');
  assert.equal(found.total,120);
  assert.equal(found.delta,0);
  const states = found.issues.map(x=>[x.category,x.id]);
  assert.deepEqual(states,[['early','EARLY'],['duplicate','BUCKET-1']]);
  assert.equal(found.issues[0].source?.serial,22);
  assert.equal(found.allocations[0].origin.serial,8);
});
