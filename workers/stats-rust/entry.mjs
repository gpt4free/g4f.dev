// Optional replacement entry point, not a new endpoint. The default
// router keeps working without a Rust toolchain.
import module from "./rank.wasm";
import { createRanker } from "./bridge.mjs";
import { setStatsRanker } from "../stats-aggregate.js";
import router from "../g4f-space-router.js";

setStatsRanker(createRanker(module));
export default router;
