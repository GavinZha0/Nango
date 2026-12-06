import { describe, expect, it } from "vitest";
import { scanCodeAst } from "@/lib/sandbox/code-ast-scan";

describe("sandbox/code-ast-scan (web-tree-sitter WASM)", () => {
  it("accepts valid Python code with imports and builtins", async () => {
    const violations = await scanCodeAst(
      `
import math
from statistics import mean

nums = [1, 4, 9]
avg = mean(nums)
print(math.sqrt(avg))
`,
      "python",
    );
    expect(violations).toEqual([]);
  });

  it("reports Python syntax errors without degrading to AST_PARSER_ERROR", async () => {
    const violations = await scanCodeAst("def broken(:\n  pass\n", "python");
    expect(violations).toHaveLength(1);
    expect(violations[0]?.ruleId).toBe("SYNTAX_ERROR");
    expect(violations[0]?.severity).toBe("error");
  });

  it("reports undefined Python module references", async () => {
    const violations = await scanCodeAst("df = pd.DataFrame({'a': [1]})\n", "python");
    expect(violations).toHaveLength(1);
    expect(violations[0]?.ruleId).toBe("UNDEFINED_NAME");
    expect(violations[0]?.message).toContain("pd");
  });

  it("accepts valid JavaScript code with declarations and globals", async () => {
    const violations = await scanCodeAst(
      `
const items = [1, 2, 3];
function double(n) { return n * 2; }
console.log(JSON.stringify(items.map(double)));
`,
      "javascript",
    );
    expect(violations).toEqual([]);
  });

  it("reports JavaScript syntax errors", async () => {
    const violations = await scanCodeAst("const = ;", "javascript");
    expect(violations).toHaveLength(1);
    expect(violations[0]?.ruleId).toBe("SYNTAX_ERROR");
  });

  it("reports undefined JavaScript member-expression objects", async () => {
    const violations = await scanCodeAst("const x = unknownLib.run();", "javascript");
    expect(violations).toHaveLength(1);
    expect(violations[0]?.ruleId).toBe("UNDEFINED_NAME");
    expect(violations[0]?.message).toContain("unknownLib");
  });
});
