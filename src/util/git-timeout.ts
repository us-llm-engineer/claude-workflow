// Synchronous git calls run on the server's one thread: a git that hangs (a locked repository, a stalled network file system) would freeze every request. Every such call carries this timeout; a timed-out call throws like any failed git call.
export const GIT_TIMEOUT_MS = 15_000;
