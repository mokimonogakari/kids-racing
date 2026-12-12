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

// The exact mean of sin(k*z) over the travelled interval. The limit of
// sin(x)/x at zero also gives a point sample on the first frame of a lap.
function avgSin(k, mid, half) {
  const x = k * half;
  return Math.sin(k * mid) * (x === 0 ? 1 : Math.sin(x) / x);
}

export function roadBump(prevZ, z, curb, offroad) {
  if ((!curb && !offroad) || !Number.isFinite(z)) return 0;
  const half = Number.isFinite(prevZ) && z > prevZ ? (z - prevZ) * .5 : 0;
  const mid = z - half;
  if (curb) return .019 * avgSin(.014, mid, half);
  // sin(.008*z) * cos(.017*z) expanded into two spatial frequencies.
  return .013 * (avgSin(.025, mid, half) - avgSin(.009, mid, half));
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
  // Sample the stretch covered by each car since the last rendered frame.
  const bump = roadBump(s.prevZ, road.z, road.curb, road.offroad);
  s.prevZ = road.z;
  settle(s, 'heave', pace * bump, 48, step);
  return s;
}
