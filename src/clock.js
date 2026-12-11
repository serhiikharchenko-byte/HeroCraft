module.exports = { now: () => Date.now(), set(fn) { this.now = fn; } };   // tests can control time
