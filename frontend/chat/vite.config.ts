import react from "@vitejs/plugin-react-swc";
import { resolve } from "path";
import tailwindcss from "tailwindcss";
import { defineConfig } from "vitest/config";

// Keep large ESM-only dependencies in bounded chunks without applying a
// generic vendor split to packages with CommonJS interop requirements.
const modulePathPattern = (packages: string[]) =>
  new RegExp(`node_modules[\\\\/](?:${packages.join("|")})[\\\\/]`);

const mermaidModulePattern = modulePathPattern([
  "mermaid",
  "@mermaid-js",
  "@chevrotain",
  "chevrotain",
  "regexp-to-ast",
]);
const editorModulePattern = modulePathPattern([
  "@tiptap",
  String.raw`prosemirror-[^\\/]+`,
]);
const sharedEditModulePattern = /shared(?:\/|\\)edit(?:\/|\\)/;

const markdownModulePattern = modulePathPattern([
  "lowlight",
  "highlight\\.js",
  "rehype-[^\\\\/]+",
  "remark(?:-[^\\\\/]+)?",
  "react-markdown",
  "katex",
  "micromark[^\\\\/]*",
  "unist(?:-[^\\\\/]+)?",
  "hast(?:-[^\\\\/]+)?",
  "mdast(?:-[^\\\\/]+)?",
  "vfile[^\\\\/]*",
  "property-information",
  "entities",
  "bail",
  "trough",
  "zwitch",
  "decode-named-character-reference",
  "character-entities",
]);

// https://vitejs.dev/config/
export default defineConfig({
  // Webview assets must resolve relative to the script URL, not origin root.
  base: "./",
  plugins: [react(), tailwindcss()],
  build: {
    sourcemap: true,
    chunkSizeWarningLimit: 1500,
    // Webview preload deps resolve against the document root, not the
    // script URL, so preloaded chunks/CSS 401. Static/dynamic imports
    // are relative and load fine without preload hints.
    modulePreload: false,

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
        // Group only the large ESM diagram/Markdown packages.
        codeSplitting: {
          groups: [
            {
              name: "editor",
              test: editorModulePattern,
              minSize: 20_000,
              priority: 30,
            },
            {
              name: "shared-edit",
              test: sharedEditModulePattern,
              minSize: 10_000,
              maxSize: 300_000,
              priority: 25,
            },
            {
              name: "mermaid",
              test: mermaidModulePattern,
              minSize: 20_000,
              maxSize: 250_000,
              priority: 20,
            },
            {
              name: "markdown",
              test: markdownModulePattern,
              includeDependenciesRecursively: false,
              minSize: 20_000,
              maxSize: 300_000,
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
