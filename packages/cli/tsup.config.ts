import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/bin/pi-via-discord.ts", "src/main.ts"],
  format: ["esm"],
  dts: true,
  splitting: false,
  sourcemap: true,
  clean: true,
  target: "node20",
  platform: "node",
  tsconfig: "./tsconfig.build.json",
  external: [/^@pi-via-discord\//, /^node:/],
});
