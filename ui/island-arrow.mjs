// The island owns the frame clock and translates this drawing to the icon centre.
const enter = 170, sweep = 245, fade = 125, turn = 200, handoff = 48
const unit = x => Math.max(0, Math.min(1, x))
const smooth = t => t * t * (3 - 2 * t)
const fmt = n => Math.round(n * 1000) / 1000

// A single silhouette keeps the join between the stem and the two shoulders
// smooth, including at fractional display scales.
export const arrowDefs = `
<clipPath id="orbArrow">
  <path transform="translate(0 .31) scale(1.105 1.14)" d="M-1.24-8.65Q0-9.95 1.24-8.65L8.81-0.76C9.78 0.25 9.07 1.92 7.67 1.92H3.65V7.14Q3.65 8.76 2.03 8.76H-2.03Q-3.65 8.76-3.65 7.14V1.92H-7.67C-9.07 1.92-9.78 0.25-8.81-0.76Z"/>
</clipPath>
<linearGradient id="orbArrowSilver" x2="0" y2="1">
  <stop stop-color="#f4f7ff" stop-opacity=".66"/>
  <stop offset="1" stop-color="#f4f7ff" stop-opacity=".46"/>
</linearGradient>
<radialGradient id="orbArrowLight">
  <stop stop-color="#fffefa"/>
  <stop offset=".33" stop-color="#fff7df" stop-opacity=".99"/>
  <stop offset=".73" stop-color="#ffe3ae" stop-opacity=".37"/>
  <stop offset="1" stop-color="#ffd091" stop-opacity="0"/>
</radialGradient>`

export function chevron(down) {
  return `<svg class="orb-icon" aria-hidden="true" viewBox="-12 -12 24 24" width="16" height="16">
    <path transform="rotate(${down ? 180 : 0})" fill="currentColor" stroke="none"
      d="M-1.12-8.88Q0-10.04 1.12-8.88L9.01-0.68C9.88 0.23 9.23 1.75 7.96 1.75H3.95V7.55Q3.95 9 2.5 9H-2.5Q-3.95 9-3.95 7.55V1.75H-7.96C-9.23 1.75-9.88 0.23-9.01-0.68Z"/>
  </svg>`
}

// Brake along the existing arc before returning. Limit the stopping distance
// to the remaining angle so even a reversal next to a pole stays on the right.
function redirect({angle, speed}, goal, now) {
  const delta = goal - angle
  const room = speed > 0 ? 180 - angle : angle
  const brake = speed * delta < 0 ? Math.min(42, 2 * room / Math.abs(speed)) : 0
  const pivot = angle + speed * brake / 2
  const distance = goal - pivot
  const v = brake ? 0 : speed
  const duration = Math.min(turn * Math.sqrt(Math.abs(distance) / 180), v ? 3 * Math.abs(distance / v) : Infinity)
  const end = now + brake + duration
  function at(time) {
    if (time >= end) return {angle:goal, speed:0}
    const t = Math.max(0, time - now)
    if (t < brake) return {angle:angle + speed * t * (1 - t / (2 * brake)), speed:speed * (1 - t / brake)}
    // Cubic Hermite interpolation preserves velocity if the user turns again while braking.
    const u = unit((t - brake) / duration)
    return {
      angle:pivot + distance * smooth(u) + v * duration * u * (1 - u) ** 2,
      speed:6 * distance * u * (1 - u) / duration + v * (1 - u) * (1 - 3 * u)
    }
  }
  return {at, end}
}

function light(age, down) {
  const front = fmt(-13 + 26 * unit(age / sweep))
  const tail = fmt(1 - smooth(unit((age - sweep) / fade)))
  return `<g transform="scale(1 ${down ? 1 : -1})" opacity="${tail}">
    <rect x="-16" y="-16" width="32" height="${fmt(front + 16)}" fill="#fff8e9" opacity=".9"/>
    <ellipse rx="40" ry="4.4" cy="${front}"/>
    <rect x="-15" y="${fmt(front - 1)}" width="30" height=".85" fill="#fffefa" opacity=".6"/>
  </g>`
}

export function createArrow(down, now = 0) {
  const initial = {angle:down ? 180 : 0, speed:0}
  let motion = {at:() => initial, end:-Infinity}
  let starts = [now + enter]
  let frozen
  const ages = time => starts.map(start => time - start).filter(age => age >= 0 && age < sweep + fade)
  const draw = (pulses, dir) => pulses.map(age => light(age, dir)).join('')

  function aim(next, time) {
    if (next === down) {
      // Repeated moves add light without restarting the turn or existing crests.
      const start = time < motion.end ? motion.end + 75 : time
      starts = starts.filter(t => t > time - sweep - fade && t !== start).slice(-4)
      starts.push(start)
      return
    }
    if (time >= motion.end) {
      const pulses = ages(time)
      if (!pulses.length) pulses.push(sweep)
      // A fast second turn can catch the two directions mid-handoff.
      const live = draw(pulses, down)
      const film = lighting(time, live)
      frozen = {down, pulses, film, mixed:film !== live}
    }
    motion = redirect(motion.at(time), next ? 180 : 0, time)
    down = next
    // Reflect the phase to keep the leading edge at the same screen height.
    starts = frozen.pulses.map(age => motion.end - (down === frozen.down ? age : Math.max(0, sweep - age)))
  }

  function lighting(time, live) {
    if (time < motion.end) return frozen.film
    live ??= draw(ages(time), down)
    // The bright trails lie on opposite sides of the same edge after reversal.
    const elapsed = time - motion.end
    if (elapsed < handoff && (frozen.down !== down || frozen.mixed)) {
      if (elapsed === 0) return frozen.film
      const t = smooth(unit(elapsed / handoff))
      return `<g opacity="${fmt(1 - t)}">${frozen.film}</g><g opacity="${fmt(t)}">${live}</g>`
    }
    return live
  }

  function svg(time, reduced = false) {
    const angle = reduced ? (down ? 180 : 0) : fmt(motion.at(time).angle)
    const film = reduced ? '' : lighting(time)
    // Only the mask rotates. Its contents stay in screen coordinates.
    return `<g transform="rotate(${angle})"><g clip-path="url(#orbArrow)">
      <g transform="rotate(${-angle})" stroke="none" fill="url(#orbArrowLight)">
        <rect x="-12" y="-14" width="24" height="28" fill="url(#orbArrowSilver)"/>${film}
      </g></g></g>`
  }
  return {aim, svg}
}
