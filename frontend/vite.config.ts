import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// In dev, /api is proxied to the FastAPI server. In prod set VITE_API_URL
// (e.g. https://visioncraft-api.onrender.com) or serve both from one origin.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: { "/api": { target: process.env.VC_API ?? "http://localhost:8000", changeOrigin: true } },
  },
  optimizeDeps: { exclude: ["onnxruntime-web"] },
  build: { chunkSizeWarningLimit: 1200 },
});
