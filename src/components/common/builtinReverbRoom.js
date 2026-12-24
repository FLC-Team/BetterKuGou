const circle = Math.PI * 2

function trace(context, points, close = false) {
  context.beginPath()
  context.moveTo(...points[0])
  for (const point of points.slice(1)) context.lineTo(...point)
  if (close) context.closePath()
}

function line(context, points, opacity, width = 1, dash = []) {
  trace(context, points)
  context.globalAlpha = opacity
  context.lineWidth = width
  context.setLineDash(dash)
  context.stroke()
}

/** Draw an isometric room and reflection paths from the current normalized effect settings. */
export function drawReverbRoom(context, width, height, room, colors) {
  const { size, diffusion, decay, preDelay, lateDelay, damping, early, wet } = room
  const side = 0.87 + size * 0.35
  const depth = 0.62 + size * 0.51
  const ceiling = 0.84 + size * 0.35
  const floor = -0.54
  const scale = Math.min(width / (side * 1.72 + depth * 0.98 + 0.52), height / (ceiling + 1.22)) * (0.74 + size * 0.26)
  const project = ([x, y, z]) => [
    width * 0.5 + (x * 0.86 + z * 0.49) * scale,
    height * 0.55 + (x * 0.34 - y * 0.90 - z * 0.29) * scale
  ]
  const corners = [
    [-side, floor, -depth], [side, floor, -depth], [side, floor, depth], [-side, floor, depth],
    [-side, ceiling, -depth], [side, ceiling, -depth], [side, ceiling, depth], [-side, ceiling, depth]
  ].map(project)

  context.clearRect(0, 0, width, height)
  context.save()
  context.lineJoin = 'round'
  context.lineCap = 'round'
  context.fillStyle = colors.grid
  context.strokeStyle = colors.grid
  for (const [indices, opacity] of [[[0, 1, 2, 3], 0.065], [[0, 1, 5, 4], 0.11], [[0, 3, 7, 4], 0.06]]) {
    trace(context, indices.map(index => corners[index]), true)
    context.globalAlpha = opacity
    context.fill()
  }

  for (let index = 1; index < 6; index++) {
    const x = side * (index / 3 - 1)
    const z = depth * (index / 3 - 1)
    const y = floor + (ceiling - floor) * index / 6
    line(context, [project([x, floor, -depth]), project([x, floor, depth])], 0.19)
    line(context, [project([-side, floor, z]), project([side, floor, z])], 0.19)
    line(context, [project([-side, y, -depth]), project([side, y, -depth])], 0.15)
    line(context, [project([x, floor, -depth]), project([x, ceiling, -depth])], 0.15)
  }
  for (const [indices, strength] of [
    [[3, 0, 1], 0.62], [[0, 4, 5, 1], 0.62], [[4, 7, 6, 5], 0.32],
    [[3, 2, 1], 0.53], [[3, 7], 0.41], [[2, 6], 0.27]
  ]) {
    line(context, indices.map(index => corners[index]), strength)
  }

  const source = [-side * 0.25, floor + 0.18, depth * 0.34]
  const receiver = [side * 0.40, floor + 0.16, depth * 0.35]
  const reflectHeight = floor + 0.21 + preDelay * 0.53
  const walls = [
    [-side, reflectHeight, -depth * 0.36],
    [side * 0.27, reflectHeight + 0.09, -depth],
    [side, reflectHeight + 0.19, depth * 0.12]
  ]
  context.strokeStyle = colors.accent
  walls.forEach((reflection, index) => {
    if (early === 0) return
    const opacity = early * (0.88 - index * 0.19)
    line(context, [source, reflection, receiver].map(project), opacity, 1.3, [4, 4 + preDelay * 5])
  })

  const layers = 3 + Math.round(decay * 7)
  const particles = 3 + Math.round(diffusion * 5)
  context.fillStyle = colors.accent
  context.setLineDash([])
  for (let layer = 0; layer < layers; layer++) {
    for (let index = 0; index < particles; index++) {
      const position = (layer + 1) / (layers + 1)
      const phase = index / particles * circle + layer * 0.66
      const spread = (0.30 + position * 0.54) * (0.60 + diffusion * 0.40)
      const x = Math.cos(phase) * side * spread
      const z = Math.sin(phase) * depth * spread
      const y = floor + 0.27 + position * (0.44 + lateDelay * 0.63)
      context.globalAlpha = wet * (1 - position * (0.62 + damping * 0.30))
      if (context.globalAlpha < 0.012) continue
      context.beginPath()
      context.arc(...project([x, y, z]), 1 + (1 - position) * 1.1, 0, circle)
      context.fill()
    }
  }

  context.globalAlpha = 0.84
  context.beginPath()
  context.arc(...project(source), 3.7, 0, circle)
  context.fill()
  context.globalAlpha = 0.65
  context.lineWidth = 1.25
  context.beginPath()
  context.arc(...project(receiver), 3.3, 0, circle)
  context.stroke()
  context.restore()
}
