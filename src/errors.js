class GameError extends Error {
  constructor(code, message, status = 400) { super(message || code); this.code = code; this.status = status; }
}
module.exports = { GameError };
