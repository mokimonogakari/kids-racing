import test from 'node:test';
import assert from 'node:assert/strict';
import { updateSuspension, roadBump } from '../js/suspension.js';

test('height averages a full curb wave, with a fresh sample after a lap reset', () => {
  const z = 83, wave = 2*Math.PI/.014;
  assert.ok(Math.abs(roadBump(z,z+wave,true,false)) < 1e-12);
  for (const prev of [undefined,NaN,z,z+wave]) {
    assert.ok(Math.abs(roadBump(prev,z,true,true)-.019*Math.sin(z*.014)) < 1e-12);
  }
  assert.equal(roadBump(1,NaN,true,false),0);
  assert.equal(roadBump(1,40,false,false),0);
  const s = updateSuspension({},25,0,0,0,false,{z},1/60);
  updateSuspension(s,25,0,0,0,false,{curb:true,z:z+wave},.05);
  assert.ok(Math.abs(s.heave) < 1e-12);
});

test('rough-road travel has the same average at different sampling rates', () => {
  const avg = (a,b) => roadBump(a,b,false,true);
  for (const [a,b] of [[0,14],[75,290],[210.1,210.10001]]) {
    let sum=0;
    for(let i=0;i<120;i++) sum+=avg(a+(b-a)*i/120,a+(b-a)*(i+1)/120);
    assert.ok(Math.abs(avg(a,b)-sum/120)<1e-11);
    const point=.026*Math.sin(.008*a)*Math.cos(.017*a);
    assert.ok(Math.abs(avg(a,a+1e-8)-point)<1e-10);
  }
});

function run(hz, v, bend, brake, bank = 0) {
  const s = {};
  for (let i = 0; i < hz; i++) updateSuspension(s, v, 0, bend, bank, brake, {z: i}, 1 / hz);
  return s;
}
test('stationary tyres have no body load even with steering input', () => {
  const s = updateSuspension({}, 0, 1, 0, 0, true, {curb:true, z:90}, .05);
  assert.ok(s.roll === 0 && s.pitch === 0 && s.heave === 0);
});
test('braking lowers the nose and cornering loads the outside tyres', () => {
  const s = run(60, 24, .012, true);
  assert.ok(s.pitch > 0 && s.roll < 0);
  assert.ok(run(60, 24, -.012, false).roll > 0);
  assert.ok(Math.abs(run(60,24,.012,true,.1).roll) < Math.abs(s.roll));
  updateSuspension(s, 30, 0, 0, 0, false, {}, .1);
  assert.ok(s.pitch < 0.013);
});
test('response at 30 and 120 Hz agrees and remains bounded', () => {
  const a=run(30, 80,.04,true), b=run(120,80,.04,true);
  for(const key of ['roll','pitch','heave']) assert.ok(Math.abs(a[key]-b[key]) < 1e-8);
  assert.ok(Math.abs(a.roll) <= .045 && a.pitch <= .023);
});
