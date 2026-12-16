import { defineConfig } from "vite";
import think from "@cloudflare/think/vite";

export default defineConfig({ plugins: [think()] });
