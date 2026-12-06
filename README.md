# Precog

**[Live demo →](https://miniatureape.github.io/precog/)**

Prepare for user actions before they take place.

Precog watches the mouse, predicts where it will come to rest, and tells you how
likely it is to stop on each element you care about. Use it to start work before
the click: prefetch a page, warm a cache, load an image, open a connection.

No dependencies. One file: `precog.js`.

## Install

```html
<script src="precog.js"></script>
```

It also works as a CommonJS module (`const Precog = require('./precog.js')`).

## Quick start

```js
const precog = new Precog();

// Watch every link in the nav.
precog.watch('nav a');

// When one becomes 60% likely, prefetch it (once per link).
precog.when('nav a', 0.6, ({ element }) => {
    const link = document.createElement('link');
    link.rel = 'prefetch';
    link.href = element.href;
    document.head.appendChild(link);
}, { once: true });
```

## Reading scores on every update

```js
precog.on('update', (scores, prediction, samples) => {
    for (const { element, probability } of scores) {
        element.style.setProperty('--likelihood', probability);
    }
});
```

- `scores`: `[{ element, probability }]`, highest first. Probabilities are in `[0, 1]`.
- `prediction`: `{ x, y, sigma, stopped }`, the predicted resting point in viewport
  pixels and its spread, or `null` when there's nothing to predict.
- `samples`: the recent pointer path, `[{ x, y, t }]`, oldest first.

`update` fires once per animation frame while the mouse moves, when it stops, and on scroll.

## How it decides

- Precog keeps the last `historySize` pointer positions. When the mouse hasn't moved
  for `stopDelay` ms it counts as stopped: the path is cleared, and whatever
  element is under the cursor gets probability 1.
- While the mouse moves, the backend predicts the resting point. The default
  backend (`Precog.KinematicBackend`) uses the fact that pointing movements speed up to
  a peak roughly halfway to the target, then slow down. It puts a Gaussian over the
  predicted resting point, wider the further there is to go, and integrates it over
  each element's rectangle. The result is the probability that the mouse comes to rest on that element.
- Early in a movement, before the speed peaks, there's little to go on, so
  probabilities stay low and spread out. They sharpen once the mouse starts braking.

## API

### `new Precog(options?)`

| Option        | Default                      | Meaning                                             |
| ------------- | ---------------------------- | --------------------------------------------------- |
| `historySize` | `16`                         | Pointer samples kept for the backend.               |
| `stopDelay`   | `90`                         | ms without movement before the mouse counts as stopped. |
| `backend`     | `new Precog.KinematicBackend()` | The object that makes the predictions (see below). |
| `target`      | `document`                   | The node to listen for `mousemove` on.              |

### Watching

- `watch(what)`: a CSS selector, an `Element`, or a list of elements. Selectors are
  re-queried on every update, so elements added later are picked up.
- `unwatch(what)`: pass the same value given to `watch`.
- `elements()`: the elements currently watched.

### Thresholds

```js
const stop = precog.when(selector, threshold, callback, { once, rearm });
```

- `selector`: a CSS selector, an `Element`, or `'*'` for any watched element.
- `callback({ element, probability, threshold })` is called when an element's
  probability rises to `threshold`.
- After firing, it won't fire again for that element until the probability drops below
  `rearm` (default `threshold * 0.6`). With `once: true` it fires at most once per element.
- Returns a function that removes the listener.

### State and events

- `probability(element)`: the current probability for one element.
- `scores()`: all current scores, highest first.
- `prediction`: the latest prediction (see `update` above).
- `on('update', fn)` and `off('update', fn)`.
- `setBackend(backend)`: swap the backend at runtime.
- `destroy()`: remove all listeners.

## Writing a backend

The backend is the part that makes the decision, and it is pluggable. A backend is
any object with a `predict(input)` method, and optionally `reset()`:

```js
const nearestBackend = {
    predict({ samples, movement, targets, viewport, now }) {
        const p = samples[samples.length - 1];
        const probabilities = targets.map(({ rect }) => {
            const dx = Math.max(rect.left - p.x, 0, p.x - rect.right);
            const dy = Math.max(rect.top - p.y, 0, p.y - rect.bottom);
            return Math.exp(-Math.hypot(dx, dy) / 100);
        });
        return { probabilities, endpoint: { x: p.x, y: p.y, sigma: 100 } };
    },
    reset() {}
};

const precog = new Precog({ backend: nearestBackend });
```

`predict` receives:

| Field      | Meaning                                                          |
| ---------- | ---------------------------------------------------------------- |
| `samples`  | `[{ x, y, t }]` recent pointer positions (viewport px, ms), oldest first. |
| `movement` | `{ origin: { x, y, t }, pathLength }` for the current movement.  |
| `targets`  | `[{ element, rect: { left, top, right, bottom } }]`              |
| `viewport` | `{ width, height }`                                              |
| `now`      | `performance.now()` timestamp.                                   |

It returns `{ probabilities, endpoint? }`: one number in `[0, 1]` per target, in the
same order, plus an optional `{ x, y, sigma }` for visualisation. `reset()` is called
when the mouse stops or leaves the page, so the backend can drop anything it
remembered about the movement.

`predict` is only called while the mouse is moving with at least two samples. Precog
handles the stopped state itself.

The default backend can be tuned:

```js
new Precog.KinematicBackend({
    minSigma: 8,       // px of spread when there's nothing left to travel
    sigmaGrowth: 0.3,  // extra spread per px still to travel
    maxReach: 1600,    // px, the furthest it will predict
    smoothing: 0.45    // 0–1; lower is steadier, higher reacts faster
});
```

## Demo

`index.html` shows scattered targets that fill red as Precog grows more certain the
mouse will stop on them, with an optional overlay of the predicted resting point. Open it
directly, or serve the folder:

```bash
python3 -m http.server 8765
```

Then open <http://localhost:8765>. The demo's instance is available as `window.precog`.
