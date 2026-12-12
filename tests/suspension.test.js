import test from 'node:test';
import assert from 'node:assert/strict';
import { updateSuspension } from '../js/suspension.js';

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
