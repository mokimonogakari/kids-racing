// Visual suspension only. +Z is the nose, +X the driver's left, +Y up.
// A critically damped step has the same response at different display rates.
function settle(s, key, target, frequency, dt) {
  const rate = key + 'Rate';
  const delta = (s[key] || 0) - target;
  const velocity = s[rate] || 0;
  const a = velocity + frequency * delta;
  const decay = Math.exp(-frequency * dt);
  s[key] = target + (delta + a * dt) * decay;
  s[rate] = (velocity - a * frequency * dt) * decay;
}

const limit = x => Math.min(1, Math.max(-1, x));
export function updateSuspension(s, speed, steer, curvature, bank, brake, road, dt) {
  const step = Math.max(0, Math.min(0.1, dt));
  const accel = step > 0 && s.speed != null ? (speed - s.speed) / step : 0;
  s.speed = speed;
  const pace = Math.min(1, speed / 18);
  // A banked curve supports part of the lateral acceleration.
  const side = limit((speed * speed * curvature / 9.81 - Math.sin(bank)) * 0.77 + steer * pace * 0.48);
  const dive = Math.max(brake ? pace * 0.56 : -1, -limit(accel / 12));
  settle(s, 'pitch', dive * 0.023, 14, step);
  settle(s, 'roll', -side * 0.045, 12, step);
  // Spatial sampling keeps the rumble in phase with the road, even in a replay.
  const bump = road.curb ? Math.sin(road.z * 0.014) * 0.019 :
    road.offroad ? Math.sin(road.z * 0.008) * Math.cos(road.z * 0.017) * 0.026 : 0;
  settle(s, 'heave', pace * bump, 48, step);
  return s;
}
