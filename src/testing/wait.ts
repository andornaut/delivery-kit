// Poll a condition in real time for tests that wait on another task or process.

/** Resolve once `condition` holds, checking every 5 ms for up to 10 s; throw if it never does. */
export async function until(condition: () => boolean): Promise<void> {
  for (let attempt = 0; !condition(); attempt += 1) {
    if (attempt >= 2000) {
      throw new Error("condition not reached");
    }
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setTimeout(resolve, 5);
    });
  }
}
