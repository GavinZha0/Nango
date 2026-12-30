import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const RUNTIME_ORIGIN = process.env.NANGO_RUNTIME_ORIGIN || "http://127.0.0.1:9310";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 9320,
    strictPort: true,
    proxy: {
      "/api": {
        target: RUNTIME_ORIGIN,
        changeOrigin: true,
      },
      "/ws": {
        target: RUNTIME_ORIGIN.replace(/^http/, "ws"),
        ws: true,
      },
    },
  },
});
