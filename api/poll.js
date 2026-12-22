import { handleSchedule } from "@vercel/schedules";
import { openApp } from "../src/vercel.js";

// Private: only Vercel's scheduler can start this. pollOnce() re-reads the
// database and takes a lock, so overlapping or repeated runs never alert twice.
export const POST = handleSchedule(async () => {
  const app = await openApp();
  await app.pollOnce();
});
