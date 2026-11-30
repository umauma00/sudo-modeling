// Lets the tests load extension.mjs outside the Copilot runtime by pointing the
// SDK import at a small stub. Used only by `npm test`; the runtime never loads it.
import { register } from "node:module";

register("./stub-loader.mjs", import.meta.url);
