import assert from "node:assert/strict";
import { test } from "node:test";
import { parseArgvInput, parseRecipeParams } from "./shellPanelInput.ts";

test("panel argv tokenizer: quotes group, metacharacters stay literal", () => {
  assert.deepEqual(parseArgvInput('git commit -m "a; b" --short'), {
    executable: "git",
    args: ["commit", "-m", "a; b", "--short"],
  });
  assert.deepEqual(parseArgvInput("echo $(id) * a|b && x"), {
    executable: "echo",
    args: ["$(id)", "*", "a|b", "&&", "x"],
  });
  assert.deepEqual(parseArgvInput("echo 'it is' a\\ b \"\""), {
    executable: "echo",
    args: ["it is", "a b", ""],
  });
  assert.throws(() => parseArgvInput('echo "unterminated'));
  assert.throws(() => parseArgvInput("   "));
  assert.deepEqual(parseRecipeParams("a=1\n# note\nb = x=y\n"), {
    a: "1",
    b: "x=y",
  });
  assert.throws(() => parseRecipeParams("noequals"));
});
