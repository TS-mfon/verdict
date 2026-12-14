export class FeedThrottle extends Error {
  constructor(readonly retryAfter: number, message: string) {
    super(message);
    this.name = "FeedThrottle";
  }
}

export class SourceUnavailable extends Error {
  constructor() {
    super("The market source is temporarily unavailable. Try again shortly.");
    this.name = "SourceUnavailable";
  }
}
