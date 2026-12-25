/** A request we refuse, with an answer that is safe to show. */
export class Refusal extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    /** Seconds to wait before asking again. */
    readonly retryAfter?: number,
  ) {
    super(message);
  }
}

export const notFound = () => new Refusal(404, 'not_found', 'Nothing was found here.');
