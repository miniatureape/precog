/*
 * Precog — prepare for user actions before they take place.
 *
 * Watches the mouse, predicts where it will come to rest, and reports, for
 * every watched DOM element, how likely it is that the pointer will stop on it.
 *
 *   const precog = new Precog();
 *   precog.watch('a.product');
 *   precog.when('a.product', 0.6, ({ element }) => prefetch(element.href));
 *   precog.on('update', (scores, prediction) => { ... });
 *
 * The part that makes the decision (the "backend") is pluggable. A backend is
 * any object with a `predict(input)` method, and optionally `reset()`:
 *
 *   predict({
 *     samples,   // [{x, y, t}] recent pointer positions, viewport px, ms; oldest first
 *     movement,  // {origin: {x, y, t}, pathLength} for the current movement
 *     targets,   // [{element, rect: {left, top, right, bottom}}]
 *     viewport,  // {width, height}
 *     now        // ms timestamp
 *   }) -> {
 *     probabilities, // number[] in [0, 1], one per target, same order
 *     endpoint?,     // optional {x, y, sigma} for debugging / visualisation
 *   }
 *
 *   reset()  // called when the pointer stops or leaves; drop per-movement state
 */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory();
    } else {
        root.Precog = factory();
    }
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    // ---------------------------------------------------------------- math

    // Abramowitz & Stegun 7.1.26, max error ~1.5e-7.
    function erf(x) {
        var sign = x < 0 ? -1 : 1;
        x = Math.abs(x);
        var t = 1 / (1 + 0.3275911 * x);
        var y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
        return sign * y;
    }

    // Standard normal CDF.
    function phi(z) {
        return 0.5 * (1 + erf(z / Math.SQRT2));
    }

    function clamp(v, lo, hi) {
        return v < lo ? lo : v > hi ? hi : v;
    }

    // Velocity (px/ms) over the last `count` intervals ending `skip` intervals from the end.
    function velocity(samples, skip, count) {
        var end = samples.length - 1 - skip;
        var start = end - count;
        if (start < 0) return null;
        var a = samples[start], b = samples[end];
        var dt = Math.max(b.t - a.t, 1);
        return { x: (b.x - a.x) / dt, y: (b.y - a.y) / dt, t: (a.t + b.t) / 2 };
    }

    // ------------------------------------------------------ default backend

    /*
     * KinematicBackend
     *
     * Models a pointing movement the way they tend to look: speed rises to a
     * peak roughly halfway to the target, then falls off. From the current
     * velocity, acceleration and the distance already covered it estimates
     * the remaining distance, places a Gaussian over the predicted resting
     * point whose spread grows with that distance, and integrates it over each
     * target's rectangle. The result is a true probability that the endpoint
     * lands inside the element.
     */
    function KinematicBackend(options) {
        options = options || {};
        this.minSigma = options.minSigma != null ? options.minSigma : 8;      // px
        this.sigmaGrowth = options.sigmaGrowth != null ? options.sigmaGrowth : 0.3; // px of spread per px remaining
        this.maxReach = options.maxReach != null ? options.maxReach : 1600;   // px
        this.smoothing = options.smoothing != null ? options.smoothing : 0.45; // endpoint EMA factor (0 = frozen, 1 = raw)
        this.reset();
    }

    KinematicBackend.prototype.reset = function () {
        this.peakSpeed = 0;
        this.distanceAtPeak = 0;
        this.endpoint = null;
    };

    KinematicBackend.prototype.estimate = function (input) {
        var samples = input.samples;
        var last = samples[samples.length - 1];
        if (!last) return null;

        var span = Math.min(2, samples.length - 1);
        var v = span > 0 ? velocity(samples, 0, span) : null;
        if (!v) return { x: last.x, y: last.y, sigma: this.minSigma, remaining: 0 };

        var speed = Math.sqrt(v.x * v.x + v.y * v.y);
        if (speed < 0.01) return { x: last.x, y: last.y, sigma: this.minSigma, remaining: 0 };

        var pathLength = input.movement.pathLength;
        if (speed > this.peakSpeed) {
            this.peakSpeed = speed;
            // The velocity is an average over a short window; credit the peak
            // to the middle of that window rather than to the latest sample.
            this.distanceAtPeak = Math.max(0, pathLength - speed * (last.t - v.t));
        }

        // Acceleration along the direction of travel.
        var prev = velocity(samples, span, Math.min(3, samples.length - 1 - span));
        var accel = 0;
        if (prev) {
            var prevSpeed = Math.sqrt(prev.x * prev.x + prev.y * prev.y);
            accel = (speed - prevSpeed) / Math.max(v.t - prev.t, 1);
        }

        var remaining, growth = this.sigmaGrowth;
        var braking = accel < 0 && speed < 0.95 * this.peakSpeed;
        if (!braking) {
            // Still before the speed peak: assume a symmetric profile, so at
            // least as far again as we've come, and more the faster we go.
            // We know little about where this ends, so be generous with spread.
            remaining = Math.max(pathLength * 1.1, speed * 150);
            growth *= 2;
        } else {
            // Braking. Blend constant-deceleration stopping distance (which
            // overshoots, since real deceleration eases off at the end) with
            // the symmetric-profile estimate: total ~ twice the distance at peak.
            var stopping = Math.min((speed * speed) / (2 * -accel), speed * 150);
            var symmetric = Math.max(0, 2 * this.distanceAtPeak - pathLength);
            // Real movements often have a long deceleration tail, so never
            // predict much less than the constant-deceleration distance.
            remaining = Math.max(0.25 * stopping + 0.75 * symmetric, 0.6 * stopping);
        }
        remaining = clamp(remaining, 0, this.maxReach);

        var ux = v.x / speed, uy = v.y / speed;
        return {
            x: last.x + ux * remaining,
            y: last.y + uy * remaining,
            // Spread grows with distance still to go and with current speed.
            sigma: this.minSigma + growth * remaining + 25 * speed,
            remaining: remaining
        };
    };

    KinematicBackend.prototype.predict = function (input) {
        var raw = this.estimate(input);
        if (!raw) return { probabilities: input.targets.map(function () { return 0; }) };

        // Smooth the endpoint so the prediction doesn't flicker between events.
        var e = this.endpoint, k = this.smoothing;
        e = this.endpoint = e
            ? { x: e.x + (raw.x - e.x) * k, y: e.y + (raw.y - e.y) * k, sigma: e.sigma + (raw.sigma - e.sigma) * k }
            : { x: raw.x, y: raw.y, sigma: raw.sigma };

        var probabilities = input.targets.map(function (target) {
            var r = target.rect;
            var px = phi((r.right - e.x) / e.sigma) - phi((r.left - e.x) / e.sigma);
            var py = phi((r.bottom - e.y) / e.sigma) - phi((r.top - e.y) / e.sigma);
            return clamp(px * py, 0, 1);
        });

        return { probabilities: probabilities, endpoint: { x: e.x, y: e.y, sigma: e.sigma } };
    };

    // ----------------------------------------------------------------- core

    var DEFAULTS = {
        historySize: 16,   // pointer samples kept for the backend
        stopDelay: 90,     // ms without movement before the pointer counts as stopped
        backend: null,     // defaults to a new KinematicBackend
        target: null       // node to listen on; defaults to document
    };

    function Precog(options) {
        if (!(this instanceof Precog)) return new Precog(options);
        options = options || {};
        this.options = {};
        for (var key in DEFAULTS) {
            this.options[key] = options[key] != null ? options[key] : DEFAULTS[key];
        }
        this.backend = this.options.backend || new KinematicBackend();

        this.samples = [];
        this.movement = null;
        this.stopped = true;
        this.pointer = null;
        this.prediction = null;

        this._selectors = [];      // watched selectors and elements
        this._scores = new Map();  // element -> probability
        this._listeners = {};      // event name -> [fn]
        this._thresholds = [];     // [{matches, threshold, rearm, once, callback, armed: WeakMap}]
        this._frame = null;
        this._stopTimer = null;

        this._onMove = this._onMove.bind(this);
        this._onLeave = this._onLeave.bind(this);
        this._onScroll = this._onScroll.bind(this);
        this._tick = this._tick.bind(this);

        var target = this.options.target || (typeof document !== 'undefined' ? document : null);
        if (target) {
            this._target = target;
            target.addEventListener('mousemove', this._onMove, { passive: true });
            target.addEventListener('mouseleave', this._onLeave, { passive: true });
            window.addEventListener('blur', this._onLeave);
            window.addEventListener('scroll', this._onScroll, { passive: true, capture: true });
        }
    }

    Precog.KinematicBackend = KinematicBackend;
    Precog.phi = phi;

    // --- watching

    /** Watch elements: a CSS selector, an Element, or a list of Elements. Selectors stay live. */
    Precog.prototype.watch = function (what) {
        this._selectors.push(what);
        this._schedule();
        return this;
    };

    Precog.prototype.unwatch = function (what) {
        this._selectors = this._selectors.filter(function (s) { return s !== what; });
        this._schedule();
        return this;
    };

    Precog.prototype.elements = function () {
        var set = new Set();
        this._selectors.forEach(function (s) {
            var list = typeof s === 'string' ? document.querySelectorAll(s)
                : s && typeof s.length === 'number' ? s : [s];
            for (var i = 0; i < list.length; i++) if (list[i]) set.add(list[i]);
        });
        return Array.from(set);
    };

    // --- events

    /** on('update', fn(scores, prediction)) — scores: [{element, probability}] */
    Precog.prototype.on = function (name, fn) {
        (this._listeners[name] = this._listeners[name] || []).push(fn);
        return this;
    };

    Precog.prototype.off = function (name, fn) {
        var list = this._listeners[name];
        if (list) this._listeners[name] = list.filter(function (f) { return f !== fn; });
        return this;
    };

    Precog.prototype._emit = function (name) {
        var args = Array.prototype.slice.call(arguments, 1);
        (this._listeners[name] || []).forEach(function (fn) { fn.apply(null, args); });
    };

    /**
     * when(selector, threshold, callback, options?)
     *
     * Calls callback({element, probability, threshold}) when an element matching
     * `selector` (a CSS selector, Element, or '*' for any watched element) rises to
     * `threshold`. It fires again only after the probability has dropped below
     * `options.rearm` (default threshold * 0.6). With `options.once` it fires at
     * most once per element. Returns a function that removes the listener.
     */
    Precog.prototype.when = function (selector, threshold, callback, opts) {
        opts = opts || {};
        var matches = selector === '*' ? function () { return true; }
            : typeof selector === 'string' ? function (el) { return el.matches(selector); }
            : function (el) { return el === selector; };
        var entry = {
            matches: matches,
            threshold: threshold,
            rearm: opts.rearm != null ? opts.rearm : threshold * 0.6,
            once: !!opts.once,
            callback: callback,
            fired: new WeakMap()  // element -> 'fired' | 'done'
        };
        this._thresholds.push(entry);
        var self = this;
        return function () {
            self._thresholds = self._thresholds.filter(function (t) { return t !== entry; });
        };
    };

    // --- state

    /** Current probability for an element (0 if unknown). */
    Precog.prototype.probability = function (element) {
        return this._scores.get(element) || 0;
    };

    /** Current scores, highest first. */
    Precog.prototype.scores = function () {
        var out = [];
        this._scores.forEach(function (p, el) { out.push({ element: el, probability: p }); });
        return out.sort(function (a, b) { return b.probability - a.probability; });
    };

    Precog.prototype.setBackend = function (backend) {
        this.backend = backend;
        this._schedule();
        return this;
    };

    Precog.prototype.destroy = function () {
        if (this._target) {
            this._target.removeEventListener('mousemove', this._onMove);
            this._target.removeEventListener('mouseleave', this._onLeave);
            window.removeEventListener('blur', this._onLeave);
            window.removeEventListener('scroll', this._onScroll, { capture: true });
        }
        if (this._frame) cancelAnimationFrame(this._frame);
        clearTimeout(this._stopTimer);
        this._listeners = {};
        this._thresholds = [];
    };

    // --- input

    Precog.prototype._onMove = function (e) {
        var now = performance.now();
        var p = { x: e.clientX, y: e.clientY, t: now };
        var last = this.samples[this.samples.length - 1];

        if (this.stopped || !this.movement) {
            this.stopped = false;
            this.movement = { origin: p, pathLength: 0 };
        } else if (last) {
            this.movement.pathLength += Math.sqrt((p.x - last.x) * (p.x - last.x) + (p.y - last.y) * (p.y - last.y));
        }

        this.pointer = p;
        this.samples.push(p);
        if (this.samples.length > this.options.historySize) this.samples.shift();

        clearTimeout(this._stopTimer);
        this._stopTimer = setTimeout(this._stop.bind(this), this.options.stopDelay);
        this._schedule();
    };

    // Pointer came to rest: clear the path; it stopped on whatever it is over.
    Precog.prototype._stop = function () {
        this.stopped = true;
        this.samples = [];
        this.movement = null;
        if (this.backend.reset) this.backend.reset();
        this._schedule();
    };

    Precog.prototype._onLeave = function (e) {
        if (e && e.type === 'mouseleave' && e.target !== this._target) return;
        clearTimeout(this._stopTimer);
        this._stop();
        this.pointer = null;
        this._schedule();
    };

    Precog.prototype._onScroll = function () {
        this._schedule();
    };

    Precog.prototype._schedule = function () {
        if (!this._frame && typeof requestAnimationFrame !== 'undefined') {
            this._frame = requestAnimationFrame(this._tick);
        }
    };

    // --- evaluation

    Precog.prototype._tick = function () {
        this._frame = null;
        var elements = this.elements();
        var targets = elements.map(function (el) {
            var r = el.getBoundingClientRect();
            return { element: el, rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom } };
        });

        var probabilities, prediction = null;
        var pointer = this.pointer;

        if (!pointer || (!this.stopped && this.samples.length < 2)) {
            // Nothing known yet (or a movement just began): no opinion.
            probabilities = targets.map(function () { return 0; });
        } else if (this.stopped) {
            // At rest (or just started): it's on whatever is under it.
            probabilities = targets.map(function (t) {
                var r = t.rect;
                return pointer.x >= r.left && pointer.x <= r.right && pointer.y >= r.top && pointer.y <= r.bottom ? 1 : 0;
            });
            prediction = { x: pointer.x, y: pointer.y, sigma: 0, stopped: this.stopped };
        } else {
            var result = this.backend.predict({
                samples: this.samples.slice(),
                movement: this.movement,
                targets: targets,
                viewport: { width: window.innerWidth, height: window.innerHeight },
                now: performance.now()
            }) || {};
            probabilities = result.probabilities || [];
            prediction = result.endpoint ? Object.assign({ stopped: false }, result.endpoint) : null;
        }

        this.prediction = prediction;
        var scores = new Map();
        targets.forEach(function (t, i) { scores.set(t.element, clamp(+probabilities[i] || 0, 0, 1)); });
        this._scores = scores;

        this._checkThresholds();
        this._emit('update', this.scores(), prediction, this.samples.slice());
    };

    Precog.prototype._checkThresholds = function () {
        var self = this;
        this._thresholds.slice().forEach(function (entry) {
            self._scores.forEach(function (p, el) {
                if (!entry.matches(el)) return;
                var state = entry.fired.get(el);
                if (state === 'done') return;
                if (state === 'fired') {
                    if (p < entry.rearm) entry.fired.delete(el);
                    return;
                }
                if (p >= entry.threshold) {
                    entry.fired.set(el, entry.once ? 'done' : 'fired');
                    entry.callback({ element: el, probability: p, threshold: entry.threshold });
                }
            });
        });
    };

    return Precog;
});
