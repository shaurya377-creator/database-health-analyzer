import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  define: {
    "import.meta.env.VITE_API_URL": JSON.stringify(""),
  },
  server: {
    proxy: {
      "/api": {
        target:       "http://localhost:5000",
        changeOrigin: true,
      },
    },
  },
});