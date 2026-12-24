/** Track one audible play locally. Replaying a passage adds listening time, but covers it only once. */
export function createShuffleListening({ now = () => performance.now() } = {}) {
  const maxRanges = 64
  const maxSeconds = 24 * 60 * 60
  const validTime = value => Number.isFinite(value) && value >= 0 && value <= maxSeconds
  let duration = 0
  let elapsed = 0
  let ranges = []
  let anchor = null
  let lastPosition = 0

  /** Keep disjoint media intervals. Under extreme seeking discard the shortest, never fill an unheard gap. */
  function addRange(start, end) {
    let first = 0
    while (first < ranges.length && ranges[first][1] < start) first++
    let last = first
    while (last < ranges.length && ranges[last][0] <= end) {
      start = Math.min(start, ranges[last][0])
      end = Math.max(end, ranges[last][1])
      last++
    }
    ranges.splice(first, last - first, [start, end])
    if (ranges.length > maxRanges) {
      const shortest = ranges.reduce((a, b) => a[1] - a[0] <= b[1] - b[0] ? a : b)
      ranges.splice(ranges.indexOf(shortest), 1)
    }
  }

  /** Match the player's listening clock, excluding stalls, seeks, rate changes and suspended timers. */
  function sample({ position, duration: length, playing, ready, seeking = false, waiting = false, rate = 1 }) {
    if (validTime(length) && length > 0 && length !== duration) {
      duration = length
      // Metadata may arrive after playback starts, or a replacement source may be slightly shorter.
      while (ranges.length && ranges.at(-1)[0] >= duration) ranges.pop()
      if (ranges.length) ranges.at(-1)[1] = Math.min(duration, ranges.at(-1)[1])
      else elapsed = 0
    }
    if (validTime(position)) lastPosition = position
    const clock = now()
    const advancing = playing && ready && !seeking && !waiting && validTime(position) && (!duration || position <= duration) &&
      Number.isFinite(clock) && Number.isFinite(rate) && rate > 0 && rate <= 16
    const previous = anchor
    anchor = advancing ? { clock, position, rate, credited: position } : null
    if (!advancing || !previous || previous.rate !== rate) return
    const seconds = (clock - previous.clock) / 1000
    const progress = position - previous.position
    const limit = previous.credited + seconds * rate
    if (seconds <= 0 || seconds > 5 || progress <= 0 || position > limit + 0.5) return
    // Let media timestamps jitter ahead of the clock without awarding that excess on every sample.
    anchor.credited = Math.min(position, limit)
    elapsed = Math.min(maxSeconds, elapsed + (anchor.credited - previous.credited) / rate)
    addRange(previous.credited, anchor.credited)
  }

  /** An automatic transition alone proves nothing about how much of the song was actually heard. */
  function feedback(reason) {
    if (!elapsed || (reason !== 'next' && reason !== 'auto')) return null
    const covered = ranges.reduce((sum, [start, end]) => sum + (end - start), 0)
    if (duration && covered >= duration * 0.9) return 'complete'
    if (reason === 'auto' || (duration && lastPosition >= duration * 0.9)) return null
    if (elapsed < 10) return 'early'
    if (!duration) return null
    return covered < duration * 0.3 ? 'skip' : 'partial'
  }

  function snapshot() {
    return { duration, elapsed, ranges: ranges.map(range => [...range]) }
  }

  /** Restore only bounded, ordered intervals. A process restart cannot preserve a clock anchor. */
  function restore(value) {
    if (!validTime(value?.duration) || !validTime(value.elapsed) || !Array.isArray(value.ranges) ||
        value.ranges.length > maxRanges || Boolean(value.elapsed) !== Boolean(value.ranges.length)) return false
    let lastEnd = -1
    let covered = 0
    for (const range of value.ranges) {
      if (!Array.isArray(range) || range.length !== 2 || !validTime(range[0]) || !validTime(range[1]) ||
          range[0] <= lastEnd || range[1] <= range[0] || (value.duration && range[1] > value.duration)) return false
      lastEnd = range[1]
      covered += range[1] - range[0]
    }
    if (covered > value.elapsed * 16 + 0.5) return false
    duration = value.duration
    elapsed = value.elapsed
    ranges = value.ranges.map(range => [...range])
    lastPosition = Math.max(0, lastEnd)
    anchor = null
    return true
  }

  return { sample, discontinuity() { anchor = null }, feedback, snapshot, restore }
}
