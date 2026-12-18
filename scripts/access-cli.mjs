import { readFileSync } from "node:fs";
import { runMain } from "cf";

// Pass the application and its policy data over stdin to keep them out of process listings.
const args = JSON.parse(readFileSync(0, "utf8"));
await runMain(["zero-trust", "access", "applications", ...args]);
