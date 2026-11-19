// Keeps the list of live chart points small: ticks can arrive many times per second,
// but a chart needs at most one point per second. Within one second the newest value wins.

export const MAX_LIVE_POINTS = 36_000; // ten hours at one point per second

// Adds `point` ({ time: Date, value: number }) to `points` in place.
export function addLivePoint(points, point) {
  const last = points[points.length - 1];
  if (last && secondOf(last) === secondOf(point)) {
    points[points.length - 1] = point;
  } else {
    points.push(point);
  }
  if (points.length > MAX_LIVE_POINTS) points.shift();
}

const secondOf = (point) => Math.floor(point.time.getTime() / 1_000);
