import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/bin/pi-discord.ts", "src/main.ts"],
  format: ["esm"],
  dts: true,
  splitting: false,
  sourcemap: true,
  clean: true,
  target: "node20",
  platform: "node",
  tsconfig: "./tsconfig.build.json",
  external: [/^@pi-discord\//, /^node:/],
});
