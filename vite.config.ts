import codemode from "@cloudflare/codemode/vite";
import agents from "agents/vite";
import { cloudflare } from "@cloudflare/vite-plugin";

// The codemode plugin appends the CodemodeRuntime export to src/server.ts.
export default {
  plugins: [agents(), codemode(), cloudflare()],
};
