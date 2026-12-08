import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"

export default defineConfig({
  // Relative asset paths so the production build loads from file://.
  base: "./",
  plugins: [react()]
})
