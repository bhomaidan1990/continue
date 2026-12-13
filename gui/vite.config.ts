import react from "@vitejs/plugin-react-swc";
import { resolve } from "path";
import tailwindcss from "tailwindcss";
import { defineConfig } from "vitest/config";

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: {
    sourcemap: true,

    // Change the output .js filename to not include a hash
    rolldownOptions: {
      input: {
        index: resolve(import.meta.dirname, "index.html"),
        indexConsole: resolve(import.meta.dirname, "indexConsole.html"),
      },
      output: {
        entryFileNames: `assets/[name].js`,
        chunkFileNames: `assets/[name].js`,
        assetFileNames: `assets/[name].[ext]`,
        // Group only the large ESM diagram/Markdown packages. A generic
        // node_modules vendor group previously split CommonJS interop helpers
        // across chunks and broke React at runtime in the webview.
        codeSplitting: {
          groups: [
            {
              name: "mermaid",
              test: /node_modules[\\/](?:mermaid|@mermaid-js)[\\/]/,
              minSize: 20_000,
              maxSize: 400_000,
              priority: 20,
            },
            {
              name: "markdown",
              test:
                /node_modules[\\/](?:lowlight|highlight\\.js|rehype-[^\\/]+|remark(?:-[^\\/]+)?|react-remark|katex|micromark[^\\/]*|unist(?:-[^\\/]+)?|hast(?:-[^\\/]+)?|mdast(?:-[^\\/]+)?|vfile[^\\/]*|property-information|entities|bail|trough|zwitch|decode-named-character-reference|character-entities)[\\/]/,
              minSize: 20_000,
              maxSize: 400_000,
              priority: 10,
            },
          ],
        },
      },
    },
  },
  server: {
    cors: {
      origin: "*",
      methods: ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"],
      allowedHeaders: ["*", "Content-Type", "Authorization"],
      credentials: true,
    },
  },
  test: {
    globals: true,
    environment: "jsdom",
    setupFiles: "./src/util/test/setupTests.ts",
    onConsoleLog(log, type) {
      if (type === "stderr") {
        if (
          [
            "contentEditable",
            "An update to Chat inside a test was not wrapped in act",
            "An update to TipTapEditor inside a test was not wrapped in act",
            "An update to ThinkingIndicator inside a test was not wrapped in act",
            "The current testing environment is not configured to support act",
            "target.getClientRects is not a function",
            "prosemirror",
          ].some((text) => log.includes(text))
        ) {
          return false;
        }
      }
      return true;
    },
    onUnhandledRejection(err) {
      // Suppress ProseMirror DOM errors in test environment
      if (
        err.message?.includes("getClientRects") ||
        err.message?.includes("prosemirror")
      ) {
        return false;
      }
      return true;
    },
  },
});
