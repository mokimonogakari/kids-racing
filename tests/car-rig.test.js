import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Vector3 } from '../js/vendor/three.module.js';
import { updateSuspension } from '../js/suspension.js';

// Node does not consume the site's import map. Resolve just the bare Three.js
// specifier to the shipped module, without stubbing geometry or transforms.
const source = readFileSync(new URL('../js/car3d.js', import.meta.url), 'utf8');
const three = new URL('../js/vendor/three.module.js', import.meta.url);
const mapped = source.replace(/from ['"]three['"]/, "from '" + three.href + "'");
const { CAR3D_MODELS, createCar } = await import('data:text/javascript;base64,' + Buffer.from(mapped).toString('base64'));

for (const model of CAR3D_MODELS) {
  test(model.id + ': body pitches and rolls independently of all four hubs', t => {
    const car = createCar(model.id);
    const rig = car.userData;
    t.after(() => rig.dispose());
    const hubs = () => rig.wheels.map(w => w.parent.getWorldPosition(new Vector3()).toArray());
    const initial = hubs();
    assert.equal(initial.length, 4);
    assert.ok(rig.sprung.children.length > 0);
    const height = (x, z) => rig.sprung.localToWorld(new Vector3(x, 0, z)).y;
    const half = model.wheelbase / 2;
    const neutral = height(0, half);
    const s = {};
    for (let i = 0; i < 30; i++) {
      rig.setSuspension(updateSuspension(s, 30 - i / 5, 0, 0, 0, true, {}, 1 / 60));
    }
    assert.ok(height(0, half) < neutral);
    assert.ok(height(0, -half) > neutral);
    assert.deepEqual(hubs(), initial);

    rig.setSteer(-0.25);
    rig.spin(0.5, 1 / 60);
    for (let i = 0; i < 30; i++) {
      rig.setSuspension(updateSuspension(s, 24, 0.5, 0.012, 0, false, { curb: true, z: i * 16 }, 1 / 60));
    }
    // In a right turn the outside (left, +X) compresses.
    assert.ok(height(0.7, 0) < height(-0.7, 0));
    assert.deepEqual(hubs(), initial);
    assert.ok(rig.wheels.every(w => w.rotation.x !== 0));
    assert.ok(rig.frontWheels.every(w => w.rotation.y < 0));
  });
}
