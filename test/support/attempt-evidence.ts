// Read an attempt's evidence file once it is on disk.
//
// WHY wait: the harness gives that write 100 ms and then returns without it,
// so a review never stalls on a diagnostic. On a busy machine the file lands
// after `run` resolves, and a test that read it at once failed on the macOS
// Intel release runner (v0.14.0).
export async function readAttemptEvidence(file: string) {
  const deadline = performance.now() + 4_000;
  for (;;) {
    try {
      return await Bun.file(file).json();
    } catch (error) {
      if (performance.now() > deadline) throw error;
      await Bun.sleep(10);
    }
  }
}
