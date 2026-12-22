/**
 * A failure the HTTP layer can turn into a status code.
 *
 * The binding-management routes are the first ones here that *change* something,
 * so "no such row" and "that bot is already bound" have to reach the panel as
 * different answers: the form shows the message, and only a 409 makes it keep
 * the user's input so they can fix the one field that clashes.
 */
export class BridgeError extends Error {
  /**
   * @param {number} status - HTTP status the route should answer with.
   * @param {string} message - shown verbatim in the panel.
   */
  constructor(status, message) {
    super(message)
    this.name = 'BridgeError'
    this.status = status
  }
}
