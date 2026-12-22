// An expected, user-facing refusal. `reason` is a stable code clients can localize.
export class Rejection extends Error {
  constructor(
    readonly reason: string,
    message: string = reason,
    // What a user may want to copy into a report, too long for the message.
    readonly detail?: string,
    // Sent to the client with the reason (error.data.payload), in a shape the method documents.
    readonly payload?: unknown,
    // A start failure that a retry will not change: signed out, an incompatible CLI, an unsupported choice.
    readonly permanent = false
  ) {
    super(message)
    this.name = 'Rejection'
  }
}
